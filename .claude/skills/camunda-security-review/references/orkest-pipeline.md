# Stage 7b: the security review inside the Orkest build pipeline

Load when a `/build-camunda-e2e` run reaches Stage 7b (state stage `security`; Stage 8 and 9 keep their numbers).
It runs after the code phase of Stage 8 (`graph_check.py --phase code`, the quality gate, lint, compile) has passed, and before the tests are run
(the tests phase of Stage 8): the gate RUNS `.claude/skills/<engine>-e2e-pipeline/scripts/graph_check.py --req-graph ... --bindings ... --project ... --phase code` itself and uses its exit code (the report file in the project is never believed; missing graph or bindings fail it plainly). The migration pipeline has no such stage.

## Naming the checks on screen

`security/tools.json` lists `ran`, `details` (`id` and a plain `what` per check) and `skipped`/`failed` with reasons. Name every check that ran and every one skipped, with its reason, in the stage summary; a screen shows them.

## Steps
1. `node .claude/skills/orkest-core/scripts/generation-state/engine.js start --project projects/<slug> --stage security`.
2. `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`. The first run always exits 1 ("nobody has reviewed the findings"); that is expected.
   The gate runs the scanner with its output outside the project (`.security-work/<slug>/`, local-only), then publishes the results to
   `projects/<slug>/security/` and the plain-language report to `projects/<slug>/docs/<slug>-security-review.md`.
3. Triage: read `projects/<slug>/security/findings.json` and follow `references/triage.md`. Write `projects/<slug>/security/triage.json`
   (not an out dir: the gate reads it from there). It needs a `summary` and a status for every finding. A dismissal needs a `reason`.
4. Fix confirmed Critical and High findings in the project (delegate to `brickwright` if your agent has subagents, else fix them yourself), then run the gate again. Never weaken the scan,
   edit the published files, or hide a finding by editing the scanner.
5. Suppressions (`projects/<slug>/security/suppressions.json`) are for risks a person accepted. `approved_by` is that person's name, given by the user;
   the agent never approves its own exception. Each needs a reason and an expiry at most 90 days ahead; an expired or unapproved one counts as a new finding.
6. `node .claude/skills/orkest-core/scripts/generation-state/engine.js complete --project projects/<slug> --stage security --summary "<what was fixed or accepted>"`.
   The engine runs the gate once more and refuses to complete while it exits non-zero.
7. Tell the user in plain words: the verdict sentence, what was fixed, what was accepted, what was not checked, and that the Security tab of Studio
   (or `docs/<slug>-security-review.md`) shows the report.

## Signed person decisions (signed mode)
Signed mode = Studio's public key exists (`publicKeyFile()` of `.claude/skills/orkest-core/scripts/signed_chat.js`) or `<project>/.agents/studio-attestation.json` exists. In it, a triage entry that dismisses a Critical or High finding (any status other than CONFIRMED, NEEDS-HUMAN, UNTRIAGED, i.e. LIKELY-FALSE-POSITIVE), lowers its severity below High, or sets its confidence to `low`, and a suppression of such a finding, are IGNORED (the finding keeps blocking) unless `projects/<slug>/security/studio-decisions.jsonl` holds a Studio-signed record for that exact finding. `approved_by` is not trusted. Medium and Low dispositions, and unsigned mode, work as before. The agent never writes this file: Studio creates the records when the person decides (that route and card are not built yet).

One JSON object per line:
```json
{"rule": "JW-04", "file": "src/main/java/app/AssignWorker.java", "line": 2, "disposition": "LIKELY-FALSE-POSITIVE", "reason": "the stream only reads our own files", "decidedAt": "2026-11-28T10:00:00Z", "sig": "<base64 Ed25519>"}
```
`sig` signs `JSON.stringify(["orkest-triage-v1", <project folder name>, rule, file, line, disposition, reason])` with Studio's key, so a record for another project, an edited reason or another line does not verify. `disposition` is the status (`LIKELY-FALSE-POSITIVE`), `severity:<new severity>`, `confidence:low` or `suppress`; `reason` is the triage entry's `reason` (the suppression's `reason` for `suppress`). `node .claude/skills/orkest-core/scripts/signed_records.js verify-triage --project P --rule R --file F --line L --disposition D --reason X` exits 0 (signed), 1 (not, or any error), 3 (no Studio key).

## What counts as scanned
A source file the scan could not read (larger than 2 MB, unreadable) fails the gate and is listed; only the optional scanners (semgrep, gitleaks, osv-scanner, trivy) may be skipped, listed as optional. `node_modules`, `.git`, `.venv`, `venv`, `__pycache__`, `.agents` are never entered at any depth; `target`, `build`, `dist`, `coverage`, `.gradle`, `.mvn`, `.next`, `.idea` are skipped unless below a `src` or `main` folder.

## Rules for this stage
- Authentication and authorization are out of scope: the owner decided the generated application has no login (it is for developers, on their own computer).
  The report lists that under "Accepted risks". Do not add login, and do not raise findings about it.
- OSV-Scanner and Trivy look vulnerabilities up online and stay off. A person switches them on with `projects/<slug>/security/options.json`
  (`{"networkTools": true}`); until then the report lists them under "What was not checked".
- Workers written in TypeScript, JavaScript, Python or Go are checked by pattern search only (see `references/worker-rules.md`); the report says so.
- Everything the user reads comes from the rule catalogue's plain-language fields; never paste scanner messages, rule ids or file paths into chat as the explanation.
- If the gate prints that a scanner crashed, the review is incomplete: fix the cause (path too long, unreadable file) and run it again; never report a pass.

## Where the stage sits in the engine and Studio (moved from CLAUDE.md)
- The build pipeline has the state stage `security`, tracked after `frontend-ui` and run after the code phase of Stage 8 and before the tests; the migration pipeline has none. The engine declares `afterDerived: { security: 'validation' }`; Studio shows Screens, Code, Security, Tests, Live run and places Security behind its derived Code row.
- The gate runs `graph_check.py --phase code` itself and refuses while it exits non-zero. Studio keeps Tests and Live run waiting while the security record is not complete (an older state file with no `security` record is not held back).
- `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>` exits 1 until `security/triage.json` reviews every finding and nothing new is Critical or High; an expired or unapproved suppression (`approved_by`, at most 90 days) counts as new. `engine.js complete --stage security` runs it.
- `.claude/skills/camunda-security-review/scripts/security_summary.py` renders the plain-language report (no AI text; `tests/test_security_summary.py` rejects code words outside "Technical details").
- Authentication is not reviewed (owner decision: no login); it is listed under accepted risks in `.claude/skills/camunda-security-review/scripts/security-accepted-risks.json`. The online lookups (osv-scanner, trivy) stay off unless `security/options.json` sets `networkTools`.
- To avoid sending a build back from 7b, Camunda stages 1 to 4 follow `.claude/standards/security-preflight.md` (loaded from the manifest) and Temporal stages 1 to 4 follow `.claude/standards/security-preflight-temporal.md` (which says which rows the scanner checks and which are checked by reading), and run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` before approval or completion: it reads the project, writes nothing in it and prints only Critical and High findings. The AI-agent and governance rules apply in Stage 2 only.

