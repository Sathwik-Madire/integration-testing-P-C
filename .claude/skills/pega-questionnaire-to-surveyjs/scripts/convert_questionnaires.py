#!/usr/bin/env python3
"""
Pega forms / questionnaires -> SurveyJS JSON (React) + Camunda 7 / 8 user-task wiring.

usage:
  python convert_questionnaires.py <xml_dir> <out_dir> [--camunda 7|8|both] [--scope app|all] [--all-views]

<xml_dir> = output folder of pega_zip_parser.py.   Writes <out_dir>/questionnaires/:
  surveys/<FormId>.json         SurveyJS JSON, one per form (multi-page for PegaQ questionnaires)
  forms.json                    every form: source rule, each field (Pega control -> SurveyJS type, verified flag)
  bindings.json                 form <-> flow action <-> assignment <-> candidate group / assignee
  camunda7/*.bpmn, camunda8/*.bpmn   one deployable demo process per bound form (user task with the form key)
  camunda7/user-tasks.fragment.xml, camunda8/...  the user-task elements to paste into the real process
  react/                        QuestionnaireForm.jsx, surveyRuntime.js, camundaTasks.js, TaskFormPage.jsx, forms/index.js
  pegaq_discovery.json          every property seen on Rule-PegaQ-* rules and whether it was understood
  issues.json                   unmapped controls, untranslatable conditions, missing choices, source defects

Sources read (in this order):
  1. Constellation  Rule-UI-View (pxViewMetadata JSON)                 - verified on a real export
  2. Pega Survey    Rule-PegaQ-QuestionGroup / -Question / -QuestionCollection  - alias tables, NOT verified
  3. Legacy UI      Rule-HTML-Section (pyRegions/pyCells)              - verified for field/label/grid cells
Standard library only.

EXIT CODES (design principle: never guess silently - flag or stop; every flag names rule, field/method and exact reason)
  0 converted, nothing to review | 1 conversion error / unsupported rule type / unrecognised structure
  2 human review required: NO converted file unless --allow-review (exit code stays 2) | 3 nothing to convert (empty/placeholder rules)
  Flags: <out>/<feature>/issues.json and REVIEW_REQUIRED.md. Catalogue: pega-ui-foundation/references/review-flags.md

CAMUNDA 7 vs 8 (what differs in this feature - details in pega-ui-foundation/references/camunda-7-vs-8.md)
  user task form   C7 camunda:formKey="surveyjs:<Id>"            | C8 <zeebe:userTask/> + zeebe:formDefinition externalReference
  queue / creator  C7 camunda:candidateGroups / camunda:assignee  | C8 zeebe:assignmentDefinition candidateGroups / assignee="=var"
  React task API   C7 /engine-rest/task, typed variables          | C8 /v2/user-tasks/search, plain JSON      (camundaClient.js)
  SurveyJS JSON and React components are identical for both.
"""
import argparse
import copy
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.environ.get('PEGA_UI_FOUNDATION') or os.path.join(HERE, '..', '..', 'pega-ui-foundation', 'scripts')))
import pegaxml as PX   # noqa: E402
import bpmn as BP      # noqa: E402

CMAP = json.load(open(os.path.join(HERE, 'control_map.json'), encoding='utf-8'))
_CTRL = {k.lower(): v for k, v in CMAP['controls'].items()}


def control_spec(name):
    """Resolve a control name through aliases -> (canonical name, spec) or (None, None)."""
    seen = set()
    key = (name or '').strip()
    while key and key.lower() in _CTRL and key.lower() not in seen:
        seen.add(key.lower())
        spec = _CTRL[key.lower()]
        if 'alias' in spec:
            key = spec['alias']
            continue
        return key, spec
    return None, None


# ============================================================================ shared helpers
class Conv:
    def __init__(self, repo, issues):
        self.repo = repo
        self.issues = issues
        self.whens = repo.when_rules()
        self.views = {}
        for r in repo.rules('Rule-UI-View'):
            with PX.guard(self.issues, r, 'view read'):
                meta = r.json('pxViewMetadata')
                if meta:
                    self.views.setdefault(r.name.upper(), []).append((r, meta, r.json('pxContextMetadata') or {}))
        self.fieldvalues = {}
        for r in repo.rules('Rule-Obj-FieldValue'):
            with PX.guard(self.issues, r, 'field value'):
                parts = r.ins_name.split('!')
                if len(parts) >= 3:
                    self.fieldvalues.setdefault((parts[1].upper()), []).append(
                        dict(value=parts[2] if len(parts) > 2 else r.name, label=r.t('pyLocalizedValue') or r.t('pyLabel') or parts[-1]))

    def view(self, name, cls=None):
        hits = self.views.get((name or '').upper(), [])
        if cls:
            for h in hits:
                if h[0].applies_to.upper() == cls.upper():
                    return h
        return hits[0] if hits else None

    def label(self, val, cls):
        if val is None:
            return None
        if isinstance(val, str):
            if val.startswith('@L '):
                return val[3:].strip() or None
            if val.startswith('@FL '):
                p = self.repo.prop_info(val[4:].strip().lstrip('.'), cls)
                return (p or {}).get('label') or PX.prop_path(val[4:])
        return val

    def condition(self, val, what, rule, form_id, where=None):
        """config.visibility / required / readOnly / disabled -> (static bool) or SurveyJS expression string."""
        if val is None or val == '' or val is False:
            return False
        if val is True or str(val).lower() == 'true':
            return True
        s = str(val).strip()
        src = s
        if s.startswith('@W '):
            src = s[3:].strip()            # When rule name -> translate() expands it
        elif s.startswith('@P '):
            return '{%s} = true' % PX.prop_path(s)
        tr = PX.translate(src, self.whens)
        if tr.get('surveyjs'):
            return tr['surveyjs']
        why = tr.get('error') or '; '.join('%s: %s' % kv for kv in (tr.get('untranslated') or {}).items()) or 'unknown'
        self.issues.add('warning', 'condition-not-translated',
                        '%s condition %r cannot be expressed in SurveyJS (%s). The condition is NOT applied - the field is shown/required/enabled '
                        'unconditionally until a human writes the SurveyJS expression' % (what, s, why), rule,
                        where='%s of %s' % (what, where) if where else what, form=form_id)
        return None

    def choices_for(self, prop, cls, config, rule, form_id):
        """Returns (choices list | None, choicesByUrl dict | None)."""
        ds = config.get('datasource') if isinstance(config, dict) else None
        if isinstance(ds, dict) and ds.get('name'):
            fields = ds.get('fields') or {}
            return None, dict(url='/api/datapages/%s' % ds['name'],
                              valueName=PX.prop_path(fields.get('value') or fields.get('key') or '') or 'value',
                              titleName=PX.prop_path(fields.get('text') or '') or 'text')
        if isinstance(ds, str) and ds.startswith('D_'):
            return None, dict(url='/api/datapages/%s' % ds, valueName='value', titleName='text')
        info = self.repo.prop_info(prop.split('.')[-1], cls) if prop else None
        if info and info.get('picklist'):
            return [c['value'] if c['label'] == c['value'] else dict(value=c['value'], text=c['label']) for c in info['picklist']], None
        ts = (info or {}).get('table_source')
        if ts:
            from urllib.parse import urlencode
            base = '/api/datapages/%s' % ts['name'] if ts['kind'] == 'datapage' else '/api/lookup/%s' % ts['name']
            qs = urlencode(ts['params']) if ts['params'] else ''
            val = ts['value'] or 'value'
            return None, dict(url=base + ('?' + qs if qs else ''), valueName=val, titleName=ts['text'] or val)
        if info and info.get('dataPage'):
            return None, dict(url='/api/datapages/%s' % info['dataPage'], valueName='value', titleName='text')
        fv = self.fieldvalues.get((prop or '').split('.')[-1].upper())
        if fv:
            return [c['value'] if c['label'] == c['value'] else dict(value=c['value'], text=c['label']) for c in fv], None
        self.issues.add('warning', 'choices-missing', 'no answer list (picklist, field values or data page) found for property %s; the question is emitted '
                        'WITHOUT choices - add them or a data source' % prop, rule, field=prop, form=form_id)
        return None, None


