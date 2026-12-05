---
name: pega-activity-to-code
description: Use when a Pega activity (Rule-Obj-Activity - the steps a queue processor or a Service-REST / SOAP / Email rule runs) has to be converted into runnable code, when the user asks what "activity logic" becomes in Camunda, or when a generated handler or worker is only a stub. Reads the activity steps from the parser output of any RAP archive, converts every step that has a safe equivalent, and makes the rest fail loudly instead of being skipped.
compatibility: Python 3.9+ (standard library only, SQLite stand-in store). Queue-processor handlers run in ../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_worker.py against Camunda 8.9 (for example c8run).
metadata:
  version: "0.1.0"
  target: "Camunda 8.9.x; Python for queue-processor handlers, Java (Spring Boot 4) for the REST / SOAP / email service workers."
license: Proprietary
---

# Pega activity to code

A Pega activity is an ordered list of steps run on the clipboard. For a queue processor the queued item is the primary page; a step that
raises ends the attempt, and the processor's retry settings take over. This skill turns those steps into Python that the queue worker runs.

## What is deterministic and what is not

| Step | Result |
|---|---|
| Property-Set (expressions: literals, property paths, `+ - * /`, comparisons, `&& \|\| !`, `@String.equals/length/trim/...`, `PageExists`) | converted |
| Page-New, Page-Remove, Page-Copy, Commit, Activity-Clear-Status, empty step | converted |
| Obj-Open-By-Handle, Obj-Browse, Obj-Save | converted against `pega_runtime.Store` (SQLite JSON stand-in; swap in your repository) |
| Call another activity of the archive | converted (own parameter page, step page becomes primary) |
| Preconditions (when expression, continue / skip / exit) and the fail-fast transition | converted |
| Call of an out-of-the-box or external activity (`SendSimpleEmail` ...), `Connect-*`, named when rules, `Queue-For-Processing` | **hook**: register a callable in `user_hooks.py`; unbound raises `NotConverted` |
| Java steps, for-each repeats, step blocks, jumps, other transitions, other expressions/functions, Obj-Open, Property-Remove, Property-Set-Stream | **NotConverted**: the generated code raises at that step with the reason and the Java source; port it by hand |

Nothing is skipped silently. `activity-conversion.json` lists every step as converted, hook or not_converted, with the reason.

## Workflow

1. **Parse.** `python -I ../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <archive.zip> --out-dir parsed` - the extract now has `activity_logic` (normalised steps of every activity).
2. **Generate.** For a queue processor: `python -I ../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_map.py parsed/integration-extract.json --out-dir q`
   writes `activities.py`, `handlers.py`, `pega_runtime.py`, `activity-conversion.json` besides the BPMN and worker config. For other activities:
   `python -I scripts/activity_py.py parsed/integration-extract.json --out-dir out [--activity NAME]` (the activity and everything it calls).
   For the Spring Boot services (REST, SOAP, email): add `--activities parsed/integration-extract.json` to `gen_springboot.py`, `gen_springboot_soap.py` or
   `gen_springboot_email.py`; the `@JobWorker` then runs the converted activity (Java, same decisions as Python: `scripts/activity_java.py`, runtime in
   `<pkg>.activity`). Request values are put on the clipboard at their Map To keys, the response is read from the Map From keys, constant activity
   parameters go to `Param.*`, and the boolean of each When fault / response rule comes from a registered when hook. Without `--activities` the workers stay stubs.
3. **Read `activity-conversion.json`.** Tell the user the counts and every hook and not_converted step with its reason. Ask for the logic of the
   not_converted steps (Java, for-each, correspondence) and for the connector, e-mail account and when-rule behaviour; do not invent them.
4. **Bind hooks.** Python: in `q/user_hooks.py`: `def register(h): h.whens["Valid"] = lambda clip: ...; h.externals["SendSimpleEmail"] = fn; h.connectors["Connect-REST"] = fn`.
5. **Run.** `python -I ../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_worker.py run --config q/worker-config.json --handlers q/handlers.py`.
   Java: a Spring `@Component` that implements `PegaHooksCustomizer` and calls `hooks.external("SendSimpleEmail", (params, clip) -> ...)`,
   `hooks.connector(...)`, `hooks.when("Valid", clip -> ...)`; define a `PegaStore` bean to use your repository (default: in-memory).
   Python: set `PEGA_STORE_DB` to a SQLite file, or replace `Store` with your repository (open_by_handle, save, browse, delete, commit).
6. **Verify** against Pega with the same item: compare the saved data and the side effects, not only that the run did not fail.

## Choices and unverified points (say them to the user)

- Precondition and transition action codes: `2` continue, `3` skip the step, `1` exit the activity were read from the archives available
  (a when on `Valid` with codes true=2/false=3 runs the step only when true; a code pair outside these five combinations is NotConverted). [inferred]
- A step that fails ends the activity with an error (Pega: fail status without a transition ends it) - the item attempt fails and is retried. [inferred]
- `Obj-*` use a SQLite document store, **not the Pega schema** (see `../pega-connector-to-camunda8/scripts/sql_schema_gen.py` for the real tables); keys are `pzInsKey`.
- A named when rule (`Valid`) is not in the parser output, so it is a hook. A rule whose steps repeat one condition (for example three steps all
  guarded by `Valid`) is converted exactly as written.
- `Queue-For-Processing` picks the queue from the parameter that names a queue processor of the archive; item id = `pzInsKey`, else `pyID`;
  the date and time of a delayed queue comes from the page's `processAt`. Pega's own parameter names are not in any archive. [choice]

## Files

- `scripts/activity_steps.py` (reads steps), `scripts/activity_gen.py` (decisions and expressions, shared), `scripts/activity_py.py` + `scripts/pega_runtime.py` (Python),
  `scripts/activity_java.py` + `scripts/java_runtime/` (Java), `../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_map.py` (queue wiring).
- `references/activity-conversion-model.md` - step fields read from the rule, method by method behaviour.
- Tests (repository scripts/c8_9 folder): test_activity_py.py, test_activity_java.py (compiles the Java and compares it with Python on 15 scenarios); live on c8run 8.9:
  scripts/c8_9/c8run_activity_queue_test.py --c8run-dir <c8run>, scripts/c8_9/c8run_springboot_activity_test.py.
