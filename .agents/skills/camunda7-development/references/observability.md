# Observability: make the UI/API <-> BPMN connection visible

A built app must let a person **verify the connection without reading server code**.
"The diagram deploys" is not "the app is wired". Add all three pieces below to any
Spring Boot + Camunda 7 app you assemble that has an HTTP API or UI.

Browser DevTools only shows what the page logs and what the response carries. The
engine's own logs are in the **server terminal**, never in Chrome. So the backend must
put process facts in the response, and the UI must log them.

## 1. Backend: headers + diagnostics endpoint
Use `.claude/skills/camunda7-development/assets/BpmnDiagnostics.template.java` (set package, process key, and how to read
the process instance id from your response body). It gives:

| Where | What | Proves |
|---|---|---|
| Every `/api` response | `X-Trace-Id` (same id in the server log, logger `bpmn.trace`) | request reached the backend |
| Responses carrying a process instance | `X-Process-Definition-Key`, `X-Process-Instance-Id`, `X-Process-Active-Activities` | the call started/advanced a BPMN instance, and where the token is waiting |
| `GET /api/diagnostics/bpmn` | engine up, definition deployed (key/version), every `camunda:delegateExpression` bean resolves (`beanResolved`), active instance count, overall `ok` | model and code are bound |

Same-origin UIs need nothing more. A UI on another origin must also send
`Access-Control-Expose-Headers: X-Trace-Id, X-Process-Definition-Key, X-Process-Instance-Id, X-Process-Active-Activities`,
or the browser hides them from JS (they still show in the Network tab). Wire this with
`.claude/skills/camunda7-development/assets/CorsConfig.template.java` - full CORS setup and pitfalls in `references/cors.md`.

## 2. UI: a connectivity logger around every API call
```js
function traceLog(method, path, r, data, ms) {
  const pi = r.headers.get('X-Process-Instance-Id');
  const head = `[app] ${method} /api${path} -> ${r.status} (${ms.toFixed(0)}ms) trace=${r.headers.get('X-Trace-Id') || '-'}`;
  (r.ok ? console.groupCollapsed : console.group).call(console, head +
    (pi ? ` | BPMN ${r.headers.get('X-Process-Definition-Key')} instance=${pi} at=[${r.headers.get('X-Process-Active-Activities')}]` : ''));
  if (!r.ok) console.error(data.error || r.statusText);
  console.log('response', data); console.groupEnd();
}
async function appDiag() { const d = await api('/diagnostics/bpmn');
  console.log(`[app] BPMN diagnostics: ${d.ok ? 'OK' : 'PROBLEM'}`, d); console.table(d.delegates); return d; }
```
Time `fetch` with `performance.now()` and call `traceLog` right after the body is read;
call `appDiag()` once after login. Failures must be loud (`console.error`).

## 3. How the user verifies (put this in the follow-up and README)
- Chrome DevTools > **Console**: `[app] ...` line per call; `BPMN diagnostics: OK` after login.
- **Network** > click an `/api/...` call > **Headers**: `X-Process-*` and `X-Trace-Id`.
- **Server terminal**: `grep bpmn.trace` shows the same trace id and `at=[ManagerApproval]`.
- **Cockpit** (`/camunda/app/cockpit/`) > the process > the instance id from the header.
- Engine REST: `GET /engine-rest/task?processInstanceId=<id>` shows the open user task.
- Skill-side: `camunda-tool.mjs smoke <engine-rest-url> <bpmn>` for a deploy check.

## Limits
Headers are added only where the response body exposes the instance id; return it from
endpoints you want traced. Diagnostics checks `delegateExpression` beans only, not
external-task topics (no worker is in-process; check a worker is subscribed instead).
Protect `/api/diagnostics` like any other API route in production.