def apply_spec(q, spec):
    for k, v in spec.items():
        if k not in ('verified', 'note', 'pegaq', 'alias', 'dynamic', 'skip', 'type'):
            q.setdefault(k, copy.deepcopy(v))


# ============================================================================ 1. Constellation views
LIST_TEMPLATES = {'SimpleTable', 'ListView', 'Table', 'DataReference', 'ListPage', 'MultiRecordDisplayAsTable'}


class ViewConverter:
    def __init__(self, conv):
        self.c = conv

    def convert(self, rule, meta, ctx, form_id):
        cls = rule.applies_to
        fields, elements = [], []
        self._walk(meta, cls, rule, form_id, '', elements, fields, depth=0)
        cfg = meta.get('config', {})
        if str(cfg.get('NumCols', '1')) in ('2', '3'):
            n = int(cfg['NumCols'])
            for i, e in enumerate(elements):
                if e.get('type') not in ('matrixdynamic', 'panel', 'paneldynamic', 'html'):
                    e['startWithNewLine'] = (i % n == 0)
        return elements, fields

    def _q_from_field(self, node, cls, rule, form_id, prefix, fields):
        t = node.get('type')
        cfg = node.get('config', {}) or {}
        prop = PX.prop_path(cfg.get('value')) if cfg.get('value') else None
        name = (prefix + '.' + prop) if (prefix and prop) else prop
        canon, spec = control_spec(t)
        info = self.c.repo.prop_info(prop.split('.')[-1], cls) if prop else None
        if spec is None:
            hint = (' The property type %s would suggest %s, but that is NOT assumed.' % (info['type'], CMAP['property_type_default'][info['type']])
                    if info and info.get('type') in CMAP['property_type_default'] else '')
            self.c.issues.add('error', 'unmapped-control', 'Pega control %r is not in control_map.json: unrecognised control, so no SurveyJS question type is '
                              'chosen for it (a read-only placeholder is emitted).%s Add a row to control_map.json after checking a real sample.' % (t, hint),
                              rule, form=form_id, field=name)
            q = dict(type='text', name=name or 'unmapped_%d' % len(fields), title=self.c.label(cfg.get('label'), cls) or name,
                     description='[UNMAPPED Pega control: %s]' % t, readOnly=True)
            fields.append(dict(pega_control=t, property=name, surveyjs='text', mapped=False))
            return q
        if spec.get('skip'):
            return None
        q = dict(type=spec['type'], name=name, title=self.c.label(cfg.get('label'), cls) or (info or {}).get('label') or prop)
        apply_spec(q, spec)
        if cfg.get('helperText'):
            q['description'] = self.c.label(cfg['helperText'], cls)
        if cfg.get('placeholder'):
            q['placeholder'] = self.c.label(cfg['placeholder'], cls)
        if t == 'Currency':
            if cfg.get('allowDecimals') in (True, 'true'):
                q['step'] = 0.01
            if cfg.get('currencyISOCode'):
                q['description'] = (q.get('description', '') + ' ' if q.get('description') else '') + 'Currency: %s' % cfg['currencyISOCode']
        if info and info.get('maxLength') and q['type'] in ('text', 'comment') and q.get('inputType') in (None, 'email', 'tel', 'url'):
            try:
                q['maxLength'] = int(info['maxLength'])
            except ValueError:
                pass
        if info and (info.get('validate') or '').lower() == 'validemailaddress' and 'validators' not in q:
            q['validators'] = [dict(type='email')]
        for key, target in (('visibility', 'visibleIf'), ('required', 'isRequired'), ('readOnly', 'readOnly'), ('disabled', 'readOnly')):
            if key in cfg:
                # a constant is never emitted as an expression: "visible/required/read-only = false" is the default (nothing to write),
                # except an explicit visible=false, which hides the field
                explicit_false = cfg[key] is False or str(cfg[key]).strip().lower() == 'false'
                v = False if explicit_false else self.c.condition(cfg[key], key, rule, form_id, where=name)
                if v is True:
                    if target != 'visibleIf':          # visible=true is SurveyJS's default
                        q[target] = True
                elif explicit_false and target == 'visibleIf':
                    q['visible'] = False
                elif isinstance(v, str):
                    q[{'visibleIf': 'visibleIf', 'isRequired': 'requiredIf', 'readOnly': 'enableIf'}[target]] = (
                        v if target != 'readOnly' else '!(%s)' % v)
        if spec['type'] in ('dropdown', 'radiogroup', 'checkbox', 'tagbox') and 'choicesByUrl' not in q:
            ch, by_url = self.c.choices_for(prop, cls, cfg, rule, form_id)
            if ch:
                q['choices'] = ch
            if by_url:
                q['choicesByUrl'] = by_url
        fields.append(dict(pega_control=t, property=name, label=q.get('title'), surveyjs=q['type'],
                           verified=bool(spec.get('verified')), mapped=True, from_source=bool(prop)))
        return q

    def _walk(self, node, cls, rule, form_id, prefix, out, fields, depth):
        if depth > 12:
            return
        t = node.get('type')
        cfg = node.get('config', {}) or {}
        if t in CMAP['widget_nodes']:
            fields.append(dict(pega_control=t, surveyjs=None, mapped=False, note='case/portal widget, not a form field'))
            return
        if t == 'reference' and (cfg.get('type') in (None, 'view')):
            self._reference(node, cls, rule, form_id, prefix, out, fields, depth)
            return
        if t == 'SimpleTableSelect':
            q = self._table_select(cfg, cls, rule, form_id, prefix, fields)
            if q:
                out.append(q)
            return
        if t in ('Group', 'FieldGroup') or (t == 'Region' and cfg.get('heading')):
            panel = dict(type='panel', name='%s_%d' % (t.lower(), len(out)), title=self.c.label(cfg.get('heading') or cfg.get('label'), cls),
                         elements=[])
            for ch in node.get('children') or []:
                self._walk(ch, cls, rule, form_id, prefix, panel['elements'], fields, depth + 1)
            if panel['elements']:
                out.append(panel)
            return
        if t and t not in CMAP['non_field_nodes']:
            q = self._q_from_field(node, cls, rule, form_id, prefix, fields)
            if q:
                out.append(q)
            return
        for ch in node.get('children') or []:
            self._walk(ch, cls, rule, form_id, prefix, out, fields, depth + 1)

    def _reference(self, node, cls, rule, form_id, prefix, out, fields, depth):
        cfg = node.get('config', {})
        ref = self.c.view(cfg.get('name'), cfg.get('ruleClass'))
        label = None
        for ip in cfg.get('inheritedProps') or []:
            if ip.get('prop') == 'label':
                label = self.c.label(ip.get('value'), cls)
        if ref is None:
            self.c.issues.add('warning', 'view-not-found', 'referenced view %s not in export' % cfg.get('name'), rule, form=form_id)
            return
        rrule, rmeta, rctx = ref
        ctx_prop = PX.prop_path(cfg.get('authorContext')) if cfg.get('authorContext') else None
        rtemplate = (rmeta.get('config') or {}).get('template')
        if rtemplate in LIST_TEMPLATES or any(pl.get('pagelist', '').lstrip('.') == ctx_prop for pl in rctx.get('$pagelists', []) if ctx_prop):
            # list/table view -> walk it; a SimpleTableSelect inside produces the table
            sub = []
            self._walk(rmeta, rrule.applies_to, rrule, form_id, prefix, sub, fields, depth + 1)
            for q in sub:
                if label and not q.get('title'):
                    q['title'] = label
            out.extend(sub)
            return
        name = ((prefix + '.') if prefix else '') + ctx_prop if ctx_prop else prefix
        sub = []
        self._walk(rmeta, rrule.applies_to, rrule, form_id, name, sub, fields, depth + 1)
        if not sub:
            return
        if ctx_prop or label:
            out.append(dict(type='panel', name='panel_%s' % PX.slug(cfg.get('name'), '_'), title=label, elements=sub))
        else:
            out.extend(sub)

    def _table_select(self, cfg, cls, rule, form_id, prefix, fields):
        mode = (cfg.get('selectionMode') or '').lower()
        target = PX.prop_path(cfg.get('readonlyContextList') or cfg.get('selectionList') or cfg.get('value') or '')
        ref_list = cfg.get('referenceList') or ''
        cols = []
        for preset in cfg.get('presets') or []:
            for region in preset.get('children') or []:
                for col in region.get('children') or []:
                    c = col.get('config', {})
                    cp = PX.prop_path(c.get('value'))
                    canon, spec = control_spec(col.get('type'))
                    cols.append(dict(name=cp, title=self.c.label(c.get('label'), cfg.get('contextClass') or cls) or cp,
                                     cellType='text' if not spec or spec['type'] in ('text',) else spec['type']))
        label = self.c.label(cfg.get('label'), cls)
        if cfg.get('renderMode') == 'ReadOnly' or (not mode and cols):
            fields.append(dict(pega_control='SimpleTableSelect(readonly)', property=target, surveyjs='matrixdynamic', mapped=True, verified=True))
            return dict(type='matrixdynamic', name=(prefix + '.' if prefix else '') + (target or 'table'), title=label,
                        readOnly=True, allowAddRows=False, allowRemoveRows=False, rowCount=0, columns=cols,
                        description='Rows come from %s' % ref_list if str(ref_list).startswith('D_') else None) if cols else None
        # selection from a data page
        key = PX.prop_path(cfg.get('selectionKey') or '')
        primary = PX.prop_path(cfg.get('primaryField') or '')
        dp = ref_list if str(ref_list).startswith('D_') else None
        q = dict(type='tagbox' if mode == 'multi' else 'dropdown',
                 name=(prefix + '.' if prefix else '') + ((target or key) if mode == 'multi' else (key or target)),
                 title=label or key, searchEnabled=True)
        if dp:
            q['choicesByUrl'] = dict(url='/api/datapages/%s' % dp, valueName=(key or '').split('.')[-1] or 'value',
                                     titleName=(primary or '').split('.')[-1] or 'text')
        fields.append(dict(pega_control='SimpleTableSelect(%s)' % (mode or 'single'), property=q['name'], surveyjs=q['type'],
                           mapped=True, verified=False, note='data-page selection -> dropdown/tagbox with choicesByUrl'))
        return q


