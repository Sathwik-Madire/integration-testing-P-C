---
name: c7-bpmn-conversion
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and Node.js. The lint step needs npx or c8ctl; the official converter needs the Java version it reports and a converter fetched beforehand.
description: |
  Converts Camunda 7 BPMN to Camunda 8 with convert_models.py and fix_models.py, fixing findings in projects/SLUG/resources until the quality gate passes. Use when converting C7 processes or fixing gate errors. Not for DMN (use c7-dmn-conversion), JUEL (juel-to-feel) or new processes (camunda-bpmn).
argument-hint: "<slug dir> [--target <version>] [--converter auto|official|builtin]"
---

# C7 BPMN conversion

Goal: a first-draft Camunda 8 process with the same ids, structure and diagram, changing only what C8 requires, plus a recorded decision for everything the tools could not settle. A passing gate means "structurally deployable", not "behaves like C7".

`<P>` = slug directory (contains `c7-source/`, `migration/`, `resources/`; created by `c7_inventory.py`). `<INV>` = `<P>/migration/<slug>-c7-inventory.json`, `<BND>` = `<P>/migration/<slug>-migration-bindings.json`. The standard `.claude/standards/migration.md` wins over this skill.

Inputs: `<INV>`, approved assessment answers. Outputs: `<P>/resources/*.bpmn`, `<BND>` (`elementMappings[]`, `findingResolutions[]`, `jobTypeBindings[]`, `openItems[]`), `<P>/migration/converter/findings.json`.

## Hard rules
1. Edit only `<P>/resources/*.bpmn` and `<BND>`. DMN and `.form` files belong to other skills.
2. Keep every id (process, element, flow, message, error, variable) and all BPMN DI; never rename or re-layout. The shape and edge count may only grow.
3. No regex on XML; hand edits follow `references/editing-bpmn.md`.
4. Every finding you touch gets a `findingResolutions[]` entry; no silent fixes.
5. Never guess: a missing correlation key, listener intent or script side effect becomes an `openItems[]` entry and a question to the user.
6. A construct above the target version is a finding, not an edit (`references/element-mapping.md` lists the minimum version per construct).

## Steps
1. Precondition: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <INV> check-staleness` must exit 0. Exit 1 = the C7 input changed: stop and tell the user (the assessment must be redone). Read the answered assessment decisions now.
2. Convert: `python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project <P>`.
   - The target comes from the bindings `meta.target`; pass `--target <version>` only to override it. The converter defaults to `--converter auto` (official CLI when a suitable Java and the fetched converter exist, else builtin; the tool prints which). Pass `--converter` only when the user asks.
   - `--check` = analysis only, writes nothing. `--require-official` refuses the builtin converter; without it a fallback is recorded (finding `converter-builtin`, open item `OI-converter`) and the outcome report shows it. `--migrator-listener` (only when the intake says data will be migrated) also writes `resources-data-migration/` with the `migrator` start-event listener; `resources/` stays clean.
   - Done when: `Converted N model(s) ...` and a findings count, exit 0. Exit 1 = the tool refuses or fails (for example a `resources/` file edited since the last conversion, a missing official converter): read the printed reason.
   - Re-conversion over edited files needs `--force`; add it only as an explicit step after the user confirmed that those edits may be discarded.
   - If one file cannot convert: fix the cause in a copy of the input (never the snapshot) or convert that file by hand with `references/element-mapping.md` and note `manual conversion: <reason>` on its mappings.
3. Gate loop. Run `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` (exit 0 = `PASSED`, exit 1 = `FAILED` with `ERROR <CODE> <file> <element> <message>` lines).
   - For each error with a row in the mechanical-fix table, run that command, then re-run the gate.
   - Repeat until no fixable error remains. An error without a row: resolve it with the playbook (step 5).
4. Work list: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <INV> --bindings <BND> unresolved`. Keep the BPMN-owned categories (`references/finding-playbook.md`, Ownership); code and test categories stay open for later stages, `dmn-*` goes to c7-dmn-conversion, `form-*` to c7-forms-migration.
5. Resolve findings one at a time in this order, using `references/finding-playbook.md` and the snippets in `references/element-mapping.md`: (1) namespaces and attributes, (2) expressions (juel-to-feel), (3) job types, (4) activities, (5) listeners, (6) events, (7) conditional flows, (8) blockers (`unsupported-element`, `cmmn`: apply only a redesign the user already chose, otherwise leave the element and stop for the user).
6. Record each result in `<BND>` with a JSON parser, keeping unknown keys and updating `meta.lastModified`:
   - `elementMappings[]`: `c8Type`, `status` (`converted|converted-review|manual|removed|blocked`), `jobType`, `findings[]`, a one-line `notes`.
   - `findingResolutions[]`: `{"findingId","verdict":"fixed|no-action|accepted-risk|blocked|open","resolution","resolvedBy":"claude","at":"<ISO-8601>"}`. `accepted-risk` only after the user accepted it (`resolvedBy: "user"`).
   - `jobTypeBindings[]`: one per job type, `status: "planned"`.
   - The fix commands do not mark findings resolved; you do.
