---
name: pega-activity-to-code-c7-24
description: Use when a Pega activity (Rule-Obj-Activity - the steps a queue processor or a Service-REST / SOAP / Email rule runs) has to be converted into runnable code for Camunda 7.24, when the user asks what "activity logic" becomes in Camunda 7, or when a generated external task worker or handler is only a stub. Reads the activity steps from the parser output of any RAP archive, converts every step that has a safe equivalent, and makes the rest fail loudly instead of being skipped.
compatibility: Python 3.9+ (standard library only, SQLite stand-in store). Java 17 and Maven only to build the generated Spring Boot workers. Runs against Camunda 7.24 (for example Camunda Run).
metadata:
  version: "0.1.0"
  target: "Camunda 7.24.x; Python for queue-processor handlers, Java (Spring Boot 3.5) external task workers for queue processors and the REST / SOAP / email services."
license: Proprietary
---

# Pega activity to code (Camunda 7.24)

A Pega activity is an ordered list of steps run on the clipboard. For a queue processor the queued item is the primary page; for a service
the request values are put on it. A step that raises ends the attempt: on Camunda 7 the external task worker reports the failure with
retries-1 and a retry timeout (the engine never decrements retries), and with none left the task becomes an incident. This skill turns the steps into
Python or Java that those workers run.

## What is deterministic and what is not

| Step | Result |
|---|---|
| Property-Set (expressions: literals, property paths, `+ - * /`, comparisons, `&& \|\| !`, `@String.equals/length/trim/...`, `PageExists`) | converted |
| Page-New, Page-Remove, Page-Copy, Commit, Activity-Clear-Status, empty step | converted |
| Obj-Open-By-Handle, Obj-Browse, Obj-Save | converted against `pega_runtime.Store` / `PegaStore` (a stand-in store; swap in your repository) |
| Call another activity of the archive | converted (own parameter page, step page becomes primary) |
| Preconditions (when expression, continue / skip / exit) and the fail-fast transition | converted |
| Call of an out-of-the-box or external activity (`SendSimpleEmail` ...), `Connect-*`, named when rules, `Queue-For-Processing` | **hook**: register a callable; unbound raises `NotConverted` |
| Java steps, for-each repeats, step blocks, jumps, other transitions, other expressions/functions, Obj-Open, Property-Remove, Property-Set-Stream | **NotConverted**: the generated code raises at that step with the reason; port it by hand |

Nothing is skipped silently. `activity-conversion.json` lists every step as converted, hook or not_converted, with the reason.

## Workflow

1. **Parse.** `python -I ../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <archive.zip> --out-dir parsed` - the extract has `activity_logic`.
2. **Generate.** Queue processor: `python -I ../pega-queue-processor-to-camunda-c7-24/scripts/queueproc_c7_24_map.py parsed/integration-extract.json --out-dir q`
   writes `activities.py`, `handlers.py`, `pega_runtime.py`, `activity-conversion.json`, and, with the Kafka entry, a Spring Boot app whose `ActivityWorkers` runs the converted Java activity.
   Other activities: `python -I scripts/activity_py.py parsed/integration-extract.json --out-dir out [--activity NAME]`, or Java:
   `python -I scripts/activity_java.py parsed/integration-extract.json --out-dir src/main/java/SLUG/pega/activity --java-package SLUG.pega` (SLUG is the project slug without hyphens).
   Services (REST, SOAP, e-mail): the generators of `pega-service-rest-to-springboot-c7-24`, `pega-service-soap-to-springboot-c7-24` and
   `pega-service-email-to-springboot-c7-24` run the converted activity in their external task workers.
3. **Read `activity-conversion.json`.** Tell the user the counts and every hook and not_converted step with its reason. Ask for the logic of the not_converted steps and for the connector, e-mail account and when-rule behaviour; do not invent them.
4. **Bind hooks.** Python: `def register(h): h.whens["Valid"] = lambda clip: ...; h.externals["SendSimpleEmail"] = fn; h.connectors["Connect-REST"] = fn` in `user_hooks.py`.
   Java: a Spring `@Component` implementing `PegaHooksCustomizer` that calls `hooks.external(...)`, `hooks.connector(...)`, `hooks.when(...)`; define a `PegaStore` bean for your repository.
5. **Run.** Python worker: `python -I ../pega-queue-processor-to-camunda-c7-24/scripts/queueproc_c7_24_worker.py run --config q/worker-config.json --handlers q/handlers.py`; Java: the generated app.
6. **Verify** against Pega with the same item: compare the saved data and side effects, not only that the run did not fail.

## Choices and unverified points (say them to the user)

- Precondition and transition action codes: `2` continue, `3` skip the step, `1` exit the activity were read from the archives available. [inferred]
- A failing step ends the activity with an error; the external task attempt fails and is retried by the worker's schedule. [inferred]
- `Obj-*` use a stand-in document store, **not the Pega schema**; keys are `pzInsKey`.
- A named when rule is not in the parser output, so it is a hook.
- `Queue-For-Processing` picks the queue from the parameter that names a queue processor of the archive; item id = `pzInsKey`, else `pyID`; a delayed queue takes its date and time from `processAt`. Pega's own parameter names are not in any sample archive. [choice]
- A task lock can expire while a worker still runs, so an activity can run twice: make its side effects idempotent.

## Files

- `scripts/activity_steps.py`, `scripts/activity_gen.py` (decisions, shared), `scripts/activity_py.py` + `scripts/pega_runtime.py` (Python), `scripts/activity_java.py` + `scripts/java_runtime/` (Java).
- `references/activity-conversion-model.md` - step fields read from the rule, method by method behaviour.
- Tests (repository scripts/c7_24 folder): test_activity_c7_24.py (Python and Java against the same scenarios); the queue and service live tests run the converted activities on Camunda Run 7.24.
