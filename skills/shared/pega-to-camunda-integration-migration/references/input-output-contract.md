# Input and output contract

## Contents
1. Inputs
2. inventory.json
3. rule-details file
4. migration-plan.json
5. Per-domain artifacts
6. Exit codes

## 1. Inputs
- RAP archive: zip containing `*_rules.jar` (has `META-INF/contents.txt`, `META-INF/applications/*.json`, `instances_*.bin`) and `*_schema.jar`. A `*_rules.jar` or an extracted folder is also accepted.
- Optional details file (section 3); `details.json` from the parser fills it automatically.
- Target: `c8` (default) or `c7`.

## 2. inventory.json (`pega-rap-inventory/1`)
```
source{file, artifact, artifact_version, archive_type, engine_version, declared_instance_count, export_date}
applications[]{name, label, ruleset, version, description, ruleset_list[], built_on[], class_of_app{}, work_types[]}
counts_by_class{}, counts_by_ruleset{}, skipped{"HISTORY-*": n}
instances[]{class, name, ruleset, version, availability, updated, owning_file, rule_timestamp, kind: rule|data}
```
`--summary` omits `instances`. Operator identities from the manifest are deliberately not copied.

## 2b. parser_integration.py outputs (`pega-integration-extract/2`)
```
integration-extract.json  categories{job_schedulers, queue_processors, slas, connectors, correspondence, email_accounts, notifications,
                          services, service_packages, listeners, access_groups, access_roles, work_groups, workbaskets, operators, oauth_clients}
                          each item {key, class, name, ruleset, summary{curated fields}, properties{full nested rule tree, redacted}}
details.json              {"CLASS NAME": summary}  -> plan_camunda_migration.py --details
specs/schedulers.json     [{name, activity, args{kind,time,days,every,time_zone,run_on}, unresolved[]}]
specs/connectors.json     [{type,name,url,auth,method,timeout_seconds,_source{}}]
specs/services.json       [{type,name,uri,package,auth,methods,_source{}}]
specs/access.json         {accessGroups[{name,roles[],workGroups[]}], roles[{name}]}
parse-report.json         files{records,decoded,failed}, failures[], contents_check{expected,decoded_keys,missing,extra}, warnings[], totals{}
```
Secret-like property values are `***REDACTED***`. Exit codes: 0 ok, 2 bad input, 3 no rules jar / instance files, 4 `--strict` with decode failures, 5 decoded keys disagree with contents.txt.

## 3. rule-details file
Object keyed by rule name or `"<CLASS> <name>"`. Values are free-form objects whose keys are the `details_needed` of the mapping entry:
```json
{ "RULE-ASYNC-JOBSCHEDULER DAILYEMAILREMINDER": {"recurrence": "daily 09:00", "timezone": "Europe/London", "nodes": "one"} }
```
See `assets/rule-details.template.json`. `details-needed.json` (generated) is the empty form to fill.

## 4. migration-plan.json (`pega-camunda-plan/1`)
`items[]{pega_class, pega_name, ruleset, category(job-scheduler|connector|service|access), pega_meaning, target, camunda_primary,
camunda_alternatives[], confidence(high|medium|low), use_skill, details_needed[], details_supplied|null, status(ready|needs-details)}`,
plus `out_of_scope{}` and `unmapped_classes{}`. `MIGRATION_PLAN.md` renders the same content by category.

## 5. Per-domain artifacts
- scheduler: JSON with `camunda8.cron_6_field`, `camunda7.cron_quartz`, `iso8601_cycle`, `bpmn_timer_start_event`, `warnings`.
- connector: JSON `{type, target, bpmn_fragment, notes[], todo[]}` or the raw fragment.
- service: JSON `{type, target, strategy, bpmn_fragment|null, api_example, notes[], open_questions[]}`.
- access: JSON `{groups[], roles[], authorizations[], assumptions[], warnings[]}`.

## 6. Exit codes
extract: 0 ok, 2 bad input, 3 no contents.txt. parser: see 2b. plan: 0 ok, 2 bad input, 4 mapping problem. generators: 0 ok, 2 invalid arguments or spec.
