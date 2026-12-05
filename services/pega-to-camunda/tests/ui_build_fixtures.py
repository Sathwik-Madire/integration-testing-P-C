#!/usr/bin/env python3
"""
Synthetic Pega export (pega_zip_parser.py XML layout) covering features ABSENT from the HSBCPaym reference export:
dropdown/checkbox/date/integer/required/visibility-by-When/embedded page/unknown control, legacy section with a
repeating grid, PegaQ question pages + complex matrix question + questionnaire flow, correspondence with
when/otherwise, forEach, withEmbedded, include fragment, old <<.X>> syntax, style block, comments and entities,
SUM/COUNT summary report with stacked chart, pie report, list report with case-insensitive contains, relative dates,
parameters and grouped filter logic, a data page backed by a report, a chart insight on a landing page,
a role-based portal with design-time portal, persona, operator, work group and work basket.

usage: python build_fixtures.py <out_xml_dir>
NOTE: PegaQ property names here follow the alias tables (they are NOT taken from a real export).
"""
import json
import os
import sys
from xml.sax.saxutils import escape

OUT = sys.argv[1] if len(sys.argv) > 1 else 'fixture_xml'
RS = 'Fixture'
CLS = 'Fix-App-Work-Claim'
n = [0]


def node(name, v, ind):
    pad = '  ' * ind
    if isinstance(v, dict):
        return '%s<%s pegaType="@Z:S?N:">\n%s\n%s</%s>' % (pad, name, '\n'.join(node(k, x, ind + 1) for k, x in v.items()), pad, name)
    if isinstance(v, list) and v and isinstance(v[0], dict):
        pages = []
        for i, pg in enumerate(v, 1):
            pages.append('%s  <page index="%d">\n%s\n%s  </page>' % (pad, i, '\n'.join(node(k, x, ind + 2) for k, x in pg.items()), pad))
        return '%s<%s pegaType="@Z:L?N:">\n%s\n%s</%s>' % (pad, name, '\n'.join(pages), pad, name)
    if isinstance(v, list):
        return '%s<%s pegaType="@Z:l?N:">\n%s\n%s</%s>' % (pad, name, '\n'.join('%s  <item>%s</item>' % (pad, escape(x)) for x in v), pad, name)
    return '%s<%s pegaType="@Z:s?N:">%s</%s>' % (pad, name, escape(str(v)), name)


def rule(cls, ins_name, props, ruleset=RS):
    n[0] += 1
    key = '%s %s #20260101T000000.%03d GMT' % (cls.upper(), ins_name.replace('!', ' '), n[0])
    props = dict(props)
    props.setdefault('pxInsName', ins_name)
    props.setdefault('pyRuleAvailable', 'Yes')
    props.setdefault('pxUpdateDateTime', '20260101T000000.%03d GMT' % n[0])
    body = '\n'.join(node(k, v, 1) for k, v in props.items())
    xml = '<?xml version="1.0" encoding="UTF-8"?>\n<pegaRule class="%s" classification="other" instanceKey="%s" sourceBin="fixture" recordNo="%d" ruleSet="%s" ruleSetVersion="01-01-01">\n%s\n</pegaRule>\n' % (
        cls, escape(key, {'"': '&quot;'}), n[0], ruleset, body)
    d = os.path.join(OUT, 'other', cls)
    os.makedirs(d, exist_ok=True)
    open(os.path.join(d, 'fixture_%05d.xml' % n[0]), 'w', encoding='utf-8').write(xml)


def prop(name, typ='Text', label=None, **extra):
    p = dict(pyPropertyName=name, pyClassName=CLS, pyLabel=label or name, pyStringType=typ, pyPropertyMode='Single Value')
    p.update(extra)
    rule('Rule-Obj-Property', '%s!%s' % (CLS.upper(), name.upper()), p)


def when(name, cond):
    rule('Rule-Obj-When', '%s!%s' % (CLS.upper(), name.upper()),
         dict(pyClassName=CLS, pyRuleName=name, pyCondition=[dict(pyConditionLabel='1', pyConditionValue1String=cond)]))


