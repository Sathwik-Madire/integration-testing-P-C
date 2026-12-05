---
name: new-api
license: Proprietary
compatibility: Requires Java and Maven at the versions of the project's row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json.
description: "Generates or repairs the Spring Boot REST API between a Camunda 8 process and a separate UI (controllers, DTOs, WebClient). Use when a UI needs endpoints to list or complete tasks or start processes, or the API returns 400/403/415/500 or CORS errors. Not for frontend code (use new-react-app)."
argument-hint: "[process name, list of user tasks, list of process variables with types]"
---

# New API: Camunda 8 REST boundary

$ARGUMENTS

Generate the Spring Boot REST boundary for a Camunda 8 process. Do not generate React files: `new-react-app` owns the frontend API client, pages and forms.

If the project has `.agents/generation-state.json`, this work counts toward the backend stage. Before that stage is `complete` no extra step is needed; afterwards treat it as a change and log it with `engine.js record-revision --stage backend-implementation` once the user has seen and approved it.

## Pre-flight

1. Read the approved BPMN/DMN identifier table and the backend plan. The process ID, process-start variables, user-task completion variables and Java types come from them; any mismatch with a generated DTO or controller blocks.
2. Read the existing backend and keep its package and error-handling patterns. Check `src/main/java/.../api/` and change only files the approved plan requires.
3. Before writing any WebClient call to the engine's REST API, confirm the request schema and filter field types with the `camunda-docs` skill, for the REST API generation in the project's row of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. If a template below contradicts the docs, the docs win.

## Steps

1. Run the pre-flight.
2. Add the dependencies (including `spring-boot-starter-validation`), the `application.yaml` entries, CORS config, the shared `CamundaWebClient`, `ApiErrorHandler`, `UpstreamException` and `SecurityHeadersFilter` from [references/templates-core.md](references/templates-core.md). Read it for every new API.
3. Add `UserTaskController`, `ProcessController`, the request models and `GlobalExceptionHandler` from [references/templates-controllers.md](references/templates-controllers.md), adapted to the approved process ID and variable types. Read it when writing or repairing a controller.
4. Compile and run the backend tests (`mvn -q test`); fix and run again until green.
5. Start Spring Boot and call `/api/tasks` and `/api/process/start` (`start` skill) before the frontend stage consumes them; compare the response against the pitfalls below.
6. Replace every `<project-name>` placeholder with the base package: the project slug without hyphens (never `com` or an organization segment).

## Pitfalls of the engine's REST API

| Symptom | Cause | Fix |
|---|---|---|
| `String cannot be cast to Number` on `processInstanceKey`; a filter on `userTaskKey` or `scopeKey` is rejected with 400 "cannot be parsed" | Keys are JSON **strings**, and key filters must be strings | Read with `Long.parseLong(String.valueOf(result.get("processInstanceKey")))`, never cast to `Number`; send key filters as strings |
| UI gets `"\"someValue\""` instead of `"someValue"` | Variables arrive double-JSON-encoded | Deserialize in Spring Boot before returning |
| Task form opens blank | (1) Variables are scoped to the process instance, not the task: `scopeKey = userTaskKey` finds nothing. (2) The engine holds only what workers returned; database fields are never mirrored | Two steps: get the task, take its `processInstanceKey`, search variables with that as `scopeKey`; then enrich with the database entity (`getTaskVariables` template) |
| `processDefinitionId` mismatch | Wrong process id | Must equal `<bpmn:process id="...">` |
| Complete returns 500 with no detail | `bodyToMono(Void.class)` swallows the engine's error | `onStatus` extracts and maps the error body (`ApiErrorHandler`) |
| Complete returns 200 or 204 but no variable is set | Double wrapping: `{"variables":{"variables":{...}}}` | Bind the body to the typed `CompleteTaskRequest` and forward `Map.of("variables", requestBody.variables())` |
| Complete returns 403 | Newer clusters require assignment before completion (confirm with `camunda-docs`) | Claim first (`POST .../assignment`), ignore claim errors with `.onErrorResume(e -> Mono.empty())`, then complete |
| Engine rejects the POST with 415 | Missing `contentType(APPLICATION_JSON)` | Set it on every request |
| Task list empty although tasks exist | The engine returns `{"items":[...],"page":{...}}`; code reads another key | Read `items` only |
| Browser preflight (OPTIONS) blocked | CORS origin or `allowedMethods` mismatch (OPTIONS missing) | Prefer a development proxy; otherwise allow only the required origins and methods, OPTIONS included (`CorsConfig`) |

## Security baseline

- Every `@RequestBody` carries `@Valid` with Jakarta constraints on its record.
- Callers never receive exception text or an engine response body: errors are a fixed plain message plus a correlation id; details are logged server-side.
- Responses carry `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options` and a restrictive `Content-Security-Policy` (`SecurityHeadersFilter`).
- No login, by owner decision (`.claude/standards/camunda-implementation.md`): a developer-only local baseline that must run on localhost only. Add authentication before any other use.
