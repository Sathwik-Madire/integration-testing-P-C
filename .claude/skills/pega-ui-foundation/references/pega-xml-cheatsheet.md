# Pega XML cheat-sheet (output of pega_zip_parser.py)

## Layout
```
<xml_out>/other/<pxObjClass>/instances_<bin>_<recno>_<instanceKey>.xml
<xml_out>/decision_tables/ ... manifest.csv  extraction_audit.json  schema_xml/
```
Root: `<pegaRule class=".." instanceKey=".. #<timestamp> GMT" ruleSet=".." ruleSetVersion="01-01-01">`.
Property element = property name. `null="true"` unset · `<page index="n">` page list · `<item>` value list ·
`encoding="base64"` opaque value · `<orphanStrings>` unreferenced strings.

## Which records count (pegaxml.Repo does this)
- **Scope**: rulesets of `Rule-Application/pyRuleSetList` + data instances (no ruleset). `--scope all` disables it.
- **Version**: one rule per (class, pxInsName): highest ruleset version, then latest `pxUpdateDateTime`.
- **Withdrawn** (`pyRuleAvailable` = No/Withdrawn) and `History-Rule` are ignored.

## Expression syntaxes you will meet
| Where | Example |
|---|---|
| Constellation view config | `@E .Country == 'US' && .Age >= 21`, `@W WhenName`, `@P .Prop`, `@L text`, `@FL .Prop`, `@ASSOCIATED .Prop` |
| When rule (`pyConditionValue1String`) | `.ValidationOutcome EQUALS "Valid"`, logic `1 AND 2` |
| When rule function form | `@(Pega-RULES:ExpressionEvaluators).compareTwoStrings(.A, "NOT EQUALS", "x")` |
| Activity parameter | `"Refund Approved - Case " + .pyID` |
| Report field / function | `.pyStatusWork`, `@@pxDay(.pxCreateDateTime)` |
Translate any of them: `python scripts/pegaxml.py x --expr "<expression>"`.

## Classes per feature
| Feature | Classes read |
|---|---|
| Questionnaires | Rule-UI-View, Rule-HTML-Section, Rule-PegaQ-Question / -QuestionCollection / -QuestionGroup, Rule-Obj-Property, Rule-Obj-FieldValue, Rule-Obj-When, Rule-Obj-FlowAction, Rule-Obj-Flow |
| Correspondence | Rule-Obj-Corr, Rule-Corr-Fragment, Rule-Obj-Activity, Rule-Obj-Flow, Rule-Obj-FlowAction, Rule-Async-JobScheduler, Rule-Async-QueueProcessor, Rule-Declare-Trigger, Rule-Notification, Data-EmailAccount (no secrets) |
| Reports | Rule-Obj-Report-Definition, Rule-UI-Insight, Rule-Declare-Pages, Rule-UI-View (landing pages), Rule-Obj-Property, Rule-Obj-FieldValue |
| Portals | Rule-Portal, Rule-Persona, Data-Admin-Operator-AccessGroup, Rule-Access-Role-Name, Rule-Access-Role-Obj, Data-Admin-Operator-ID, Data-Admin-WorkGroup, Data-Admin-WorkBasket, Rule-UI-Routing, Rule-Obj-CaseType |
