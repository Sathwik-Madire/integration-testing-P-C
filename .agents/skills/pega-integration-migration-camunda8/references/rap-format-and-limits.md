# RAP format and its limits

## Contents
1. Structure of a RAP export
2. What is readable
3. What is not, and how to get it
4. Verified on a real export

## 1. Structure
A Pega product-rule export is a ZIP: `META-INF/MANIFEST.MF` (artifact name/version, engine version, instance count, export date),
`Application.xml`, `*_rules.jar` and `*_schema.jar`. Pega's own forum states rules.jar is binary with no built-in textual export (by design;
https://forums.pega.com/t/export-format-of-pega-applications/7620).

Inside `*_rules.jar`:
- `META-INF/contents.txt`: `Instance Key*RuleSet:Version*Rule Availability*Last Updated*Owning File`, one line per instance.
- `META-INF/applications/<App>_<ver>.json`: the Rule-Application record as JSON (ruleset list, built-on, class names, work types).
- `instances_NNNNN.bin`: serialized instances (Java-serialization framing plus encoded property data).
- `schema.jar`: XML descriptions of database tables.

## 2. Readable from the index
Instance key = `CLASS NAME` plus ` #<timestamp>` for rules, ruleset and version, last-updated time, which bin holds it, the application record.
Counts by class give the integration footprint immediately (e.g. 1 job scheduler, 1 queue processor, 5 access roles, 1 REST service).

## 3. Rule bodies: decoded
Rule bodies are binary but fully decodable: records of `PR7d` sections with a de-duplicated UTF-16 string pool, explicit page and list trees.
`.claude/skills/orkest-core/scripts/pega_zip_parser.py` decodes every record and can write each rule as XML; `.claude/skills/orkest-core/scripts/pega_zip_parser.py` builds on it for the
integration classes. The verified layout and open unknowns are in `references/rap-binary-format.md`. Earlier scans for zlib/gzip streams
and plain ASCII names found nothing because the strings are UTF-16BE.
Not decodable from the archive: classes absent from it (for example `Rule-Access-Role-Obj` grants and authentication profiles were not exported in the
reference archive), and values the parser flags (weekly/monthly schedule detail, auth profile type). For those use Dev Studio **Actions > View XML**,
the rule form tabs, or a short table from the Pega admin (`assets/rule-details.template.json`).

## 4. Verified on a real export
`DemoApp` 01.01.01 (engine 8.24): 4,177 declared instances, 3,598 history rows, 579 others; all 4,177 decode and match contents.txt, 43 of them are integration records. Integration-relevant classes present:
`RULE-ASYNC-JOBSCHEDULER`, `RULE-ASYNC-QUEUEPROCESSOR`, `RULE-ACCESS-ROLE-NAME` (5), `DATA-ADMIN-OPERATOR-ACCESSGROUP` (2), `RULE-CONNECT-REST`,
`RULE-CONNECT-GENERATIVEAI`, `RULE-SERVICE-REST`, `RULE-SERVICE-EMAIL`, `DATA-ADMIN-CONNECT-EMAILLISTENER`, `DATA-ADMIN-SERVICEPACKAGE` (3),
`DATA-EMAILACCOUNT` (2), OAuth2 registration classes. Absent: Connect/Service SOAP, HTTP, MQ, JMS.
