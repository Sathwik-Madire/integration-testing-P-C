#!/usr/bin/env python3
"""Line coverage of the connector mapping code (tools/c8_9_tools/map_connectors.py and tools/c8_9_tools/connector_map_*.py).

Uses only the standard-library trace module (no coverage package needed). Runs, in-process:
  1. test_map_connectors.main()  (synthetic data: every mapper and branch, every catalog version);
  2. for each --extract given: map_all + build_bpmn for every catalog version, and the CLI exit codes
     (0 ok, 2 bad input, 3 unknown version, 4 --strict with incomplete items).
Prints per-module coverage and the missed lines.

Usage:
  coverage_map_connectors.py [--extract parsed/integration-extract.json ...] [--fail-under 95] [--quiet]

Exit codes: 0 ok | 1 tests failed or coverage below --fail-under | 2 bad arguments
Standard library only. Python 3.9+.
"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile
import trace

HERE = os.path.dirname(os.path.abspath(__file__))
CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = CONN_DIR


def modules():
    return sorted(os.path.join(TOOLS, f) for f in os.listdir(TOOLS)
                  if f.endswith(".py") and (f.startswith("connector_map_") or f == "map_connectors.py"))


def workload(extracts):
    sys.path.insert(0, TOOLS)
    sys.path.insert(0, HERE)
    import test_map_connectors
    import map_connectors as mc
    from connector_map_bpmn import build_bpmn
    with contextlib.redirect_stdout(io.StringIO()):
        if test_map_connectors.main() != 0:
            raise AssertionError("test_map_connectors failed")
    catalog = test_map_connectors.CATALOG
    tmp = tempfile.TemporaryDirectory()
    synthetic = os.path.join(tmp.name, "synthetic-extract.json")  # the CLI runs on synthetic data too
    cats = test_map_connectors.extract()
    for k, v in test_map_connectors.edge_extract().items():
        cats.setdefault(k, []).extend(v)
    with open(synthetic, "w", encoding="utf-8") as f:
        json.dump({"categories": cats}, f)
    for ex in [synthetic] + list(extracts):
        cats = json.load(open(ex, encoding="utf-8"))["categories"]
        for v in sorted(catalog["tags"]):
            build_bpmn(mc.map_all(cats, catalog, v), "P", v)
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stderr(io.StringIO()):
            assert mc.main([ex, "--out-dir", d]) == 0
            assert mc.main([ex, "--out-dir", d, "--camunda", "0.0"]) == 3
            assert mc.main([ex, "--out-dir", d, "--process-id", "1 bad"]) == 2
            assert mc.main([ex, "--out-dir", d, "--catalog", os.path.join(d, "missing.json")]) == 2
            assert mc.main([os.path.join(d, "missing.json"), "--out-dir", d]) == 2
            strict = mc.main([ex, "--out-dir", d, "--strict"])
            assert strict in (0, 4)


def executable_lines(path):
    return {n for n in trace._find_executable_linenos(path) if isinstance(n, int) and n > 0}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--extract", action="append", default=[], help="parser_integration.py integration-extract.json (repeatable)")
    ap.add_argument("--fail-under", type=float, default=0.0, help="exit 1 if total coverage %% is below this")
    ap.add_argument("--quiet", action="store_true", help="per-module totals only, no missed lines")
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
    counts = tr.results().counts
    hits = {}
    for (fn, ln), c in counts.items():
        if c:
            hits.setdefault(os.path.normcase(os.path.abspath(fn)), set()).add(ln)
    tot_exec = tot_hit = 0
    for path in modules():
        exe = executable_lines(path)
        hit = exe & hits.get(os.path.normcase(path), set())
        tot_exec, tot_hit = tot_exec + len(exe), tot_hit + len(hit)
        print("%-28s %5.1f%%  (%d/%d)" % (os.path.basename(path), 100.0 * len(hit) / max(1, len(exe)), len(hit), len(exe)))
        if not a.quiet:
            src = open(path, encoding="utf-8").read().splitlines()
            for n in sorted(exe - hit):
                print("      miss %4d: %s" % (n, src[n - 1].strip()[:100]))
    total = 100.0 * tot_hit / max(1, tot_exec)
    print("TOTAL %.1f%% (%d/%d lines)%s" % (total, tot_hit, tot_exec,
                                           "" if a.extract else "  [synthetic tests only; add --extract for a real archive]"))
    if total < a.fail_under:
        print("FAILED: coverage %.1f%% is below --fail-under %.1f" % (total, a.fail_under), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
