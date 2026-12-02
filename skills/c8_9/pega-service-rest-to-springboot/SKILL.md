---
name: pega-service-rest-to-springboot
description: Use when a Pega Service-REST rule (an inbound REST service with a service package, resource path, methods, request and response mapping and a service activity) has to be migrated to a Spring Boot backend that runs its logic on Camunda 8.9, or when asked to generate, extend or debug that Spring Boot code. Reads the parser output of any RAP archive, so every Service-REST rule found in it is covered.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 8.9 (for example c8run).
metadata:
  version: "0.1.0"
  target: "Camunda 8.9.x, Spring Boot 4.0.x, camunda-spring-boot-starter 8.9.x"
---

# Pega Service-REST to Spring Boot on Camunda 8.9

A Pega Service-REST rule is an HTTP endpoint (`/prweb/api/<package>/<version>/<resource path>`) whose methods each run a service
activity and map request and response data. The migration is a Spring Boot app with **the same URLs** whose controller starts a
Camunda process per method, waits for its result and answers like the rule's response condition. The activity becomes a job worker.

## What is deterministic and what you write

| Deterministic (scripts, do not improvise) | Dynamic (you write, with the user) |
|---|---|
| URL, version, which methods exist (only those with a service activity) | What each Pega activity does: the `@JobWorker` bodies |
| Path / query / header / body parameters, their types and Camunda variable names | Validation or business rules the activity hid |
| Response status, content type, headers, JSON names | Response conditions other than `default` |
| Authentication from the service package | Sync vs asynchronous design when the caller did not wait |
| Process ids, job types, project, tests, security config | Error responses (not in a rule export) |

## Workflow

1. **Spec.** Get `integration-extract.json` from `parser_integration.py` (shared tool in `tools/`; locate it with
   `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py`). Then
   `python scripts/service_rest_spec.py parsed/integration-extract.json --out service-rest-spec.json`.
   Read `unresolved` and `notes` of every service before going on: they list what the archive does not contain.
2. **Decide with the user** (ask, do not assume): Java package / group id, authentication (`--auth`, see Gotchas), whether callers
   need the synchronous answer, the Camunda address, who supplies the activity logic.
3. **Generate.** `python scripts/gen_springboot.py service-rest-spec.json --out-dir <project> --java-package <pkg>`.
   Exit 4 means a package's authentication cannot be derived: ask, then pass `--auth`.
4. **Write the activities.** Open `worker/<Resource>Workers.java`: each stub names the input variables and the variables the
   response reads. Ask the user for the activity's steps (a RAP does not contain them) and implement them; return a `Map` with the
   result variables. If the steps are not available, do not invent them: leave the stub, say in your answer that the endpoint answers
   504 until it is implemented, and name the activity and the variables it must return.
5. **Verify.** `mvn verify` (compiles on Spring Boot 4 and the Camunda starter, runs the generated MockMvc tests), start Camunda,
   `mvn spring-boot:run`, call every endpoint with the consumer's real requests (include missing credentials, a missing parameter,
   an unknown path variable) and compare status, headers and body with the same call to Pega.

## Rules for the code you write

- Keep the generated controller, process ids, job types and URLs unless the user asks. Changing a URL breaks consumers that hard-code it.
- Put logic in the worker or in services it calls, never in the controller.
- A new variable the response needs must be added to the response condition in the spec and regenerated, not hand-patched.
- Secrets only from environment variables or the user's secret store; never write them into `application.yml`.
- Report every assumption you make for an `unresolved` item to the user in your answer.

**Activity logic.** Add `--activities parsed/integration-extract.json` to `scripts/gen_springboot.py` and the Pega activity steps (converted, hook, not converted) become the job worker instead of a stub; see the `pega-activity-to-code` skill for what is converted and how to register hooks. Report the counts from `activity-conversion.json` to the user.

## Gotchas (all verified on Camunda 8.9.29)

- **Spring Boot 4.0, not 3.x.** The 8.9.x starter depends on Boot 4.0 / Spring Framework 7; use parent `4.0.x` and
  `spring-boot-starter-webmvc`. Test annotations live in `org.springframework.boot.webmvc.test.autoconfigure`.
- **HttpClient pin.** Boot's BOM pins httpclient5 5.5.x, but the Camunda client needs 5.6.5 / httpcore5 5.4.4 (it calls a method that
  5.5 lacks; the app fails to start). The pom template overrides them; for another Camunda patch version read the versions from
  `camunda-client-java-<version>.pom` and pass `--httpclient5-version` / `--httpcore5-version`.
- **Dates.** The client's JSON mapper cannot serialise `java.time`; the generated controller sends ISO-8601 text.
- **Failure modes.** No worker answering and a job that fails to an incident both end as 504 after the request timeout
  (`pega.camunda.request-timeout`); an unknown process is 404, reported as 503. They cannot be told apart at the API.
- **Authentication.** `Requires authentication = false` generates an open endpoint (as Pega had it). Pega deprecates Basic for
  inbound services (Platform 26 release notes): `--auth oauth2` moves to an OAuth 2.0 resource server (`PEGA_JWT_ISSUER_URI`).
  An authentication type the generator does not know (for example Custom authentication) stops the run with exit 4; it never guesses.
  Ask which scheme the consumers can use and pass `--auth`. The checks of a Pega custom scheme (its authentication activity) are not
  carried over: implement them as a Spring Security filter, or move consumers to OAuth 2.0.
- **Required parameters and types.** A rule export does not say which parameters are required (`required: null`): every parameter is
  generated optional, so ask the user which ones callers must send and set `required` in the spec before generating. Types of
  response values are not cast: the JSON carries whatever type the worker returns (a count returned as a number stays a number), so
  the `String` in the spec for a response parameter is only a default.
- **Names.** Pega parameter names may contain spaces (`Work Status`): the HTTP name is kept, the Java name is camelCase.
  The "service class" part of the URL is an API version (`01`), not a Java class.
- **Single response parameter.** The value is written as-is (a String unquoted). Pega's exact behaviour for a plain value is not in
  the documentation reached: confirm with a real call.
- Response conditions of type other than `default` (named or error conditions) are reported, not generated: their logic is not in a rule export.

## Files

- `scripts/service_rest_spec.py` - parser output to `service-rest-spec.json` (`--help`). `scripts/gen_springboot.py` - spec to project (`--help`).
- `assets/templates/` - the fixed project parts (pom, application, invoker, exception handler, yml, BPMN).
- `references/pega-service-rest-model.md` - the rule's stored fields and what each means. `references/springboot-camunda89.md` - versions,
  verified client calls and measured engine behaviour, alternatives (webhook connector, asynchronous design).
