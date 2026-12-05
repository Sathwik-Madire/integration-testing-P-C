#!/usr/bin/env python3
"""
audit_coverage.py - prove that every source rule of the four UI features is ACCOUNTED FOR in the migration output.

Usage:
    python audit_coverage.py <xml_dir> <migration_out_dir> [--scope app|all] [--json PATH] [--md PATH]

For ANY Pega export (nothing is specific to one application) it
  1. lists the source rules per feature straight from the extracted XML (same scope/version rules as the converters),
  2. looks for each rule in the migration output:
        converted  - the rule's provenance string (`<Class> <instance name> (<ruleset> <version>)`) is cited by a generated artifact
                     (correspondence.json, forms.json, reports.json, specs/*.json, portalConfig.json, ...), or - for PegaQ questions,
                     which are consumed through their question page - the question text appears in a generated survey,
        flagged    - the rule is cited by a finding in <feature>/issues.json (skipped / empty / not implemented / needs a decision),
        UNACCOUNTED- neither: the converter dropped it silently,
  3. writes coverage_audit.json + COVERAGE.md and exits per the design principle.

EXIT CODES (design principle - nothing is guessed or dropped silently)
  0  every source rule is converted or explicitly flagged, nothing to review
  1  error: output folder or XML folder missing / unreadable
  2  human review required: at least one source rule is UNACCOUNTED (silently dropped) - each is listed with class and name
  3  nothing to audit: the export holds no rule of the audited classes
The audit never writes into the converted files; it only reports.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pegaxml as PX  # noqa: E402

# Pega rule types that belong to each feature. This is Pega's own rule-type taxonomy, not application data.
FEATURES = {
    'correspondence': ['Rule-Obj-Corr', 'Rule-Notification', 'Rule-Service-Email', 'Data-EmailAccount'],
    'questionnaires': ['Rule-PegaQ-QuestionGroup', 'Rule-PegaQ-Question', 'Rule-PegaQ-QuestionCollection'],
    'reports': ['Rule-Obj-Report-Definition', 'Rule-UI-Insight'],
    'portals': ['Rule-Portal', 'Rule-Persona', 'Data-Admin-Operator-AccessGroup'],
}
SKIP_DIRS = {'original', '_xml', '_rap', 'node_modules', '__pycache__'}
REF_RE = re.compile(r'^(?P<cls>[A-Z][\w-]*-[\w-]+) (?P<name>.+?) \((?P<rs>\S+) (?P<ver>\S+)\)$')


def norm_ref(cls, name):
    """Class + instance name, case/whitespace/'!'-insensitive, without ruleset and version (a rule is the same rule in every version)."""
    return (cls.upper(), re.sub(r'[\s!]+', '|', name.strip().upper()))


def refs_in(obj, acc):
    """Every provenance string found anywhere in a JSON value (also inside longer strings such as 'a; b')."""
    if isinstance(obj, str):
        for piece in re.split(r'[;\n]', obj):
            m = REF_RE.match(piece.strip())
            if m:
                acc.add(norm_ref(m.group('cls'), m.group('name')))
    elif isinstance(obj, dict):
        for v in obj.values():
            refs_in(v, acc)
    elif isinstance(obj, list):
        for v in obj:
            refs_in(v, acc)


def names_in(obj, acc):
    """Every dict key and string value (upper-case) - used ONLY for classes whose outputs are keyed by the rule's own name."""
    if isinstance(obj, str):
        acc.add(obj.strip().upper())
    elif isinstance(obj, dict):
        for k, v in obj.items():
            acc.add(str(k).strip().upper())
            names_in(v, acc)
    elif isinstance(obj, list):
        for v in obj:
            names_in(v, acc)


# rule types whose generated output is keyed by the exact instance name (e.g. portalConfig.json -> access_groups -> "<RuleSet>:<Name>")
NAME_KEYED = {'Data-Admin-Operator-AccessGroup', 'Rule-Portal', 'Rule-Persona'}


