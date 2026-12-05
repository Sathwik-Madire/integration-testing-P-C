# Coverage report extraction

CPT writes `target/coverage-report/report.html`. The page embeds the coverage dataset in a `window.COVERAGE_DATA` JSON literal. The script below extracts completed elements and taken sequence flows and prints the coverage percentage. It needs only Python 3 (standard library). Run it from the Maven module root; pass another path as the first argument.

## Contents

- [Script](#script)
- [Exit codes and output](#exit-codes-and-output)
- [Diffing against the BPMN](#diffing-against-the-bpmn)

## Script

Save as `coverage_report.py` (any scratch location) and run `python coverage_report.py [path/to/report.html]`.

```python
import json, re, sys

path = sys.argv[1] if len(sys.argv) > 1 else "target/coverage-report/report.html"
try:
    html = open(path, encoding="utf-8").read()
except OSError as e:
    sys.exit(f"ERROR: cannot read report {path}: {e}. Did `mvn test` run to the end?")

m = re.search(r"window\.COVERAGE_DATA\s*=\s*", html)
start = html.find("{", m.end()) if m else -1
if start < 0:
    sys.exit("ERROR: window.COVERAGE_DATA not found in the report (see version-specific.md)")

# Balanced-brace extraction that ignores braces inside JSON strings.
depth = 0; in_str = False; esc = False; end = -1
for k, ch in enumerate(html[start:], start):
    if in_str:
        if esc: esc = False
        elif ch == "\\": esc = True
        elif ch == '"': in_str = False
    elif ch == '"': in_str = True
    elif ch == "{": depth += 1
    elif ch == "}":
        depth -= 1
        if depth == 0:
            end = k + 1
            break
if end < 0:
    sys.exit("ERROR: unbalanced COVERAGE_DATA literal")

try:
    data = json.loads(html[start:end])
except json.JSONDecodeError as e:
    sys.exit(f"ERROR: COVERAGE_DATA is not valid JSON: {e}")

el, flows, total = set(), set(), None
for s in data.get("suites", []):
    for r in s.get("runs", []):
        for c in r.get("coverages", []):
            el.update(c.get("completedElements", []))
            flows.update(c.get("takenSequenceFlows", []))
            total = c.get("totalElementCount", total)
if not total:
    sys.exit("ERROR: no totalElementCount in the report (no test ran?)")

covered = len(el) + len(flows)
print(f"coverage={covered}/{total}={100*covered/total:.2f}%")
print("covered_elements:", sorted(el))
print("covered_flows:", sorted(flows))
```

## Exit codes and output

- Exit 0: prints `coverage=<covered>/<total>=<pct>%`, then the sorted covered element ids and sequence-flow ids.
- Non-zero with an `ERROR:` line: report missing, `COVERAGE_DATA` absent or malformed, or no total. Fix the test run first, then re-run.

## Diffing against the BPMN

List the BPMN ids with `grep -oE 'id="[A-Za-z0-9_]+"' <bpmn>` and exclude diagram and definition ids (`_di`, `BPMNDiagram`, `BPMNPlane`, `Definitions_`, `ErrorDef_`, `TimerDef_`, `Signal_`, `Message_`). Ids in the BPMN but in neither covered list are uncovered.
