"""A ratchet: ports, Camunda versions and project folder names written in tools/ code may only decrease (baseline: hardcode-baseline.json).

A new literal fails here. Use the one source instead: ports from configuration/ports.json (.claude/skills/orkest-core/scripts/ports.py), folder names from configuration/paths.json
(.claude/skills/orkest-core/scripts/project_paths.py, graph_common), Camunda / Spring Boot / Kogito versions from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json. When you removed literals, lower the
baseline by hand with `python .claude/skills/orkest-core/scripts/hardcode_scan.py --update-baseline`; this test never rewrites it.
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import hardcode_scan as hs  # noqa: E402

BASE = json.loads(hs.BASELINE.read_text(encoding="utf-8"))


def test_no_new_hardcoded_literals_and_the_baseline_only_falls():
    started = time.time()
    found = hs.scan()
    assert time.time() - started < 5, "the scan must stay fast"
    worse, better = [], []
    for rel, counts in found.items():
        for rule, n in counts.items():
            was = BASE.get(rel, {}).get(rule, 0)
            if n > was:
                worse.append(f"{rel}: {rule} {was} -> {n}" + ("  (new file or rule)" if was == 0 else ""))
            elif n < was:
                better.append(f"{rel}: {rule} {was} -> {n}")
    for rel, counts in BASE.items():
        for rule, was in counts.items():
            if found.get(rel, {}).get(rule, 0) < was and f"{rel}: {rule}" not in " ".join(better):
                better.append(f"{rel}: {rule} {was} -> {found.get(rel, {}).get(rule, 0)}")
    if better:
        print("\nFewer hard-coded literals than the baseline. Lower it: python .claude/skills/orkest-core/scripts/hardcode_scan.py --update-baseline\n  " + "\n  ".join(better))
    assert not worse, ("New hard-coded literal(s). Use configuration/ports.json (.claude/skills/orkest-core/scripts/ports.py), configuration/paths.json (.claude/skills/orkest-core/scripts/project_paths.py) "
                       "or .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json instead:\n  " + "\n  ".join(worse))


def test_the_scanner_ignores_comments_and_docstrings_and_counts_code(tmp_path):
    sample = tmp_path / "x.py"
    sample.write_text('"""localhost:8080 and 8.9"""\n# 127.0.0.1:8081\nURL = "http://localhost:8080"\nV = "8.9"\nD = "requirements"\n', encoding="utf-8")
    assert hs.count_file(sample) == {"port": 1, "port-number": 1, "camunda-version": 1, "folder-literal": 1}
    js = tmp_path / "y.js"
    js.write_text("// localhost:9000\nconst d = 'docs'; const u = 'http://x.test/a';\n", encoding="utf-8")
    assert hs.count_file(js) == {"folder-literal": 1}