def collect_output(out_dir, feature):
    """-> (converted refs, flagged refs, survey text blob) found under out_dir/<feature>."""
    root = os.path.join(out_dir, feature)
    converted, flagged, blob, names = set(), set(), [], set()
    if not os.path.isdir(root):
        return converted, flagged, '', names
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if d not in SKIP_DIRS]
        for f in fn:
            if not f.endswith('.json'):
                continue
            p = os.path.join(dp, f)
            try:
                data = json.load(open(PX.longpath(p), encoding='utf-8'))
            except (OSError, ValueError):
                continue
            if f == 'issues.json':
                refs_in(data, flagged)
            else:
                refs_in(data, converted)
                names_in(data, names)
                if os.path.basename(dp) == 'surveys':
                    blob.append(json.dumps(data, ensure_ascii=False))
    return converted, flagged, '\n'.join(blob), names


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('xml_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--json')
    ap.add_argument('--md')
    a = ap.parse_args()
    if not os.path.isdir(a.xml_dir) or not os.path.isdir(a.out_dir):
        print('ERROR: xml_dir or out_dir does not exist')
        return 1
    repo = PX.Repo(a.xml_dir, a.scope)

    result, total, unaccounted_n = {}, 0, 0
    for feat, classes in FEATURES.items():
        conv, flag, surveys, names = collect_output(a.out_dir, feat)
        rows = []
        for cls in classes:
            for r in repo.rules(cls, include_unavailable=True):
                key = norm_ref(r.cls, r.ins_name)
                if key in conv:
                    status, how = 'converted', 'cited by a generated artifact'
                elif cls == 'Rule-PegaQ-Question' and (r.t('pyDescription') or '').strip() and r.t('pyDescription').strip() in surveys:
                    status, how = 'converted', 'question text present in a generated survey'
                elif cls in NAME_KEYED and r.ins_name.strip().upper() in names:
                    status, how = 'converted', 'present by its exact name in a generated artifact'
                elif key in flag:
                    status, how = 'flagged', 'cited by a finding in %s/issues.json' % feat
                else:
                    status, how = 'UNACCOUNTED', 'not in any generated artifact and not in issues.json'
                rows.append(dict(rule=r.ref(), cls=cls, name=r.ins_name, status=status, how=how))
        result[feat] = rows
        total += len(rows)
        unaccounted_n += sum(1 for x in rows if x['status'] == 'UNACCOUNTED')

    summary = {f: dict(source=len(rs), converted=sum(x['status'] == 'converted' for x in rs),
                       flagged=sum(x['status'] == 'flagged' for x in rs),
                       unaccounted=sum(x['status'] == 'UNACCOUNTED' for x in rs)) for f, rs in result.items()}
    out = dict(summary=summary, rules=result, exit=3 if total == 0 else 2 if unaccounted_n else 0)
    jp = a.json or os.path.join(a.out_dir, 'coverage_audit.json')
    mp = a.md or os.path.join(a.out_dir, 'COVERAGE.md')
    PX.write_json(jp, out)
    lines = ['# Coverage audit - every source rule accounted for?', '',
             '| feature | source rules | converted | flagged | UNACCOUNTED |', '|---|---|---|---|---|']
    for f, s in summary.items():
        lines.append('| %s | %d | %d | %d | %d |' % (f, s['source'], s['converted'], s['flagged'], s['unaccounted']))
    bad = [(f, x) for f, rs in result.items() for x in rs if x['status'] == 'UNACCOUNTED']
    if bad:
        lines += ['', '## UNACCOUNTED rules (silently dropped - human review required)', '']
        lines += ['* `%s` (%s): %s' % (x['rule'], f, x['how']) for f, x in bad]
    fl = [(f, x) for f, rs in result.items() for x in rs if x['status'] == 'flagged']
    if fl:
        lines += ['', '## Flagged rules (see <feature>/issues.json for the reason)', '']
        lines += ['* `%s` (%s)' % (x['rule'], f) for f, x in fl]
    PX.write_text(mp, '\n'.join(lines) + '\n')
    for f, s in summary.items():
        print('%-15s source %3d | converted %3d | flagged %3d | UNACCOUNTED %3d' % (f, s['source'], s['converted'], s['flagged'], s['unaccounted']))
    print('-> %s, %s' % (jp, mp))
    return out['exit']


if __name__ == '__main__':
    sys.exit(main())