def view(name, meta, ctx=None, cls=CLS):
    rule('Rule-UI-View', '%s!VIEW!%s' % (cls.upper(), name.upper()),
         dict(pyClassName=cls, pyRuleName=name, pyLabel=name, pxViewMetadata=json.dumps(meta), pxContextMetadata=json.dumps(ctx or {})))


def fld(t, p, label=None, **cfg):
    c = dict(value='@P .%s' % p, label=label or '@FL .%s' % p)
    c.update(cfg)
    return dict(type=t, config=c)


# ----------------------------------------------------------------- application + data model
rule('Rule-Application', 'FIXAPP!01.01.01', dict(pyRuleName='FixApp', pyRuleSetList=['Fixture:01-01']))
prop('Name', label='Full name', pyMaxLength='80')
prop('Email', label='E-mail', pyEditValidate='ValidEmailAddress')
prop('Age', 'Integer', 'Age')
prop('Amount', 'Decimal', 'Claim amount')
prop('Consent', 'TrueFalse', 'I agree')
prop('DOB', 'Date', 'Date of birth')
prop('Country', label='Country', pyTableOption='PromptList',
     pyPromptTableList=[dict(pyStandardValue='IN', pyLocalizedValue='India'), dict(pyStandardValue='US', pyLocalizedValue='United States')])
prop('Smoker', label='Smoker')
prop('Street')
prop('City')
prop('Dependents', 'Text', 'Dependents', pyPropertyMode='PageList')
for s in ('New', 'Pending-Review', 'Resolved-Completed'):
    rule('Rule-Obj-FieldValue', '%s!PYSTATUSWORK!%s' % ('WORK-', s.upper()), dict(pyClassName='Work-', pyFieldName='pyStatusWork', pyLocalizedValue=s))
when('IsAdult', '.Age > 17')
when('HasConsent', '.Consent EQUALS "true" ')
when('IsIndia', '@(Pega-RULES:ExpressionEvaluators).compareTwoStrings(.Country, "EQUALS", "IN")')

# ----------------------------------------------------------------- Constellation form
view('AddressView', dict(name='AddressView', type='View', config=dict(template='DefaultForm'),
                         children=[dict(name='Fields', type='Region', children=[fld('TextInput', 'Street'), fld('TextInput', 'City')])]))
view('ApplicantDetails', dict(name='ApplicantDetails', type='View', config=dict(template='DefaultForm', NumCols='2'), children=[
    dict(name='Fields', type='Region', children=[
        fld('TextInput', 'Name', required=True),
        fld('Email', 'Email'),
        fld('Integer', 'Age'),
        fld('Date', 'DOB'),
        fld('Dropdown', 'Country', listType='associated', datasource='@ASSOCIATED .Country'),
        fld('Checkbox', 'Consent', visibility='@W IsAdult'),
        fld('Currency', 'Amount', '@L Amount claimed', currencyISOCode='EUR', allowDecimals=True, required='@E .Country == \'IN\''),
        dict(type='reference', config=dict(name='AddressView', type='view', authorContext='.Address',
                                           inheritedProps=[dict(prop='label', value='@L Address')])),
        fld('Location2', 'City', '@L Where'),
        fld('TextArea', 'Notes', '@L Notes', visibility="@E .Country == 'US' && .Age >= 21"),
    ])]))

# ----------------------------------------------------------------- legacy section with repeating grid
rule('Rule-HTML-Section', '%s!LEGACYAPPLICANT' % CLS.upper(), dict(pyClassName=CLS, pyStreamName='LegacyApplicant', pyLabel='Legacy applicant', pyRegions=[dict(
    pyCells=[dict(pyType='LABEL', pyValue='Applicant name'), dict(pyType='FIELD', pyValue='.Name', pyFormat='pxTextInput', pyRequired='true'),
             dict(pyType='LABEL', pyValue='Country of residence'), dict(pyType='FIELD', pyValue='.Country', pyFormat='pxDropdown'),
             dict(pyType='FIELD', pyValue='.Consent', pyFormat='pxCheckbox', pyVisible='IF', pyVisibleWhen='HasConsent'),
             dict(pyType='FIELD', pyValue='.DOB', pyFormat='pxDateTime', pyReadOnly='true')],
    pyLayouts=[dict(pyPageListProperty='.Dependents', pyRepeatDirection='RepeatGrid', pyLabel='Dependents',
                    pyCells=[dict(pyType='FIELD', pyValue='.Name', pyFormat='pxTextInput'), dict(pyType='FIELD', pyValue='.Age', pyFormat='pxInteger')])])]))