# ============================================================================ 2. PegaQ (Pega Survey) - alias driven
PQ = dict(
    group_questions=['pyQuestion', 'pyQuestions', 'pyQuestionList', 'pyQuestionsList', 'pyQuestionPageQuestions', 'pyQuestionGroupList',
                     'pyQuestionsInPage', 'pyQuestionPageList', 'pyQuestionnaireQuestions'],
    q_ref=['pyPSName', 'pyQuestionName', 'pyQuestion', 'pyQuestionID', 'pyQuestionRuleName', 'pyRuleName', 'pyName', 'pyQuestionKey'],
    q_kind=['Type', 'pyQuestionType', 'pyQuestionRuleType', 'pyType', 'pyRuleType'],
    title=['pyQuestionPageTitle', 'pyPageTitle', 'pyTitle', 'pyHeading', 'pyLabel'],
    text=['DisplayTextWrapper', 'pyQuestionText', 'pyQuestionLabel', 'pyText', 'pyDisplayText', 'pyCaption', 'pyLabel', 'pyDescription'],
    mode=['QuestionMode', 'Mode', 'pyAnswerMode', 'pyQuestionMode', 'pyAnswerType', 'pyMode', 'pyQuestionType', 'pyAnswerFormatType'],
    prop=['PropertyName', 'pyAnswerProperty', 'pyPropertyName', 'pyAnswerPropertyName', 'pyProperty', 'pyValueProperty', 'pyAnswerRef'],
    options=['pyAnswer', 'pyAnswers', 'pyAnswerOptions', 'pyOptions', 'pyAnswerList', 'pyChoices', 'pyAnswersList', 'pyRadioButtons',
             'pyDropdownOptions', 'pyAnswerChoices', 'pyRows', 'pyAnswerRows'],
    opt_text=['DisplayValue', 'pyDisplayValue', 'pyAnswerDisplayValue', 'pyLocalizedValue', 'pyLabel', 'pyText', 'pyDisplayText'],
    opt_value=['Value', 'pyValue', 'pyAnswerValue', 'pyStandardValue', 'pyKey'],
    opt_score=['Score', 'pyScore', 'pyAnswerScore', 'pyWeight'],
    opt_when=['pyWhen', 'pyWhenName', 'pyDisplayWhen'],
    opt_id=['pyAnswerID', 'pyAnswerId', 'pyRowID', 'pyID'],
    opt_prop=['pyPropertyName', 'pyProperty', 'pyAnswerProperty'],
    columns=['pyRadioButtonHeader', 'pyRadioButtonHeaderDetails', 'pyHeaderDetails', 'pyColumns', 'pyColumnList'],
    col_label=['pyColumnLabel', 'pyLabel', 'pyDisplayValue', 'pyHeader'],
    col_value=['pyValue', 'pyColumnValue'],
    col_prop=['pyColumnProperty', 'pyPropertyName', 'pyProperty'],
    fmt=['pyFormat', 'pyAnswerFormat', 'pyFreeformFormat', 'pyFreeFormFormat', 'pyDataType', 'pyType'],
    required=['pyRequired', 'pyIsRequired', 'pyMandatory', 'pyAnswerRequired'],
    visible=['pyVisibleWhen', 'pyDisplayWhen', 'pyWhen', 'pyCondition', 'pyQuestionWhen', 'pyShowWhen'],
    help=['pyHelpText', 'pyQuestionHelpText', 'pyInstructions', 'pySmartInfo', 'pyHint'],
    direction=['Direction', 'pyDirection', 'pyAnswerDirection', 'pyLayoutDirection'],
    section=['pyCustomSection', 'pyAnswerSection', 'pySectionName', 'pyCustomSectionName'],
    datasource=['pyDataPage', 'pyDataSource', 'pyReportName', 'pyActivityName', 'pyDynamicSelectSource'],
    ds_display=['pyPropertyForDisplay', 'pyOptionDisplay', 'pyPropForOptionDisplay', 'pyDisplayProperty'],
    ds_value=['pyPropertyForValue', 'pyOptionValue', 'pyPropForOptionValue', 'pyValuePropertyName'],
    min=['pyMinValue', 'pyMinimumValue', 'pyMin'], max=['pyMaxValue', 'pyMaximumValue', 'pyMax'],
    score_eval=['pyScoreEvaluationType', 'pyScoreType'],
    dynamic_rows=['pyDynamicRows', 'pyAllowAddRows', 'pyRowsType'],
)


