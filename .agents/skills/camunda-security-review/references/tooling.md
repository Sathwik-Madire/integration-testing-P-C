# Tooling

Load when setting up the pipeline, when a tool is missing, or when the agent has no shell.

## What runs
| Tool | Needed? | Command (run_all.py does this when the tool is on PATH) | Covers |
|------|---------|----------------------------------------------------------|--------|
| Python 3.8+ | **required** | `python3 scripts/run_all.py <repo> <out>` | all bundled scanners, merge, report, PDF |
| Semgrep | optional | `semgrep --config rules --json -o semgrep.json <repo>` | taint rules JW-01/02/05/12 + 17 pattern rules |
| gitleaks | optional | `gitleaks detect --source <repo> --report-format json --report-path gitleaks.json` | secrets incl. git history (JW-06) |
| OSV-Scanner | optional, network | `osv-scanner --format json --output osv.json -r <repo>` | CVEs in Maven/npm deps (JW-18, FM-07) |
| Trivy | optional, network | `trivy fs --scanners vuln,misconfig --format json --output trivy.json <repo>` | CVEs + Dockerfile/Helm misconfig (JW-18, PL-05) |
| SpotBugs + FindSecBugs | optional | build in a sandbox, export SARIF, pass `--sarif-in spotbugs.sarif` to merge_report | bytecode checks (JW-04, JW-13, JW-14) |
| npm audit | optional | `npm audit --omit=dev --json` (needs network) | FM-07 |

No tool is installed? The bundled stdlib scanners still run; every missing tool is listed under
"Not checked" with what it would add. Never describe a run without OSV/Trivy as "no vulnerable dependencies".

## Safety of the scanner itself (report §10.9)
- Read-only: never build, test or execute the scanned repository's code during the review.
- `run_all.py` refuses an out dir inside the repository.
- Model files with DOCTYPE/ENTITY are reported, never parsed; files over 2 MB are skipped and listed.
- Secrets in evidence are cut to at most 4 characters; e-mail addresses are masked.
- OSV-Scanner and Trivy use the network, so `run_all.py` runs them only with `--network-tools`; without it they appear under
  "Not checked". Semgrep's registry is NOT used: `--config rules` is local, `--metrics=off`. Check client data-handling rules before sending code to any external service.

## No shell available (pure chat / restricted agent)
Follow the same workflow by reading files:
1. Inventory by listing the repo; decide C7/C8 from `pom.xml`/`build.gradle` and BPMN namespaces.
2. Load the matching `references/*-rules.md` and apply each "Spot it" column with your search tool.
3. Record findings in the `triage.json` format (`added` entries with exact evidence lines).
4. Write the report following the section order of `assets/report-template.md`.
5. State in "Not checked" that the deterministic scanners did not run.

## Running the skill's own tests
The tests are in the repository, not in the skill folder: `python -m pytest .claude/skills/camunda-security-review/scripts/tests/test_security_scanner.py
.claude/skills/camunda-security-review/scripts/tests/test_security_gate.py .claude/skills/camunda-security-review/scripts/tests/test_security_summary.py -q`. The Agent Skills format is checked by
`.claude/skills/orkest-core/scripts/tests/test_skill_spec.py`.