# ----------------------------------------------------------------- PegaQ
rule('Rule-PegaQ-Question', '%s!SMOKER' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='Smoker', pyQuestionText='Do you smoke?',
     pyAnswerMode='Radio Buttons', pyAnswerProperty='.Smoker', pyRequired='true', pyDirection='Horizontal',
     pyAnswers=[dict(pyDisplayValue='Yes', pyValue='Y', pyScore='5'), dict(pyDisplayValue='No', pyValue='N', pyScore='0')]))
rule('Rule-PegaQ-Question', '%s!HEIGHT' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='Height', pyQuestionText='Height (cm)',
     pyAnswerMode='Freeform', pyFormat='Integer', pyAnswerProperty='.Height', pyMinValue='50', pyMaxValue='250'))
rule('Rule-PegaQ-Question', '%s!INTRO' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='Intro', pyQuestionText='Please answer honestly.',
     pyAnswerMode='Show Display Text Only'))
rule('Rule-PegaQ-QuestionCollection', '%s!SYMPTOMS' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='Symptoms', pyQuestionText='How often do you have',
     pyAnswerType='Radio Buttons', pyAnswers=[dict(pyAnswerID='cough', pyDisplayValue='Cough', pyValue='cough'),
                                               dict(pyAnswerID='fever', pyDisplayValue='Fever', pyValue='fever')],
     pyRadioButtonHeader=[dict(pyLabel='Never', pyValue='0'), dict(pyLabel='Sometimes', pyValue='1'), dict(pyLabel='Often', pyValue='2')],
     pyMysteryProperty='kept for discovery log'))
rule('Rule-PegaQ-QuestionGroup', '%s!HEALTHPAGE' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='HealthPage', pyQuestionPageTitle='Health',
     pyQuestions=[dict(pyQuestionName='Intro'), dict(pyQuestionName='Smoker', pyQuestionType='Simple'),
                  dict(pyQuestionName='Symptoms', pyQuestionType='Complex', pyVisibleWhen='IsAdult'), dict(pyQuestionName='Missing')]))
rule('Rule-PegaQ-QuestionGroup', '%s!LIFESTYLEPAGE' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='LifestylePage', pyQuestionPageTitle='Lifestyle',
     pyQuestions=[dict(pyQuestionName='Height')]))
rule('Rule-Obj-Flow', '%s!HEALTHQUESTIONNAIRE' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='HealthQuestionnaire', pyLabel='Health questionnaire',
     pyModelProcess=dict(pyShapes=dict(Start1=dict(pyFromMODefName='Start'), QP1=dict(pyFromMODefName='QuestionPage', pyQuestionGroup='HealthPage'),
                                       QP2=dict(pyFromMODefName='QuestionPage', pyQuestionGroup='LifestylePage'), End1=dict(pyFromMODefName='End')))))

# ----------------------------------------------------------------- flows binding forms to tasks
rule('Rule-Obj-FlowAction', '%s!LEGACYAPPLICANT' % CLS.upper(), dict(pyClassName=CLS, pyActionName='LegacyApplicant', pyLabel='Legacy applicant', pyHTMLStreamName='LegacyApplicant'))
rule('Rule-Obj-FlowAction', '%s!APPLICANTDETAILS' % CLS.upper(), dict(pyClassName=CLS, pyActionName='ApplicantDetails', pyLabel='Applicant details', pyViewReference='ApplicantDetails',
     pyLocalActionActivity='SendWelcome'))