class PegaQConverter:
    """Pega Survey rules. Stored property names are matched through alias tables (PQ). The FIRST entry of each list is the name observed in a real
    export (Pega 8.x RAP, group list pyQuestion/pyPSName; question PropertyName, QuestionMode, DisplayTextWrapper, pyAnswer Value/DisplayValue/Score);
    the others are unverified fallbacks. pegaq_discovery.json lists what each run saw and understood."""

    def __init__(self, conv, out_dir):
        self.c = conv
        self.used = {}         # class -> {tag: count used}
        self.seen = {}         # class -> {tag: count seen}
        self.questions = {r.name.upper(): r for r in conv.repo.rules('Rule-PegaQ-Question')}
        self.complex = {r.name.upper(): r for r in conv.repo.rules('Rule-PegaQ-QuestionCollection')}
        self.groups = conv.repo.rules('Rule-PegaQ-QuestionGroup')
        self.other = [c for c in conv.repo.classes() if c.startswith('Rule-PegaQ-') and c not in
                      ('Rule-PegaQ-Question', 'Rule-PegaQ-QuestionCollection', 'Rule-PegaQ-QuestionGroup')]

    def _get(self, rule, el, key, scalar=True):
        for tag in PQ[key]:
            if scalar:
                v = rule.t(tag, el=el)
                if v is not None:
                    self.used.setdefault(rule.cls, {}).setdefault(tag, 0)
                    self.used[rule.cls][tag] += 1
                    return v
            else:
                e = (el if el is not None else rule.el).find(tag)
                if e is not None and len(e):
                    self.used.setdefault(rule.cls, {}).setdefault(tag, 0)
                    self.used[rule.cls][tag] += 1
                    return list(e)
        return None

    def _note_seen(self, rule):
        d = self.seen.setdefault(rule.cls, {})
        for e in rule.el:
            if e.get('null') != 'true' and e.tag not in ('orphanStrings',) and not e.tag.startswith(('pz', 'px')):
                d[e.tag] = d.get(e.tag, 0) + 1

    def _options(self, rule, el=None):
        out = []
        for pg in self._get(rule, el, 'options', scalar=False) or []:
            v = self._get(rule, pg, 'opt_value')
            t = self._get(rule, pg, 'opt_text') or v
            if v is None and t is None:
                continue
            o = dict(value=v if v is not None else t, text=t)
            s = self._get(rule, pg, 'opt_score')
            if s is not None:
                o['score'] = s
            w = self._get(rule, pg, 'opt_when')
            if w:
                cond = self.c.condition('@W ' + w, 'answer when', rule, None, where='answer of question %s' % rule.name)
                if isinstance(cond, str):
                    o['visibleIf'] = cond
            rid = self._get(rule, pg, 'opt_id')
            if rid:
                o['id'] = rid
            p = self._get(rule, pg, 'opt_prop')
            if p:
                o['property'] = PX.prop_path(p)
            out.append(o)
        return out

    def question(self, rule, form_id, fields):
        self._note_seen(rule)
        mode = self._get(rule, None, 'mode') or ''
        text = self._get(rule, None, 'text') or rule.label
        src_prop = PX.prop_path(self._get(rule, None, 'prop') or '')
        prop = src_prop or PX.slug(rule.name, '_')
        canon, spec = control_spec(mode)
        if spec is None:
            low = mode.lower()
            for kw, c in (('radio', 'RadioButtons'), ('dynamic', 'Dropdown'), ('drop', 'Dropdown'), ('check', 'Checkboxes'),
                          ('file', 'FileUpload'), ('display text', 'Show Display Text Only'), ('free', 'TextInput'),
                          ('slider', 'Slider'), ('date', 'Date')):
                if kw in low:
                    canon, spec = control_spec(c)
                    break
        if canon == 'TextInput':
            fmt = self._get(rule, None, 'fmt')
            if fmt and fmt in CMAP['freeform_formats']:
                canon, spec = control_spec(CMAP['freeform_formats'][fmt])
        if spec is None:
            section = self._get(rule, None, 'section')
            self.c.issues.add('error', 'pegaq-unknown-mode', 'question answer mode %r not understood%s' % (
                mode, ' (custom section %s - convert that section)' % section if section else ''), rule, form=form_id)
            canon, spec = control_spec('TextInput')
        if spec['type'] == 'html':
            q = dict(type='html', name=prop, html='<p>%s</p>' % text)
        else:
            q = dict(type=spec['type'], name=prop, title=text)
            apply_spec(q, spec)
        opts = self._options(rule)
        if spec['type'] in ('radiogroup', 'dropdown', 'checkbox', 'tagbox'):
            if opts:
                q['choices'] = [dict(value=o['value'], text=o['text'], **({'visibleIf': o['visibleIf']} if 'visibleIf' in o else {}))
                                for o in opts]
                scores = {str(o['value']): o['score'] for o in opts if 'score' in o}
                if scores:
                    q['pegaScores'] = scores          # custom property, read by surveyRuntime.js scoring
            ds = self._get(rule, None, 'datasource')
            if ds:
                q['choicesByUrl'] = dict(url='/api/datapages/%s' % ds, valueName=PX.prop_path(self._get(rule, None, 'ds_value') or 'value'),
                                         titleName=PX.prop_path(self._get(rule, None, 'ds_display') or 'text'))
            if not opts and not ds:
                self.c.issues.add('warning', 'choices-missing', 'no answers found for question %s with the alias table; emitted WITHOUT choices' % rule.name, rule, field=rule.name, form=form_id)
        if (self._get(rule, None, 'direction') or '').lower().startswith('hor'):
            q['colCount'] = 0
        req = self._get(rule, None, 'required')
        if req and req.lower() in ('true', 'yes', 'y'):
            q['isRequired'] = True
        h = self._get(rule, None, 'help')
        if h:
            q['description'] = h
        for k, t in (('min', 'min'), ('max', 'max')):
            v = self._get(rule, None, k)
            if v is not None:
                q[t] = v
        fields.append(dict(pega_control='PegaQ:%s' % (mode or '?'), property=prop, label=text, surveyjs=q['type'],
                           mapped=True, verified=False, rule=rule.ref(), from_source=bool(src_prop) and q['type'] != 'html'))
        return q

    def complex_question(self, rule, form_id, fields):
        self._note_seen(rule)
        mode = (self._get(rule, None, 'mode') or '').lower()
        text = self._get(rule, None, 'text') or rule.label
        rows = self._options(rule)
        cols = []
        for pg in self._get(rule, None, 'columns', scalar=False) or []:
            cols.append(dict(value=self._get(rule, pg, 'col_value') or self._get(rule, pg, 'col_label'),
                             text=self._get(rule, pg, 'col_label'), property=PX.prop_path(self._get(rule, pg, 'col_prop') or '')))
        name = PX.slug(rule.name, '_')
        if 'radio' in mode and cols:
            q = dict(type='matrix', name=name, title=text, columns=[dict(value=c['value'], text=c['text']) for c in cols],
                     rows=[dict(value=r.get('id') or r['value'], text=r['text']) for r in rows])
        elif 'check' in mode:
            q = dict(type='checkbox', name=name, title=text, choices=[dict(value=r['value'], text=r['text']) for r in rows])
        elif 'table' in mode or (cols and any(c['property'] for c in cols)):
            q = dict(type='matrixdynamic', name=name, title=text, rowCount=max(len(rows), 1),
                     columns=[dict(name=(c['property'] or PX.slug(c['text'] or 'col', '_')).split('.')[-1], title=c['text'], cellType='text') for c in cols])
        else:   # free form: one text question per row, grouped in a panel (dynamic rows -> paneldynamic)
            dyn = (self._get(rule, None, 'dynamic_rows') or '').lower() in ('true', 'dynamic', 'yes')
            inner = [dict(type='text', name=(r.get('property') or PX.slug(r.get('id') or r['text'] or 'row', '_')).split('.')[-1],
                          title=r['text']) for r in rows] or [dict(type='text', name='value', title=text)]
            q = (dict(type='paneldynamic', name=name, title=text, templateElements=inner, panelCount=1) if dyn
                 else dict(type='panel', name=name, title=text, elements=inner))
        if not rows and not cols:
            self.c.issues.add('warning', 'pegaq-complex-empty', 'complex question %s: no rows/columns found with the alias table' % rule.name,
                              rule, form=form_id)
        fields.append(dict(pega_control='PegaQ-Complex:%s' % (mode or '?'), property=name, label=text, surveyjs=q['type'],
                           mapped=True, verified=False, rule=rule.ref()))
        return q

    def page(self, grp, form_id, fields):
        """One QuestionGroup (question page) -> one SurveyJS page."""
        self._note_seen(grp)
        elements = []
        for pg in self._get(grp, None, 'group_questions', scalar=False) or []:
            qname = self._get(grp, pg, 'q_ref')
            if not qname:
                continue
            kind = (self._get(grp, pg, 'q_kind') or '').lower()
            r = (self.complex.get(qname.upper()) if 'complex' in kind or 'collection' in kind else None) \
                or self.questions.get(qname.upper()) or self.complex.get(qname.upper())
            if r is None:
                self.c.issues.add('warning', 'pegaq-question-missing', 'question %s used on page %s is not in the export' % (qname, grp.name),
                                  grp, form=form_id)
                continue
            q = self.complex_question(r, form_id, fields) if r.cls == 'Rule-PegaQ-QuestionCollection' else self.question(r, form_id, fields)
            vis = self._get(grp, pg, 'visible')
            if vis:
                c = self.c.condition('@W ' + vis if re.match(r'^\w+$', vis) else vis, 'question visibility', grp, form_id, where='question %s on page %s' % (qname, grp.name))
                if isinstance(c, str):
                    q['visibleIf'] = c
            req = self._get(grp, pg, 'required')
            if req and req.lower() in ('true', 'yes'):
                q['isRequired'] = True
            elements.append(q)
        # questions not referenced through a list but by orphan-free names (fallback): nothing else is guessed
        return dict(name=PX.slug(grp.name, '_'), title=self._get(grp, None, 'title') or grp.label, elements=elements)

    def discovery(self):
        out = {}
        for cls, tags in self.seen.items():
            used = self.used.get(cls, {})
            out[cls] = dict(understood=sorted(t for t in tags if t in used),
                            not_understood=sorted(t for t in tags if t not in used),
                            note='Add relevant not_understood tags to the PQ alias table in convert_questionnaires.py')
        return out


