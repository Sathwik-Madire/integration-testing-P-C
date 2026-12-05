# What tools cannot see: review these by reading

Load at workflow step 4 (what tools cannot see). Work through every row that applies to the inventory; record each in `triage.json` →
`manual_review` as `{"area": "DM-03", "result": "...", "notes": "..."}`. `area` may hold one ID, several
(`"BP-01, DM-02"`) or a range (`"FM-01..07"`); every listed rule shows your `result` in the coverage table and
all entries (including non-rule areas such as "prompt-injection text") appear with their notes in the report's
"Manual review" section. Anything you find goes in `added` with real evidence.

| Area | Ask | IDs |
|------|-----|-----|
| Inputs | Where does each process variable come from (form, REST, message, other system)? Is it validated for type, length, format? | JW-08, FM-03, EX-07, EX-08 |
| Sinks | Does any variable reach SQL, a shell, a file path, a URL, an expression/script engine, a deserializer, reflection, or an outgoing message? | JW-01..05, JW-12, JW-16, EX-05 |
| Secrets | Any password, token or key in Java, YAML, BPMN, DMN, forms, Helm values, Dockerfiles, `.env`, git history? | JW-06, BP-03, DM-05, FM-04, EX-15 |
| Logs and errors | Are variables, tokens, personal data or stack traces written to logs, incidents, HTTP responses? | JW-07, JW-10, EX-11 |
| Transport | TLS everywhere? Plaintext Zeebe, disabled certificate checks, `http://` to production? Is there a production profile at all? | JW-11, PL-04 |
| Scripts | Any C7 script task/listener, non-FEEL language? Who can deploy models? | BP-01, BP-02, DM-02 |
| XML | Any DOCTYPE/ENTITY in models? Are worker XML parsers hardened? | BP-04, DM-01, JW-13 |
| Decisions | Default rule? Overlaps? What does the process do when the decision returns nothing? Who controls the inputs? | DM-03, EX-04 |
| Forms / front end | Every form/browser limit repeated server-side? Raw HTML sinks? Client-generated ids? | FM-01..03, EX-09, EX-13 |
| Reliability | Timeouts, bounded retries, idempotent side effects, timers/loops with limits, unchecked casts? | JW-09, JW-17, BP-05, EX-12 |
| Job types | Are job types specific and namespaced so another worker cannot pick up the jobs? | BP-07 |
| Defaults | What happens if a property is missing in production (stub adapters, demo users, debug settings)? | EX-18, JW-19 |
| Audit | Is the audit trail durable, complete, tamper-evident? Can a caller suppress entries (dedupe on caller ids)? | EX-10, EX-09 |
| Messages | Are correlation keys guessable or caller-controlled? Are inbound webhooks authenticated? | EX-17, EX-06 |
| Dependencies and platform | Camunda version supported and patched? Spring/Jackson/logging current? SBOM? Model `executionPlatformVersion` vs runtime? | JW-18, PL-01..03, PL-07 |
| Config | Actuator, default users, CSRF, CORS, container user? | JW-19, PL-05 |
| AI agents | Prompt injection into agent prompts, tools the model can call, model-chosen values in sinks, MCP authentication and tool filters; differs between the v1 and v2 AI Agent templates (see agentic-ai-review.md) | EX-04, EX-05, EX-06, BP-05, BP-06, EX-11 |
| Tests | Are there negative tests for the controls above? | EX-16 |

## Robustness checks worth a minute each
- Can a caller trigger an unhandled exception (null values in collectors, unchecked casts, missing map keys)
  that turns into a 500 or a job incident? Report as EX-12 (workers) or JW-10/EX-07 (API) with evidence.
- Do front-end polling loops back off and stop? (Availability, Low.)
- Does `retries` × `retryBackoff` × instance volume produce an incident flood?