rule('Rule-Obj-Flow', '%s!CLAIMFLOW' % CLS.upper(), dict(pyClassName=CLS, pyRuleName='ClaimFlow', pyModelProcess=dict(
    pyShapes=dict(Start1=dict(pyFromMODefName='Start'),
                  A1=dict(pyFromMODefName='Assignment', pyMOName='Intake', pyRouteTo='Workbasket', pyWorkBasket='Intake@fix', pySLA='IntakeSLA'),
                  A2=dict(pyFromMODefName='Assignment', pyMOName='Details', pyRouterProp=dict(pyCallParams=dict(Operator='.pxCreateOperator'))),
                  End1=dict(pyFromMODefName='End')),
    pyConnectors=[dict(pyFrom='Start1', pyTo='A1'), dict(pyFrom='A1', pyTo='A2', pyConditionType='Action', pyExpression='LegacyApplicant'),
                  dict(pyFrom='A2', pyTo='End1', pyConditionType='Action', pyExpression='ApplicantDetails')])))

# ----------------------------------------------------------------- correspondence
WELCOME = '''<!-- header comment -->
<style>p { color: #333; } .x{font-weight:bold}</style>
<table class="frame" style="width:100%; border-collapse: collapse" cellpadding="4" bgcolor="#ffffff">
<tr><td colspan="2">Dear <<.Name>> &amp; family,&nbsp;welcome!</td></tr>
</table>
<pega:when test="IsAdult">
<p>As an adult (<pega:reference name=".Age"/> years) you can sign alone.</p>
</pega:when>
<pega:otherwise>
<p>A guardian must sign.</p>
</pega:otherwise>
<ul>
<pega:forEach name=".Dependents">
<li><pega:reference name="$this.Name"></pega:reference> ({$THIS.Age})</li>
</pega:forEach>
</ul>
<pega:withEmbedded name=".Address"><p>Address: <pega:reference name=".Street"/>, <p:r n=".City"/></p></pega:withEmbedded>
<pega:when test=".Email"><p>We will write to <pega:reference name=".Email" mode="normal"/>.</p></pega:when>
<pega:include name="Footer" type="Rule-Corr-Fragment"/>
<p onclick="alert(1)" class="x">Ref: <pega:reference name="Param.Ref"/></p>'''
rule('Rule-Obj-Corr', '%s!WELCOME!EMAIL' % CLS.upper(), dict(pyClassName=CLS, pyStreamName='Welcome', pyCorrType='Email', pySourceStream=WELCOME))
rule('Rule-Corr-Fragment', '%s!FOOTER' % CLS.upper(), dict(pyClassName=CLS, pyStreamName='Footer',
     pySourceStream='<hr/><p>Kind regards,<br/>Claims team <pega:reference name=".pyID"/></p>'))
rule('Rule-Obj-Corr', '%s!REMINDER!SMS' % CLS.upper(), dict(pyClassName=CLS, pyStreamName='Reminder', pyCorrType='SMS',
     pySourceStream='Hi <<.Name>>, your claim <<.pyID>> is pending.'))
rule('Rule-Obj-Activity', '%s!SENDWELCOME' % CLS.upper(), dict(pyClassName=CLS, pyActivityName='SendWelcome', pySteps=[
    dict(pyStepsActivityName='Property-Set', pyParamArray=[dict(PropertiesName='Param.Subject', PropertiesValue='"Welcome " + .Name + " - claim " + .pyID'),
                                                         dict(PropertiesName='Param.To', PropertiesValue='.Email')]),
    dict(pyStepsActivityName='Call SendSimpleEmail', pyStepsCallParams=dict(CorrName='Welcome', To='Param.To', Subject='Param.Subject', EmailAccount='"claims"'))]))
rule('Data-EmailAccount', 'CLAIMS', dict(pyHost='smtp.example.org', pyPort='587', pyFromAddress='claims@example.org', pyPassword='{pr}SECRET'), ruleset='')