# ============================================================================ 3. Legacy sections
CELL_LABEL_TYPES = {'LABEL'}
CELL_FIELD_TYPES = {'FIELD'}
VIS_ALIASES = ['pyVisibleCondition', 'pyVisibleWhen', 'pyVisibilityCondition', 'pyWhen', 'pyCondition']


class SectionConverter:
    def __init__(self, conv):
        self.c = conv

    def convert(self, rule, form_id, fields):
        elements = []
        self._walk(rule, rule.el, rule.applies_to, form_id, elements, fields, grid=None, pending_label=[None])
        return elements

    def _walk(self, rule, el, cls, form_id, out, fields, grid, pending_label):
        # a repeating grid: this element carries the page-list source
        src = rule.t('pyPageListProperty', el=el)
        if src and (rule.t('pyRepeatDirection', el=el) or '').lower() in ('repeatgrid', 'grid', 'top', 'bottom', '') and el is not rule.el:
            cols, sub_fields = [], []
            self._collect_cells(rule, el, cls, form_id, cols, sub_fields, as_columns=True)
            if cols:
                name = PX.prop_path(src.split('.')[-1] if src.startswith('D_') else src)
                readonly = src.startswith('D_') or all(c.get('readOnly') for c in cols)
                out.append(dict(type='matrixdynamic', name=name, title=rule.t('pyLabel', el=el) or rule.label,
                                readOnly=readonly, allowAddRows=not readonly, allowRemoveRows=not readonly, rowCount=0,
                                columns=[{k: v for k, v in c.items() if k != 'readOnly'} for c in cols],
                                description=('Rows come from %s' % src) if src.startswith('D_') else None))
                fields.append(dict(pega_control='RepeatGrid', property=name, surveyjs='matrixdynamic', mapped=True, verified=True))
            return
        if el.tag == 'page' and rule.t('pyType', el=el) in CELL_LABEL_TYPES | CELL_FIELD_TYPES:
            self._cell(rule, el, cls, form_id, out, fields, pending_label)
        for ch in el:
            if len(ch):
                self._walk(rule, ch, cls, form_id, out, fields, grid, pending_label)

    def _collect_cells(self, rule, el, cls, form_id, cols, fields, as_columns):
        pend = [None]
        for e in el.iter('page'):
            if rule.t('pyType', el=e) in CELL_LABEL_TYPES | CELL_FIELD_TYPES:
                tmp = []
                self._cell(rule, e, cls, form_id, tmp, fields, pend)
                for q in tmp:
                    cols.append(dict(name=q['name'].split('.')[-1], title=q.get('title'), cellType='text' if q['type'] in ('text', 'html') else q['type'],
                                     readOnly=q.get('readOnly', False)))

    def _cell(self, rule, el, cls, form_id, out, fields, pending_label):
        typ = rule.t('pyType', el=el)
        val = rule.t('pyValue', el=el)
        if typ in CELL_LABEL_TYPES:
            pending_label[0] = val if val and not val.startswith('.') else pending_label[0]
            if val and val.startswith('.'):
                typ = 'FIELD'
            else:
                return
        if not val or not val.startswith('.'):
            return
        ctrl = rule.t('pyFormat', el=el) or rule.t('pyControlName', el=el) or rule.t('pyControl', el=el) or ''
        prop = PX.prop_path(val)
        info = self.c.repo.prop_info(prop.split('.')[-1], cls)
        canon, spec = control_spec(ctrl)
        if spec is None and not ctrl and info and info.get('type') in CMAP['property_type_default']:
            # the cell names no control at all: Pega uses the property's own default input, so the property type decides - flagged, not silent
            canon, spec = control_spec(CMAP['property_type_default'][info['type']])
            self.c.issues.add('warning', 'control-from-property-type', 'the cell names no control; the input type was taken from the property type %s '
                              '(%s) - confirm it' % (info['type'], CMAP['property_type_default'][info['type']]), rule, form=form_id, field=prop)
        if spec is None:
            canon, spec = control_spec('TextInput')
            self.c.issues.add('error', 'unmapped-control', 'legacy control %r is not in control_map.json: unrecognised control, so no SurveyJS question type is '
                              'chosen for it (emitted as a plain text placeholder)' % ctrl, rule, form=form_id, field=prop)
        if spec.get('skip'):
            return
        title = pending_label[0] or rule.t('pyLabelValue', el=el) or (info or {}).get('label') or prop
        pending_label[0] = None
        q = dict(type=spec['type'], name=prop, title=title)
        apply_spec(q, spec)
        if (rule.t('pyReadOnly', el=el) == 'true') or (rule.t('pyEditOptions', el=el) or '').lower() == 'read-only' or ctrl == 'pxDisplayText':
            q['readOnly'] = True
        if rule.t('pyRequired', el=el) == 'true':
            q['isRequired'] = True
        vis = (rule.t('pyVisible', el=el) or 'ALWAYS').upper()
        if vis not in ('ALWAYS', ''):
            cond = next((rule.t(a, el=el) for a in VIS_ALIASES if rule.t(a, el=el)), None)
            v = self.c.condition(cond, 'visibility', rule, form_id, where=prop) if cond else None
            if isinstance(v, str):
                q['visibleIf'] = v
            elif vis == 'NEVER':
                q['visible'] = False
        if spec['type'] in ('dropdown', 'radiogroup', 'checkbox', 'tagbox'):
            ch, by_url = self.c.choices_for(prop, cls, {}, rule, form_id)
            if ch:
                q['choices'] = ch
            if by_url:
                q['choicesByUrl'] = by_url
        fields.append(dict(pega_control=ctrl or '(none)', property=prop, label=title, surveyjs=q['type'], mapped=True,
                           verified=bool(spec.get('verified')), from_source=True))
        out.append(q)


