# Platform and pipeline (PL-01 .. PL-07)

Load for every review: these decide whether a small bug becomes a serious incident.

| ID | Sev | Check | How the skill decides |
|----|-----|-------|------------------------|
| PL-01 | High | Camunda 7 Community Edition (`org.camunda.bpm:*` 7.x without Enterprise artifacts) | `scan_config.py` from build files; Enterprise is recognised by an artifact id ending `-ee`, a group containing `.ee`, or a version ending `-ee` (Camunda's Maven page imports `camunda-bom` `7.24.0-ee`). CE reached end of life with 7.24 (14 Oct 2025); Enterprise patches continue (report: until April 2030). |
| PL-02 | Critical | Camunda 7 engine older than 7.23.17 / 7.24.14 | Fix line of CVE-2026-109432 (VulnCheck CNA, CVE record published 2026-10-19: `AdhocQueryValidator.validate()` skips the `orQueries` sub-queries, so an authenticated user bypasses `enableExpressionsInAdhocQueries` and reaches OS command execution; affected 7.24.0 to before 7.24.14 and 7.23.0 to before 7.23.17; CWE-917 and CWE-78; CVSS 3.1 9.8). Verified in the CVE record; **no Camunda security notice for it was found** at docs.camunda.org/security/notices on 2026-11-15, and versions below 7.23.0 are not in the record's range (the rule still flags them as unsupported). |
| PL-03 | High | Zeebe / Camunda 8 component on an old patch line | Needs the online notice list: compare `camunda_version` from the inventory with https://docs.camunda.io/docs/reference/notices/ (RSS: https://docs.camunda.io/rss/security/notices.xml). Offline → "Not checked". Also compare the model's `modeler:executionPlatformVersion` with the runtime version (a newer model on an older engine can fail at deploy). |
| PL-04 | High | Zeebe client plaintext, credentials in Helm values / env files | `scan_config.py` (`*plaintext*: true`), JW-06 for literals. (Client credential method `auth.method` is EX-03, opt-in.) |
| PL-05 | Medium | Docker image as root, `latest`/untagged base, writable FS | `scan_config.py` on Dockerfiles; Trivy misconfig if installed. No Dockerfile → N/A (say how the app is packaged if known). |
| PL-06 (opt-in, auth) | High | REST API / web apps exposed without gateway + authentication | C7 REST/webapp starters without auth filter (`scan_config.py`); for custom Spring APIs see EX-01. Network exposure itself is outside the repo → note in "Not checked". |
| PL-07 | Medium | No SBOM and no scheduled dependency scan | No Dependabot/Renovate/CycloneDX/Dependency-Check/OSV/Trivy config found. |

## Version checks you can do online (only when network use is allowed)
- `osv-scanner -r <repo>` or `trivy fs <repo>` → feed the JSON to `merge_report.py --osv/--trivy`.
- Spring Boot support windows: https://spring.io/projects/spring-boot#support
- Camunda notices (C8): https://docs.camunda.io/docs/reference/notices/ · (C7): https://docs.camunda.org/security/notices/
Never claim a CVE applies without the version evidence (file:line of the version) and the advisory id.

## Pipeline placement (report §10.3)
| Stage | Scope | Blocks |
|-------|-------|--------|
| Each change | changed files, scripts + quick triage | new Critical only |
| Release candidate branch | full repo, scripts + triage | new Critical/High |
| Pre-production gate | release candidate, SBOM, PL-01..07, triage, archived report | new Critical/High, expired suppressions |
| Nightly | dependency + engine version re-scan, Camunda notice feed | opens tickets |