# ----------------------------------------------------------------- reports
def rep(name, fields=None, groups=None, aggs=None, filters=None, logic=None, chart=None, summary=False, params=None):
    content = dict(pyFields=dict(pyListFields=fields or [], pyGroupBy=[dict(pyGroupByField=g) for g in groups or []], pyAggregate=aggs or []),
                   pyFilters=dict(pyFilterLogic=logic or '', pyFilter=filters or []), pyMaxRecords='1000', pyParameters=params or [])
    p = dict(pyClassName=CLS, pyStreamName=name, pyLabel=name, pyReportTitle=name, pyContent=content)
    if summary:
        p['pyReportMetaData'] = dict(pxIsSummary='true')
    if chart:
        p['pyUI'] = dict(pyChart=chart)
    rule('Rule-Obj-Report-Definition', '%s!%s' % (CLS.upper(), name.upper()), p)


rep('ClaimsByCountry', groups=[dict(pyFieldName='.Country', pyFieldLabel='Country', pySortOrder='1', pySortType='ASC'),
                               dict(pyFieldName='.pyStatusWork', pyFieldLabel='Status', pySortOrder='2')],
    aggs=[dict(pyAggregateFunction='SUM', pyAggregateField=dict(pyFieldName='.Amount', pyFieldLabel='Total amount')),
          dict(pyAggregateFunction='COUNT', pyAggregateField=dict(pyFieldName='.pyID', pyFieldLabel='Claims'))],
    filters=[dict(pyFilterName='.pxCreateDateTime', pyFilterOperation='=', pyFilterValue='This Month', pyDataType='DateTime', pyLogicLabel='A', pyFilterUICaption='Created this month'),
             dict(pyFilterName='.Amount', pyFilterOperation='>', pyFilterValue='Param.MinAmount', pyDataType='Decimal', pyLogicLabel='B'),
             dict(pyFilterName='.Country', pyFilterOperation='In', pyFilterValue='IN,US', pyDataType='Text', pyLogicLabel='C')],
    logic='A AND (B OR C)', params=[dict(pyParametersParamName='MinAmount', pyParametersDataType='Decimal')],
    chart=dict(pyGraphType='Column', pySubType='stacked', pyEnableChart='true', pyLegendEnable='true'), summary=True)
rep('ClaimsByStage', groups=[dict(pyFieldName='.pyStageName', pyFieldLabel='Stage')],
    aggs=[dict(pyAggregateFunction='COUNT', pyAggregateField=dict(pyFieldName='.pyID', pyFieldLabel='Claims'))],
    chart=dict(pyGraphType='Pie', pyEnableChart='true', pyPie=dict(pyInnerRadius='0.5')), summary=True)
rep('ClaimsPerMonth', groups=[dict(pyFieldName='@@pxMonth(.pxCreateDateTime)', pyFieldLabel='Month', pySortOrder='1')],
    aggs=[dict(pyAggregateFunction='AVG', pyAggregateField=dict(pyFieldName='.Amount', pyFieldLabel='Average amount'))],
    filters=[dict(pyFilterName='.pyStatusWork', pyFilterOperation='NotStartsWith', pyFilterValue='Resolved', pyLogicLabel='A')],
    chart=dict(pyGraphType='Line', pyEnableChart='false'), summary=True)
rep('ClaimsList', fields=[dict(pyFieldName='.pyID', pyFieldLabel='ID', pySortOrder='1', pySortType='DESC'), dict(pyFieldName='.Name', pyFieldLabel='Name'),
                          dict(pyFieldName='.Customer.City', pyFieldLabel='City'), dict(pyFieldName='.pxUpdateOperator', pyFieldLabel='Updated by')],
    filters=[dict(pyFilterName='.Name', pyFilterOperation='Contains', pyFilterValue='"a"', pyCaseInsensitive='true', pyLogicLabel='F1'),
             dict(pyFilterName='.pyStatusWork', pyFilterOperation='IsMagic', pyFilterValue='x', pyLogicLabel='F2')], logic='F1 AND F2')
rule('Rule-Declare-Pages', 'D_CLAIMS', dict(pyRuleName='D_Claims', pyStructure='list', pyScope='thread',
     pyDataSourceList=[dict(pyDescription='Report Definition • %s • ClaimsList' % CLS)]))
