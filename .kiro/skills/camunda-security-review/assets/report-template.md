# Security review: <project>

<!-- build_report.py produces this structure automatically. Use this template by hand only when no shell is
     available; keep the section order so reports from every agent look the same. -->

- **Project:** <path>
- **Date:** <YYYY-MM-DD>
- **Camunda:** <camunda7|camunda8|mixed> <version>
- **Gate:** <PASS | BLOCK (n blocking findings)>
- **Tools run / not run:** <list> / <list>

## 1. Summary
<2-4 sentences: overall posture, the top 3 fixes, what was not checked.>

| Area | Critical | High | Medium | Low | Controls |
|------|----------|------|--------|-----|----------|
| Java / Spring job workers | | | | | |
| BPMN process models | | | | | |
| DMN decision tables | | | | | |
| Forms | | | | | |
| Platform and pipeline | | | | | |
| Beyond the source report (extension) | | | | | |

## 2. Security controls in place
| Control | Where (file:line) | Mitigates |
|---------|-------------------|-----------|

## 3. Findings (blocking first)
### <n>. <rule ID> <title> - <severity>
- **Location:** <file>:<line>
- **Status:** <CONFIRMED | NEEDS-HUMAN>, confidence <high|medium|low>[, BLOCKS RELEASE]
- **Source:** <CWE>, <source report | beyond the source report>, detected by <tool/agent>
```
<the quoted line, secrets cut to 4 characters>
```
<why it matters, 1-2 sentences>
Data flow: <source -> ... -> sink>
Fix: <concrete change, short snippet>

## 4. Coverage: every rule checked
| ID | Check | Default | Result (n findings / No finding / N/A / Not checked) |
|----|-------|---------|--------|

## 5. Issues beyond the source report
<EX-* findings summary>

## 6. Dismissed as likely false positives
| ID | Location | Reason |

## 7. Suppressed (approved exceptions)
| ID | Location | Approved by / expires | Reason |

## 8. Not checked
- <tools not run and what they would add>
- Runtime configuration outside the repository
- CVEs published after this scan