7. Lint: `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P> --lint`, then `references/bpmn-lint.md`. `LINT_SKIPPED` (no npx) = add an `openItems[]` entry "lint not run"; never claim lint-clean. Fix lint errors per that file and repeat.
8. Side-by-side for the user: `node .claude/skills/migrate-pipeline/scripts/viewer/compare.js <P>/c7-source/<path>/<file>.bpmn <P>/resources/<process>.bpmn` (writes `<process>-compare.html`; `--no-open` only writes it).
9. Hand-off: `node .claude/skills/orkest-core/scripts/generation-state/engine.js new-version --project projects/<slug> --stage models --bundle <P>/resources`. Summarize files converted, findings by verdict, open items, accepted risks. Approval is the user's.

## Mechanical fixes
Run as `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project <P> <command>`. Each exits 0 on success and 1 with `ERROR: ...` when its arguments are missing or its target (message, error code) is not found.

| Gate error / finding | Command | Output shape | Who decides |
|---|---|---|---|
| `CONDITIONAL_FLOW` (condition leaves an activity) | `insert-gateways` | `<file>: inserted gateway <task> -> <gateway>` | none; tidy the layout afterwards |
| `MESSAGE_SUBSCRIPTION` | `set-correlation --message <name> --key "=<feel>"` | `correlationKey of '<name>' set to <key>`; also appends an `openItems[]` entry | USER confirms the key (find the C7 `correlateMessage` call first) |
| `error-code-variable` | `map-error-variables --error <CODE> --vars a,b,c` | `mapped a,b,c on N catch event(s) for error '<CODE>'` | user confirms the variable list |

## Decision table
| Construct in `<P>/resources` | Action | Decision |
|---|---|---|
| `zeebe:taskDefinition` with `c7Class`/`c7Expression` header | keep; the worker is built later by c7-delegate-to-worker | none |
| `juel-method-call`, `juel-execution-access` | juel-to-feel skill, untranslatable-expression table | user if no rewrite |
| `script-to-worker` | keep the service task and `c7Script` header | user if the script has side effects |
| `execution-listener-unsupported` | move the logic to the enclosing scope or the first task | user |
| `business-key` on a call activity | pass as a variable | user |
| `connector` | review against the REST connector (camunda-connectors) | user |
| `unsupported-element`, `cmmn` | stop | user (BLOCKER) |

## References
- `references/element-mapping.md`: read for any C7 construct (C8 form, minimum version, snippet).
- `references/finding-playbook.md`: read per finding category (meaning, steps, what to record).
- `references/zeebe-extensions.md`: read to check what a `zeebe:*` element means.
- `references/bpmn-lint.md`: read at step 7 (how lint runs, rule handling).
- `references/editing-bpmn.md`: read before any hand edit of a `.bpmn`.
- `references/worked-examples.md`: read for recorded tool output and what stops on a real sample.

## Done when
- `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` prints `PASSED (0 error(s), 0 warning(s))`.
- Lint ran (`--lint`, no `BPMNLINT` error) or an `openItems[]` entry records why not.
- Every BPMN-owned finding has a `findingResolutions[]` verdict; each remaining `open` one names a question in `openItems[]`.
- Every flow element has a non-`pending` `elementMappings[]` entry; every job type has a `jobTypeBindings[]` entry.
- `check-staleness` still exits 0 and `c7-source/` is untouched.