rule('Rule-UI-Insight', 'AAAA-1111', dict(pyGUID='aaaa-1111', pyLabel='Claims by status', pyInsightType='BAR_CHART', pyClassName=CLS,
     pyContent=json.dumps(dict(classID=CLS, visualization=dict(type='bar'), query=dict(
         columns=[dict(name='pyStatusWork', label='Status'), dict(name='pyID', aggregation='count', label='Count')],
         groups=[dict(name='pyStatusWork', label='Status')], filters=[], sort=[])))))
view('ClaimsDashboard', dict(name='ClaimsDashboard', type='View', config=dict(type='landingpage'), children=[
    dict(type='Todo', config={}), dict(type='Insight', config=dict(id='aaaa-1111'))]), cls='Fix-App-UIPages')

# ----------------------------------------------------------------- portal + people
rule('Rule-Portal', 'CLAIMSPORTAL', dict(pyRuleName='ClaimsPortal', pyLabel='Claims Portal', pyThemeName='Cosmos',
     pyPrimaryNavPages=[dict(pyLabel='Home', pyRuleName='pyHome'), dict(pyLabel='My Work', pyRuleName='pyWorklist'),
                        dict(pyLabel='Claims dashboard', pyRuleName='ClaimsDashboard', pyClassName='Fix-App-UIPages'),
                        dict(pyLabel='Calendar', pyRuleName='pyCalendar', pyDisplayWhen='IsAdult')],
     pyCaseTypesAvailableToCreate=[dict(pyLabel='Claim', pyClassName=CLS)]))
rule('Rule-Portal', 'DEVELOPER', dict(pyRuleName='Developer', pyLabel='Dev Studio'), ruleset='Pega-Platform')
rule('Data-Admin-Operator-AccessGroup', 'FIXAPP:AGENTS', dict(pyAccessGroup='FixApp:Agents', pyLabel='Agents',
     pyUserPortals=[dict(pyAppViewName='ClaimsPortal'), dict(pyAppViewName='Developer')], pyPortal='Developer',
     pyUserRoles=['FixApp:User4'], pyUserWorkPools=['Fix-App-Work']), ruleset='')
rule('Rule-Access-Role-Name', 'FIXAPP:USER4', dict(pyAccessRole='FixApp:User4', pyDependentRoles=[dict(pyAccessRole='PegaRULES:User4')]))
rule('Rule-Access-Role-Obj', 'FIXAPP:USER4!%s' % CLS.upper(), dict(pyReadInstances='5', pyWriteInstances='5'))
rule('Rule-Persona', 'AGENT', dict(pyRuleName='Agent', pyAccessGroup='FixApp:Agents', pyDefaultChannel='ClaimsPortal'))
rule('Data-Admin-Operator-ID', 'AGENT1', dict(pyUserIdentifier='agent1', pyUserName='Agent One', pyAccessGroup='FixApp:Agents', pyWorkGroup='IntakeWG',
     pzPassword='{br}$2a$12$neverCopyThisHash'), ruleset='')
rule('Data-Admin-WorkGroup', 'INTAKEWG', dict(pyWorkGroupName='IntakeWG', pyLabel='Intake team', pyDefaultWorkBasket='Intake@fix', pyManager='lead1'), ruleset='')
rule('Data-Admin-WorkBasket', 'INTAKE@FIX', dict(pyWorkBasket='Intake@fix', pyLabel='Intake queue', pyWorkGroup='IntakeWG'), ruleset='')
rule('Data-Admin-WorkBasket', 'OTHERAPP@X', dict(pyWorkBasket='OtherApp@x', pyLabel='Other app queue', pyWorkGroup='Default@Shared'), ruleset='')
rule('Rule-Obj-CaseType', '%s!PYDEFAULT' % CLS.upper(), dict(pyClassName=CLS, pyLabel='Claim', pyStages=[dict(pyStageName='Intake'), dict(pyStageName='Review')]))
print('fixture rules written:', n[0], '->', OUT)
