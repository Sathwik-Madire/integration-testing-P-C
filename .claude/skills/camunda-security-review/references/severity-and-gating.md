# Severity and gating

Load when deciding the gate, writing suppressions or setting up a baseline.

| Severity | Typical rules | Pipeline action |
|----------|---------------|-----------------|
| Critical | JW-01..03, BP-01, PL-02 | Block release |
| High | JW-04..06, JW-11..13, JW-16/18/19, BP-02..04, DM-01..03, FM-01, FM-03, PL-01/03/04, EX-06 (auth opt-in: JW-15, PL-06, EX-01..03) | Block release (some only when confirmed, see below) |
| Medium | JW-07..10, JW-14, JW-17, BP-05..07, DM-04/05, FM-02/04/06/07, PL-05/07, most EX | Warn; ticket within 30 days |
| Low | DM-06, FM-05, EX-15/16, local-only plaintext, message text injection | Report only |

Default severities and gates per rule: `references/rule-catalogue.md` (generated from `scripts/rules.py`).

## Gate (implemented in merge_report.py)
A finding blocks when all hold:
1. it is **new** (not in `--baseline`), **not suppressed**, and Critical or High after triage;
2. its status is not LIKELY-FALSE-POSITIVE;
3. for rules with gate "Block if confirmed" (DM-03, FM-03, PL-03, EX-06; with `--include-auth` also JW-15, PL-06,
   EX-01..03): status is
   CONFIRMED or NEEDS-HUMAN;
4. untriaged findings with confidence `low` do not block (the agent must look at them first).

Exit code 1 = BLOCK. The report states the gate and every blocking finding with its reason.

## Suppressions (`--suppress suppressions.json`)
```json
[{"rule": "JW-08", "file": "src/main/java/com/acme/SendMailWorker.java", "line": 42,
  "reason": "Template engine needs all variables; reviewed 2026-10-01",
  "approved_by": "security-lead", "expires": "2027-01-15"}]
```
- `rule`, `file`, `reason`, `approved_by`, `expires` and `line` (or the finding's `fingerprint`) are all required; expiry at most 90 days ahead. An entry silences the one finding it names, never every finding of the rule in that file.
- In signed mode (Studio's key or the project's attestation exists) a suppression of a Critical or High finding also needs a Studio-signed record (`references/orkest-pipeline.md`, "Signed person decisions"); `approved_by` alone is not trusted.
- Invalid or over-long suppressions are ignored and listed under "Merge notes".
- An expired suppression counts as a new finding again.
- Suppressed findings stay visible in the report ("Suppressed (approved exceptions)").

## Baseline (`--baseline`)
Generate on main: `merge_report.py ... --write-baseline baseline.json`. Matching is by
`rule|file|evidence` fingerprint, so line shifts do not create "new" findings, but an edited line does.
Use a baseline so legacy projects do not block on day one; burn it down over time.

## Evidence rule
A finding without `file`, `line` and quoted `evidence` is invalid and dropped by the merge.
Agent-added findings are kept only if their evidence is really at that place in the file.
