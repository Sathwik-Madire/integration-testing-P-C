# Triage: turning scanner output into a fair verdict

Load at workflow step 3 (triage). Goal: every finding in `findings.json` gets a status, and the final report is
**fair**: no inflated severities, no invented findings, real controls credited, uncertainty stated.

## Per finding
1. Open `file` and read at least 30 lines around `line` (the whole method for Java).
2. Trace the value: where does it come from (form, REST start, message, DMN result, config, constant) and where
   does it go (sink)? Write that as `data_flow`: `POST /api/process/start body -> variable ticket ->
   ticket.requesterEmail -> email connector "to"`.
3. Check the controls around it (`controls.json`, validation, allow-lists, profiles, gateway defaults).
4. Decide:

| Status | When | Gate effect |
|--------|------|-------------|
| CONFIRMED | You can point to the source, the sink and the missing control in code | Blocks if Critical/High and new |
| LIKELY-FALSE-POSITIVE | The pattern matched but the value is constant/validated/dev-only/unreachable. **`reason` is mandatory** | Never blocks; listed under "Dismissed" |
| NEEDS-HUMAN | The answer depends on something not in the repo (gateway auth, network exposure, production profile, business intent) | Critical/High blocks until a human decides; say exactly which fact decides it |

5. Adjust severity only with a reason tied to evidence (`"severity": "Low", "reason": "dev profile only;
   application-prod.yml overrides with https"`). Raise it when you find a worse impact (e.g. SQLi reachable
   reached from a request body without validation). Both directions are recorded as `severity_change` in the report.
6. Write `why_it_matters` in one or two sentences for a developer, and `fix` as a concrete change in their
   code style (a short snippet beats advice).

## Calibration rules (fairness)
- Context lowers or raises; patterns alone do not. A localhost `http://` in the only config file is Low;
  the same to a production host is High.
- Credit what exists: if `fetchVariables` is declared, do not report JW-08; if errors are fixed strings from
  your own exceptions, JW-10 is LIKELY-FALSE-POSITIVE.
- One root cause, one finding: when one missing control (e.g. no request DTO) explains EX-07 and EX-08 on the
  same endpoint, confirm both but name the shared fix in each `why_it_matters`.
- Authentication/authorization is out of scope (see SKILL.md). Do not argue severity from "the endpoint is
  unauthenticated" and do not propose login/roles/ownership as a fix; judge each finding on its own weakness.
- Do not report hypothetical code ("if someone later adds..."). Report what is in the files.
- Never upgrade a "Block if confirmed" rule to CONFIRMED without the code evidence the rule's
  "Confirm" column asks for.

## Common false-positive shapes
| Rule | Looks bad | Usually fine when |
|------|-----------|-------------------|
| JW-10 | `bpmnError(code, e.getMessage())` | `e` is your own exception built from constant text |
| JW-11 (Low) | `http://localhost` | a production profile overrides it (check `application-*.yml`, Helm values, env) |
| JW-09 | `RestClient.builder()` | a shared `ClientHttpRequestFactory`/`spring.http.client.*` timeout config exists |
| EX-09 | `recordedKeys.add(id)` | the id is generated server-side |
| EX-05 Low | caller text in an e-mail body | content type is plain text and the recipient is the caller themself |
| DM-03 | no catch-all | the input domain is fully covered, or the calling BPMN routes "no result" to manual handling |
| BP-07 Low | worker without model | the model lives in another repository (say so) |

## Agent-added findings
Things you find by reading that no script flagged (e.g. a NullPointerException path in a controller that a
caller can trigger, a side effect without idempotency) go in `triage.json` → `added`, with `rule`, `file`, `line`,
`evidence` (a line that really is at that place, copied exactly), `severity`, `message`, `fix`.
`merge_report.py` drops any added finding whose evidence is not found within 2 lines of `line`.

## triage.json (write it to the out dir, never into the scanned repo)
```json
{
  "summary": "Two-to-four sentences: overall posture, the top fixes, what was not checked.",
  "findings": [
    {"rule": "JW-10", "file": "src/main/java/com/acme/api/ErrorHandler.java", "line": 21,
     "status": "LIKELY-FALSE-POSITIVE", "reason": "OrderServiceDownException carries a fixed text"},
    {"rule": "EX-08", "file": "src/main/java/com/acme/api/OrderController.java", "line": 41,
     "status": "CONFIRMED", "data_flow": "POST /orders body (Map) -> zeebe start variables", "why_it_matters": "...",
     "fix": "Bind the body to an OrderRequest DTO with @Valid and map fields to variables explicitly"}
  ],
  "added": [],
  "manual_review": [{"area": "DM-03", "result": "Reviewed: no fail-open", "notes": "..."},
                    {"area": "FM-01..07", "result": "N/A: no forms", "notes": ""}],
  "controls_dismissed": [{"control": "C-IDEMPOTENCY", "file": "src/main/java/com/acme/Dedupe.java",
                          "reason": "keyed by a caller-chosen id (see EX-09), not a real idempotency control"}],
  "not_checked": ["Gateway/ingress configuration (not in repository)"]
}
```
Then re-run: `python3 scripts/run_all.py <repo> <out> --triage <out>/triage.json`.
