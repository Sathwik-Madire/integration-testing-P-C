# Security preflight (Camunda 8)

Applies to Stages 1 to 4. It exists so that the security review (Stage 7b, `camunda-security-review`) finds nothing new and the run never goes back to an earlier stage. It does not replace the review: it only moves the same rules forward. Rule ids are in `.claude/skills/camunda-security-review/references/rule-catalogue.md`; do not copy that skill into these stages, read only the row you need.

Authentication and authorization are out of scope (owner decision: no login). Do not add login and do not plan for it.

## How to use it
- **Stage 1 (plan):** put a `Security decisions` section in the plan that answers each row of "Decide in the plan" below, in one line each. An unanswered row is a plan gap.
- **Stage 2 (BPMN/DMN/forms), Stage 3 (backend plan), Stage 4 (backend code):** follow the rows for the stage, then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` before asking for approval (Stage 2 and 3) or before marking the stage complete (Stage 4). It reads the project, writes nothing in it and prints only Critical and High findings. Fix what it prints. A finding that is plainly not a problem (a constant named like a secret that is not one) is noted in the stage's own document, not hidden; the full review triages it later.
- The AI-agent and governance rules (`camunda-ai-agents`, `camunda-agentic-ai-governance`) are applied in Stage 2 only, where the agent is modelled. Later stages implement and test what Stage 2 approved; they do not reload those skills.

## Decide in the plan (Stage 1)
| Decision | Write |
|----------|-------|
| Secrets | Every key, token and password is read from an environment variable or a connector secret by NAME; no value in the model, the code, a config file or a committed env file (JW-06, BP-03, EX-15) |
| Outbound addresses | Every URL is fixed in the model or configuration, never built from a process variable (JW-05, EX-06); production addresses use `https` or `grpcs` (JW-11) |
| Expressions | FEEL only; no script task, no listener code, no `delegateExpression`, no job type taken from a variable (BP-01, BP-02, JW-03) |
| Limits | Each outbound call has a timeout and a bounded retry count; each timer or loop has an upper bound (JW-09, BP-05) |
| Personal data | Name the fields that are personal; they are not written to logs (JW-07, EX-11) |
| Dependencies | State that the backend generates a software bill of materials and scans dependencies (PL-07) |

## Stage 2: models
- BPMN/DMN/forms contain no `<!DOCTYPE`, external entity or external include (BP-04, DM-01).
- Every decision table has a default (catch-all) rule or a hit policy plus a final rule that returns the safe value, and no two rules overlap; say in the table what happens for an input that matches nothing, and make the calling process route that case to review, never to approval (DM-03).
- No expression language other than FEEL (DM-02). No secrets, hostnames or environment details in a model (BP-03, DM-05, FM-04).
- Forms: no embedded HTML or script (FM-01); every rule a form shows is also validated in the backend (FM-03).
- Job types in the BPMN and in the plan's worker list match exactly (BP-07).

## Stage 3 and 4: backend
- Every constant holding a secret, token or password is read from configuration. A constant that is not a secret (an alphabet, a label, a fee type) must not be named `TOKEN`, `SECRET`, `PASSWORD` or `KEY`: rename it, because the scanner reads names (JW-06).
- `application.yaml` and equivalents: the default profile points to local addresses only; a production profile or environment override uses `https`/`grpcs`, and the plan says so (JW-11, PL-04). No CORS `*`, no trust-all TLS, no development modes outside a dev profile (JW-19, EX-13).
- Every request body has a size limit (`spring.servlet.multipart` or `server.max-http-request-header-size`) and a validated type; never forward an untyped body as process variables (EX-07, EX-08, JW-08).
- Logs carry ids and statuses only, never personal data, credentials or the full request (JW-07). Error responses carry a short message, not an exception or stack (JW-10).
- No SQL, shell, deserialization of untrusted data, dynamic class loading, or path built from a variable (JW-01, JW-02, JW-04, JW-12, JW-16). XML parsers disable external entities (JW-13).
- Add dependency scanning and an SBOM to the build in Stage 4 (the CycloneDX Maven plugin, or Dependabot or Renovate config) (PL-07). Use maintained versions only; take versions from the engine's version file, never guess them (JW-18).
- `.gitignore` excludes `.env*` (only `*.example` is committed), keys and generated artifacts (EX-15).
- Message senders (e-mail, chat, SMS) take recipients and text from fixed templates plus validated fields, never raw process variables (EX-05). A stub or mock adapter is off unless configured (EX-18).
