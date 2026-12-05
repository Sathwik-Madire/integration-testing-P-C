#!/usr/bin/env python3
"""Line coverage of the Camunda 7.24 connector mapping code (.claude/skills/pega-connector-to-camunda7/scripts/c7_map_connectors.py, .claude/skills/pega-connector-to-camunda7/scripts/c7map_*.py).

Camunda 7 only (the Camunda 8 mapper has coverage_map_connectors.py). Standard-library trace module, in-process:
  1. test_c7_map_connectors.main([])  (synthetic data, every C7 mapper and branch; no Java needed);
  2. for each --extract: map_all + build_bpmn, and the CLI exit codes (0, 2, 4).

Usage:
  coverage_c7_map_connectors.py [--extract parsed/integration-extract.json ...] [--fail-under 95] [--quiet]

Exit codes: 0 ok | 1 tests failed or coverage below --fail-under | 2 bad arguments
"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile
import trace
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = str(_SKILLS / "pega-connector-to-camunda7" / "scripts")


def modules():
    return sorted(os.path.join(TOOLS, f) for f in os.listdir(TOOLS)
                  if f.endswith(".py") and (f.startswith("c7map_") or f == "c7_map_connectors.py"))


def workload(extracts):
    sys.path.insert(0, str(_SKILLS / "pega-connector-to-camunda7" / "scripts"))
    sys.path.insert(0, HERE)
    import test_c7_map_connectors as t
    import c7_map_connectors as c7
    with contextlib.redirect_stdout(io.StringIO()):
        if t.main([]) != 0:
            raise AssertionError("test_c7_map_connectors failed")
    with tempfile.TemporaryDirectory() as d:
        synthetic = os.path.join(d, "synthetic.json")
        with open(synthetic, "w", encoding="utf-8") as f:
            json.dump({"categories": t.fixtures()}, f)
        for ex in [synthetic] + list(extracts):
            cats = json.load(open(ex, encoding="utf-8"))["categories"]
            items, _ = c7.map_all(cats, t.CATALOG)
            c7.build_bpmn(items, "P", t.CATALOG["release"])
            with contextlib.redirect_stderr(io.StringIO()):
                assert c7.main([ex, "--out-dir", d]) == 0
                assert c7.main([ex, "--out-dir", d, "--strict"]) in (0, 4)
                assert c7.main([ex, "--out-dir", d, "--process-id", "1 bad"]) == 2
                assert c7.main([ex, "--out-dir", d, "--catalog", os.path.join(d, "missing.json")]) == 2
                assert c7.main([os.path.join(d, "missing.json"), "--out-dir", d]) == 2


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--extract", action="append", default=[], help="pega_zip_parser.py integration-extract.json (repeatable)")
    ap.add_argument("--fail-under", type=float, default=0.0)
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args(argv)
    for ex in a.extract:
        if not os.path.isfile(ex):
            print("error: not a file: %s" % ex, file=sys.stderr)
            return 2
    tr = trace.Trace(count=1, trace=0)
    try:
        tr.runfunc(workload, a.extract)
    except AssertionError as e:
        print("FAILED: %s" % e, file=sys.stderr)
        return 1
    hits = {}
    for (fn, ln), c in tr.results().counts.items():
        if c:
            hits.setdefault(os.path.normcase(os.path.abspath(fn)), set()).add(ln)
    tot_exec = tot_hit = 0
    for path in modules():
        exe = {n for n in trace._find_executable_linenos(path) if isinstance(n, int) and n > 0}
        hit = exe & hits.get(os.path.normcase(path), set())
        tot_exec, tot_hit = tot_exec + len(exe), tot_hit + len(hit)
        print("%-24s %5.1f%%  (%d/%d)" % (os.path.basename(path), 100.0 * len(hit) / max(1, len(exe)), len(hit), len(exe)))
        if not a.quiet:
            src = open(path, encoding="utf-8").read().splitlines()
            for n in sorted(exe - hit):
                print("      miss %4d: %s" % (n, src[n - 1].strip()[:100]))
    total = 100.0 * tot_hit / max(1, tot_exec)
    print("TOTAL %.1f%% (%d/%d lines)" % (total, tot_hit, tot_exec))
    if total < a.fail_under:
        print("FAILED: coverage %.1f%% is below --fail-under %.1f" % (total, a.fail_under), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
