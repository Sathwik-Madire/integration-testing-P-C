# Pega Service-REST rule: fields and how the converter handles them

Source: `docs/research/Pega_Service_Rules_REST_SOAP_Email.md` (legacy Pega help 7.2 to 8.2; the current docs.pega.com pages could not be read).
[doc] = read in a help page, [unverified] = not confirmed (search snippet, general knowledge, or the export field spelling is unknown).
Every table below that maps a value is in `scripts/c7_24_service_rest_tables.json`.

## URL

| Pega | Handling |
|---|---|
| `/PRRestService/<package>/<class>/<URI template>` [doc]; rules created in 8.1+ are not reachable by partial URIs [doc] | served: `${pega.compat.rest-service-path}/<package>/<class>/<uri>` |
| Resource Path before 8.1, static or `{var}` dynamic [doc]; URI template with `{var}` path parameters, first segment a literal [doc] | `@PathVariable`; the parameter row supplies type and Map To Key |
| `/prweb/api/...` : the platform Pega API, not Service REST [doc by absence, unverified for service rules]; an export's `pyEndpointURL` may carry it | also served (`${pega.compat.api-path}`), `--url-forms classic` drops it |

## Service tab

| Field | Handling |
|---|---|
| Primary page class / name / data transform | activity class = the clipboard primary page class of the converted activity; data transform not carried over (reported) |
| URI path parameters (Name, Map To, Map To Key) [doc] | path variable; Map To Key `Param.x` / `.x` -> process variable `x` (clipboard key kept for the activity) |
| Execution mode: synchronously / synchronously (queue on error) / asynchronously (queue for execution) [doc] | sync: wait; async: 202 + `pxQueueItemID` + status URL; queue on error: sync + note [unverified storage] |
| Request processor (async, Queue When) [doc] | not needed: the process instance is the queue item; reported |
| SLA with fallback activity (500 ms, 3 violations, 10 s) [doc] | note only; the facade has `PEGA_WAIT_TIMEOUT` |
| End requestor when done, lightweight clipboard, read-only method, monitoring | not applicable (stateless facade); note where relevant |

## Methods tab

| Field | Handling |
|---|---|
| GET, POST, PUT, PATCH (8.2), DELETE [doc]; one service activity per method | one handler and one process per method that has an activity; others are listed as not generated |
| Request HEADERS, QUERY STRING (Name, Map To, Map To Key) [doc] | `@RequestHeader`, `@RequestParam`; names with spaces keep the HTTP name, camelCase Java name |
| MESSAGE DATA Map To: Clipboard, XML ParseRule, JSON, Delimited, Structured, HTML PostData [doc] (POST, PUT, PATCH only) | Clipboard / JSON: JSON object, each parameter validated against its declared type; the others: `unresolved` |
| Params button: constant activity parameters; incoming values override [doc] | constants set only if the request did not supply the value |

## Response tab

| Field | Handling |
|---|---|
| Default 200, processing error 500, authentication problem 400 when nothing configured [doc] | tables `pega_defaults`; the facade answers 401 for authentication (Spring Security) |
| Default condition: status, content type, header fields (Map From, constants in quotes), message data (Clipboard / JSON ...) | generated from the process result variables; non-JSON content types are sent as JSON |
| When, Queue When [doc] | reported (the when rule is not in the export) |
| Mapping Error (default 500), Security Error (401), Service Error (standard message) [doc] | Mapping Error / Service Error status used for malformed requests / failed activities when stated; default malformed request is 400 by the migration brief |
| Set-Cookie PegaRULES for stateful packages [doc] | not carried over |

## Service package

| Field | Handling |
|---|---|
| Requires authentication (check box) [doc] | false -> open endpoints for that package |
| Authentication type: Basic, OAuth 2.0 (REST only), Custom [doc] | Spring Security Basic / OAuth 2.0 resource server; Custom: exit 4 |
| Require TLS for Basic: 403 over HTTP [doc] | note; terminate TLS in front |
| Credentials as `UserIdentifier` / `Password` parameters, base64 [doc] | not carried over |
| Service access group (rule resolution and identity) [doc] | noted in `SecurityConfig` and the README; Camunda authorizations are a separate step |
| Processing mode stateless / stateful; pooling (idle, active, wait) [doc]; stateful default [unverified] | stateless facade; note |
