# Security preflight (Temporal)

Applies to Stages 1 to 4 of the Temporal pipeline. It exists so that the security review (Stage 7b) finds nothing new and the run never goes back to an earlier stage. It does not replace the review: it moves the same concerns forward. Authentication and authorization are out of scope (owner decision: no login). Do not add login and do not plan for it.

## What is checked by a tool and what by reading

`python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` runs the shared scanner on whatever the project holds so far. On Temporal worker code (checked on TypeScript) it finds **operating-system commands made from variable data (JW-02)** and **hard-coded credentials (JW-06)**; Java workers are also read with the scanner's Java rules. It does not find a plaintext address, a disabled TLS setting, an unbounded retry, personal data in a payload or an outdated dependency in TypeScript, Python or Go code. Those rows are marked **read** below: check them by reading the code, and say in the stage summary that you did. A clean preflight is not a clean review.

## How to use it
- **Stage 1 (plan):** put a `Security decisions` section in the plan that answers each row of "Decide in the plan" below, in one line each. A row the sources do not settle is a question for the planning interview (`.claude/standards/plan-interview.md`), not a gap left in the plan.
- **Stage 2 (workflow specification), Stage 3 (worker plan), Stage 4 (implementation):** follow the rows for the stage, then run the preflight before asking for approval (Stages 2 and 3) or before marking the stage complete (Stage 4). It reads the project, writes nothing in it and prints only the Critical and High findings that would block Stage 7b. Fix what it prints.
- The AI-agent and governance rules (`temporal-ai-agents`, `temporal-agentic-governance`) are applied in Stage 2 only, where the agent is specified.

## Decide in the plan (Stage 1)
| Decision | Write | Checked |
|----------|-------|---------|
| Secrets | Every key, token and password is read from an environment variable or a secret store by NAME inside an activity or worker; none in code, a config file, a committed env file or a workflow input (JW-06) | scanner |
| Payload protection | Workflow inputs, results, signals, updates and activity arguments are stored in the event history and can be read by anyone with access to the namespace unless a payload codec encrypts them. Say which payloads carry personal or confidential data; if any do, name the codec and that its key is read by name; if none do, say "no personal data in payloads" | read |
| Search attributes and memo | Name what is stored in search attributes and memo; search attributes are indexed and are not encrypted by the payload codec, so no personal data goes there | read |
| Server connection | The Temporal address, namespace and credentials come from configuration; any shared or production environment connects over TLS; the plan names the namespace of each environment | read |
| Outbound calls | Every activity that calls an outside system has a timeout (`StartToCloseTimeout` or `ScheduleToCloseTimeout`) and a bounded retry policy (`maximumAttempts` or a schedule-to-close limit; the default retries without limit) with its non-retryable error types named. Addresses are fixed in configuration, never built from workflow input, and production addresses use `https` | read |
| Commands and queries | No shell command, SQL text, `eval` or path is built from workflow input, signal data or an activity result (JW-02 for commands) | scanner (commands), read (the rest) |
| Signals and updates | Each signal and update takes a typed input that is validated and limited in size before it changes anything | read |
| Repeated side effects | An activity can run more than once (a retry, or a replay after a worker failure); each one that changes something outside is idempotent, or says how repeats are made harmless | read |
| Personal data in logs | Name the fields that are personal; they are not written to logs or error messages | read |
| Dependencies | State that the build generates a software bill of materials and scans dependencies | read |

## Stage 2: workflow specification
- Every workflow input, result, signal and update type is listed with its payload class (personal, confidential, or neither); no secret appears in any of them.
- Every activity has its timeout profile and bounded retry policy written down, with the errors that must not be retried.
- Signals and updates state their input type, its validation and its size limit.
- Search attributes and memo hold no personal data.
- Task queue names differ per environment and are fixed in configuration.

## Stage 3: worker plan
- Configuration holds names of environment variables, never values. The default profile points at local addresses only; a production profile uses TLS to the Temporal server and `https` to outside systems, and the plan says so.
- The payload codec and its key (by name) are in the plan when any payload is personal or confidential.
- Logging policy: ids and statuses only, never personal data, credentials or a whole payload. Error messages are short and carry no stack trace.
- The build adds dependency scanning and an SBOM (the SDK's package manager plugin, or Dependabot or Renovate configuration). Take dependency versions from the SDK's own release notes, never from memory.
- `.gitignore` excludes `.env*` (only `*.example` is committed), keys and generated artifacts.

## Stage 4: implementation
- A constant that holds a secret is read from configuration. A constant that is not a secret (an alphabet, a label) must not be named `TOKEN`, `SECRET`, `PASSWORD` or `KEY`: rename it, because the scanner reads names (JW-06).
- No operating-system command, SQL text, `eval`, dynamic import or file path is built from workflow input or signal data (JW-02); use an argument list without a shell and allow-listed values.
- Workflow code does no input or output of its own (network, files, clock, randomness only through the SDK); everything with a side effect is an activity with its timeout and bounded retry.
- Logs carry ids and statuses only. Error responses carry a short message.
- Then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>`, fix every Critical and High finding, and state in the summary which **read** rows you checked by reading.