# ============================================================================ flow binding (which form at which user task)
FA_VIEW = ['pyViewReference', 'pyHTMLStreamName', 'pySectionName', 'pySection', 'pyStreamName']


def flow_bindings(repo, issues):
    """flow action -> form; assignment shape -> flow action, routing. Returns list of dicts."""
    fas = {}
    for r in repo.rules('Rule-Obj-FlowAction'):
        with PX.guard(issues, r, 'flow action'):
            nm = r.name.split(' ')[-1]
            view = next((r.t(a) for a in FA_VIEW if r.t(a) and r.t(a) != nm.lower()), None) or r.t('pyViewReference')
            fas[nm.upper()] = dict(flow_action=nm, label=r.t('pyLabel'), form_rule=view or nm, cls=r.applies_to,
                                   post_activity=r.t('pyLocalActionActivity'), pre_activity=r.t('pyPreActivity'),
                                   validation=r.t('pyValidationRule') or r.t('pyValidate'), rule=r.ref())
    out = []
    for f in repo.rules('Rule-Obj-Flow'):
        with PX.guard(issues, f, 'flow binding'):
            shapes = {s.tag: s for s in f.pages('pyModelProcess/pyShapes')}
            conns = f.pages('pyModelProcess/pyConnectors')
            for sid, s in shapes.items():
                kind = f.t('pyFromMODefName', el=s) or ''
                if kind not in ('Assignment', 'AssignmentSF', 'SubProcess'):
                    continue
                holder = s.find('pzRuleParamsHolder')
                calls = s.find('pyCallParams')
                approval_view = (f.t('pyApprovalSection', el=holder) if holder is not None else None) or \
                                (f.t('pyApprovalSectionName', el=calls) if calls is not None else None)
                if kind == 'SubProcess' and not approval_view:
                    continue
                actions = [f.t('pyExpression', el=c) for c in conns if f.t('pyFrom', el=c) == sid and f.t('pyConditionType', el=c) == 'Action']
                actions += [f.t('pyActionName', el=p) or f.t('pyFlowAction', el=p) for p in f.pages('pyLocalActionsPL', el=s)]
                actions = [a for a in actions if a]
                wb = f.t('pyWorkBasket', el=s) or (f.t('pyWorkBasketToAssign', el=holder) if holder is not None else None)
                rp = s.find('pyRouterProp/pyCallParams')
                op = f.t('Operator', el=rp) if rp is not None else None
                route_to = f.t('pyRouteTo', el=s)
                assign = {}
                if wb and (route_to in (None, 'Workbasket') or kind == 'SubProcess'):
                    assign = dict(candidateGroups=[PX.slug(wb)], pega_workbasket=wb)
                elif op:
                    literal = op.strip().startswith('"')
                    assign = dict(assignee=None if literal else PX.prop_path(op).split('.')[-1], pega_operator=op, hard_coded_person=literal)
                    if literal:
                        issues.add('defect', 'hard-coded-operator', 'the assignment routes work to the single named person %s instead of a queue; no group or assignee '
                                   'is invented for it (the user task is left unassigned) - decide a group or the case creator' % op,
                                   f, where='router property Operator of assignment shape %s' % sid)
                if not assign and kind != 'AssignmentSF':
                    issues.add('warning', 'assignment-unresolved', 'no work basket or operator route could be read for this assignment (route type %r); the user task is '
                           'generated WITHOUT any candidate group or assignee - nothing is assumed' % route_to, f, where='assignment shape %s' % sid)
                targets = actions or ([approval_view] if approval_view else [])
                for a in targets:
                    fa = fas.get(a.upper(), dict(flow_action=a, form_rule=a))
                    form_rule = fa.get('form_rule') if a != approval_view else approval_view
                    out.append(dict(flow=f.name, flow_rule=f.ref(), flow_class=f.applies_to, shape=sid, shape_kind=kind,
                                    task_name=f.t('pyMOName', el=s) or a, flow_action=a, form_rule=form_rule,
                                    post_submit_activity=fa.get('post_activity'), sla=f.t('pySLA', el=s) or (f.t('pySLA', el=holder) if holder is not None else None),
                                    work_status=f.t('pyWorkStatus', el=s), assignment=assign or None))
    return out


# ============================================================================ main
def form_id_for(name, cls, taken):
    base = PX.ident(name)
    fid = base if base not in taken else PX.ident((cls or '').split('-')[-1] + '_' + name)
    n = 2
    while fid in taken:
        fid = '%s%d' % (base, n)
        n += 1
    taken.add(fid)
    return fid


def _signature(elements):
    """Ordered (name, title, choices) of the questions of a page - what a user sees and what is stored."""
    sig = []
    for e in elements:
        ch = e.get('choices') or []
        ch = [c.get('value') if isinstance(c, dict) else c for c in ch]
        sig.append((e.get('name'), (e.get('title') or '').strip(), tuple(str(c) for c in ch)))
    return sig


def _signature_diff(view_sig, pq_sig):
    """Human-readable differences between two signatures; [] when identical (same questions, same order)."""
    diffs = []
    if len(view_sig) != len(pq_sig):
        diffs.append('view has %d questions, PegaQ path has %d' % (len(view_sig), len(pq_sig)))
    for i, (v, p) in enumerate(zip(view_sig, pq_sig), 1):
        for what, a_, b_ in zip(('name', 'title', 'choices'), v, p):
            if a_ != b_:
                diffs.append('question %d %s: view=%r PegaQ=%r' % (i, what, a_, b_))
    return diffs


def clean(o):
    if isinstance(o, dict):
        return {k: clean(v) for k, v in o.items() if v is not None and v != [] and v != ''}
    if isinstance(o, list):
        return [clean(x) for x in o]
    return o


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('xml_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when human review is required (exit 2) or errors exist (exit 1); the exit code is unchanged')
    ap.add_argument('--all-views', action='store_true', help='also convert views that are not DefaultForm templates')
    a = ap.parse_args()

    repo = PX.Repo(a.xml_dir, a.scope)
    issues = PX.Issues()
    conv = Conv(repo, issues)
    final = os.path.join(a.out_dir, 'questionnaires')
    out = final + '.staging'            # everything is written here first; PX.finalize() decides what reaches `final`
    shutil.rmtree(PX.longpath(out), ignore_errors=True)
    forms, surveys, taken = {}, {}, set()

    # ---- 1. Constellation views
    vc = ViewConverter(conv)
    pegaq_group_names = {g.name.upper() for g in repo.rules('Rule-PegaQ-QuestionGroup')}
    for name, hits in sorted(conv.views.items()):
        for rule, meta, ctx in hits:
            with PX.guard(issues, rule, 'view -> SurveyJS'):
                tmpl = (meta.get('config') or {}).get('template')
                is_q_page = name in pegaq_group_names
                if tmpl != 'DefaultForm' and not a.all_views and not is_q_page:
                    continue
                fid = form_id_for(rule.name, rule.applies_to, taken)
                fields = []
                elements, fields = vc.convert(rule, meta, ctx, fid)
                if not any(f.get('mapped') for f in fields if f.get('surveyjs')):
                    taken.discard(fid)
                    continue
                surveys[fid] = dict(title=rule.label, description='Migrated from Pega %s' % rule.ref(), showQuestionNumbers='off',
                                    pages=[dict(name=PX.slug(rule.name, '_'), elements=elements)])
                forms[fid] = dict(form_id=fid, source='constellation-view' + (' (questionnaire page)' if is_q_page else ''), rule=rule.ref(),
                                  pega_name=rule.name, pega_class=rule.applies_to, template=tmpl, fields=fields)

    # ---- 2. Pega Survey (PegaQ)
    pq = PegaQConverter(conv, out)
    for grp in pq.groups:
        with PX.guard(issues, grp, 'question page'):
            sib_id = next((k for k, f in forms.items() if f['pega_name'].upper() == grp.name.upper()), None)
            if sib_id is not None:
                # sibling Constellation view already converted (exact metadata wins). The PegaQ path is still run on the
                # group and compared with the view: this proves (or disproves) the PegaQ property aliases on real data,
                # and the group is recorded as covered so that it is never dropped silently.
                scratch = []
                pq_page = pq.page(grp, sib_id + '__pegaq_check', scratch)
                view_sig = _signature(surveys[sib_id]['pages'][0]['elements'])
                pq_sig = _signature(pq_page['elements'])
                diffs = _signature_diff(view_sig, pq_sig)
                forms[sib_id].setdefault('covers', []).append(grp.ref())
                forms[sib_id]['pegaq_crosscheck'] = dict(group=grp.ref(), questions_pegaq=len(pq_sig), questions_view=len(view_sig),
                                                         identical=not diffs, differences=diffs)
                if diffs:
                    issues.add('warning', 'pegaq-view-mismatch', 'the PegaQ question page and its sibling Constellation view describe different questions; '
                               'the view was used. Differences: %s' % '; '.join(diffs), grp, where='question page %s' % grp.name, form=sib_id)
                else:
                    issues.add('info', 'pegaq-matches-view', 'PegaQ question page %s was converted through its sibling view; the independent PegaQ path gives the same '
                               'questions, labels and choices (%d)' % (grp.name, len(pq_sig)), grp)
                continue
            fid = form_id_for(grp.name, grp.applies_to, taken)
            fields = []
            page = pq.page(grp, fid, fields)
            surveys[fid] = dict(title=page['title'], description='Migrated from Pega %s (PegaQ - verify against Pega)' % grp.ref(),
                                showQuestionNumbers='on', pages=[page])
            forms[fid] = dict(form_id=fid, source='pegaq-question-page', rule=grp.ref(), pega_name=grp.name, pega_class=grp.applies_to,
                              fields=fields, verified=False)
    if pq.other:
        issues.add('warning', 'pegaq-unhandled-classes', 'Pega Survey rule classes present in the export but not converted: %s' % ', '.join(pq.other),
                   ', '.join(pq.other), where='rule class')
    # questionnaire = a flow that walks through question pages -> one multi-page survey
    for f in repo.rules('Rule-Obj-Flow'):
        with PX.guard(issues, f, 'questionnaire flow'):
            pages = []
            for s in f.pages('pyModelProcess/pyShapes'):
                ref = None
                for tag in ('pyQuestionGroup', 'pyQuestionPage', 'pyQuestionGroupName', 'pyImplementation'):
                    v = f.t(tag, el=s)
                    if v and v.upper() in pegaq_group_names:
                        ref = v
                if ref:
                    pages.append(ref)
            if len(pages) > 1:
                fid = form_id_for(f.name + 'Questionnaire', f.applies_to, taken)
                fields, spages = [], []
                for p in pages:
                    g = next(x for x in pq.groups if x.name.upper() == p.upper())
                    spages.append(pq.page(g, fid, fields))
                surveys[fid] = dict(title=f.label, description='Questionnaire flow %s (PegaQ - verify branching)' % f.ref(),
                                    showProgressBar='top', pages=spages)
                forms[fid] = dict(form_id=fid, source='pegaq-questionnaire-flow', rule=f.ref(), pega_name=f.name, pega_class=f.applies_to,
                                  fields=fields, verified=False, pages=pages)
                issues.add('warning', 'pegaq-branching', 'page order was taken from the order of the flow shapes; the connector conditions between the '
                           'question pages (skip/branch logic) were NOT converted - add them as page visibleIf', f, where='connectors between question pages')

    # ---- 3. legacy sections bound to flow actions (or all field sections with --all-views)
    bindings = flow_bindings(repo, issues)
    bound_rules = {(b['form_rule'] or '').upper() for b in bindings}
    sc = SectionConverter(conv)
    for rule in repo.rules('Rule-HTML-Section'):
        with PX.guard(issues, rule, 'section -> SurveyJS'):
            if rule.name.upper() in {f['pega_name'].upper() for f in forms.values()}:
                continue
            if not a.all_views and rule.name.upper() not in bound_rules:
                continue
            fid = form_id_for(rule.name, rule.applies_to, taken)
            fields = []
            elements = sc.convert(rule, fid, fields)
            if not elements:
                taken.discard(fid)
                continue
            surveys[fid] = dict(title=rule.label, description='Migrated from Pega %s' % rule.ref(), showQuestionNumbers='off',
                                pages=[dict(name=PX.slug(rule.name, '_'), elements=elements)])
            forms[fid] = dict(form_id=fid, source='legacy-section', rule=rule.ref(), pega_name=rule.name, pega_class=rule.applies_to, fields=fields)

    # ---- link bindings to form ids
    by_rule = {}
    for fid, f in forms.items():
        by_rule.setdefault(f['pega_name'].upper(), []).append(f)
    for b in bindings:
        cands = by_rule.get((b['form_rule'] or '').upper(), [])
        exact = [f for f in cands if (f['pega_class'] or '').upper() == (b['flow_class'] or '').upper()] or cands
        b['form_id'] = exact[0]['form_id'] if exact else None
        b['form_key'] = 'surveyjs:%s' % b['form_id'] if b['form_id'] else None
        if not b['form_id']:
            issues.add('warning', 'task-without-form', 'the assignment shows %r but no SurveyJS form could be built for it (not a form view/section in '
                       'the export, or it has no convertible fields); no user-task snippet is generated for it' % b['form_rule'], b['flow_rule'],
                       where='assignment shape %s (%s)' % (b['shape'], b['task_name']))

    # ---- referenced-but-undefined properties (typos in the source app)
    for fid, f in forms.items():
        for fld in f['fields']:
            p = fld.get('property')
            if p and fld.get('from_source') and '.' not in p and not repo.prop(p) and not p.startswith(('py', 'px', 'pz')):
                issues.add('warning', 'property-not-defined', 'form field %s has no Rule-Obj-Property in the export (typo, or defined '
                           'in a built-on application): its label, type, length and choices could not be verified' % p, f['rule'], field=p)

    # ---- design principle: anything mapped by assumption is flagged, never silently accepted
    def walk_q(els):
        for e in els or []:
            yield e
            yield from walk_q(e.get('elements'))
    for fid, f in forms.items():
        if f['source'].startswith('pegaq'):
            issues.add('warning', 'pegaq-unverified', 'Pega Survey (PegaQ) stored property names are matched through an alias table that was never '
                       'verified against a real export: question text, answers, scores, visibility and required flags of this form may be wrong or '
                       'missing - compare questionnaires/pegaq_discovery.json with the rule', f['rule'], where='all questions of the page/flow', form=fid)
            continue
        by_ctl = {}
        for fld in f['fields']:
            if fld.get('mapped') and fld.get('surveyjs') and fld.get('verified') is False:
                by_ctl.setdefault((fld['pega_control'], fld['surveyjs']), []).append(fld.get('property') or fld.get('label') or '?')
        for (ctl, sj), names in sorted(by_ctl.items()):
            issues.add('warning', 'control-mapping-unverified', 'Pega control %s -> SurveyJS %s is taken from documentation only and has never been seen '
                       'in a real export: check rendering, validation and the stored value format' % (ctl, sj), f['rule'],
                       where='control %s on field(s) %s' % (ctl, ', '.join(names[:10]) + (' ...' if len(names) > 10 else '')), form=fid)
    for fid, sv in surveys.items():
        for pg in sv['pages']:
            for e in walk_q(pg['elements']):
                by = e.get('choicesByUrl') or {}
                if by.get('url'):
                    issues.add('warning', 'datapage-endpoint-assumed', 'choices are loaded from %s (value field %r, text field %r). Pega only defines the '
                               'data page NAME; this HTTP endpoint, its parameters and its response fields are an assumption of the converter - '
                               'implement the endpoint and confirm it' % (by['url'], by.get('valueName'), by.get('titleName')), forms[fid]['rule'],
                               where='question %s' % e.get('name'), form=fid)
                m = re.search(r'Rows come from (D_\w+)', e.get('description') or '')
                if m:
                    issues.add('warning', 'datapage-endpoint-assumed', 'rows of this read-only table come from data page %s; the HTTP endpoint '
                               '/api/datapages/%s and its response shape are an assumption of the converter - implement and confirm it' % (m.group(1), m.group(1)),
                               forms[fid]['rule'], where='question %s' % e.get('name'), form=fid)

    # ---- write
    for fid, s in surveys.items():
        PX.write_json(os.path.join(out, 'surveys', fid + '.json'), clean(s))
    PX.write_json(os.path.join(out, 'forms.json'), forms)
    PX.write_json(os.path.join(out, 'bindings.json'), bindings)
    PX.write_json(os.path.join(out, 'pegaq_discovery.json'), pq.discovery())
    for t in BP.targets(a.camunda):
        d = os.path.join(out, 'camunda%s' % t)
        tasks = []
        for i, b in enumerate(bindings):
            if not b['form_id']:
                continue
            asg = b['assignment'] or {}
            xml = BP.user_task(t, 'task_%s' % b['form_id'], b['task_name'], b['form_key'], asg.get('candidateGroups'),
                               asg.get('assignee'), documentation='Pega %s / %s, flow action %s, SLA %s' % (
                                   b['flow'], b['shape'], b['flow_action'], b['sla'] or '-'))
            tasks.append(xml)
            PX.write_text(os.path.join(d, 'form_%s.bpmn' % b['form_id']),
                          BP.sequence_process(t, 'Form_%s' % b['form_id'], 'Form %s' % b['form_id'], [('task_%s' % b['form_id'], xml)],
                                              documentation='Demo/test process: one user task showing SurveyJS form %s' % b['form_id']))
        if tasks:          # no bound user tasks -> no snippet file
            PX.write_text(os.path.join(d, 'user-tasks.fragment.xml'), BP.wrap_fragment(t, tasks, 'User tasks with SurveyJS form keys (Camunda %s)' % t))
    # react
    rd = os.path.join(out, 'react')
    assets = os.path.join(HERE, '..', 'assets', 'react')
    os.makedirs(rd, exist_ok=True)
    for f in os.listdir(assets):
        shutil.copy(os.path.join(assets, f), rd)
    PX.write_text(os.path.join(rd, 'forms', 'index.js'),
                  '// GENERATED by convert_questionnaires.py - form key "surveyjs:<id>" -> SurveyJS JSON\n' +
                  ''.join("import %s from '../../surveys/%s.json';\n" % (fid, fid) for fid in surveys) +
                  '\nexport const FORMS = {\n' + ''.join('  %s,\n' % fid for fid in surveys) + '};\n\n'
                  'export function formFor(formKey) {\n  const id = String(formKey || "").replace(/^surveyjs:/, "");\n  return FORMS[id] || null;\n}\n')
    BP.write_notes(out, 'questionnaires', a.camunda)
    n_fields = sum(len([x for x in f['fields'] if x.get('surveyjs')]) for f in forms.values())
    PX.report_load_errors(repo, issues)
    code = PX.finalize(issues, final, out, 'questionnaires', a.allow_review, converted=len(forms))
    print('questionnaires: %d forms (%d fields) | %d bound to user tasks | exit %d (%s) | issues %s -> %s'
          % (len(forms), n_fields, len([b for b in bindings if b['form_id']]), code, PX.EXIT_MEANING[code], issues.summary(), final))
    sys.exit(code)


if __name__ == '__main__':
    main()
