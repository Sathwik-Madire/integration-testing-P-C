#!/usr/bin/env python3
"""
cpt_safeguards.py -- the test-parity safeguards of the official migration gate, for the ported CPT tests.

    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> freeze [--by NAME]
    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> verify-freeze [--approve-changes --by NAME --reason TEXT]
    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> record-run --label 1|2     (after `mvn test`; parses surefire XML)
    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> compare-runs               (run 1 vs run 2 must be identical)
    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> mocks [--approve KEY ...]   (new mocks need an approval)
    python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> status                      (writes migration/<slug>-test-safeguards.json)

Rules (from the official camunda-migration validation gate):
  * a FROZEN test file changes only with a recorded approval (who and why);
  * a mock that replaces behaviour that ran for real on C7 needs an approval;
  * two CPT runs must give the same results (a flaky test is a finding, not a pass);
  * CPT element coverage should be at least the C7 coverage when the project measured it (not measured here: reported as `unknown`).
Exit 1 when a safeguard is violated. Approvals are records of a person's decision, not proof: the agent must quote the person's words in --reason.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from xml.etree import ElementTree as ET
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))
from c7c8.common import Project, configure_stdio, now_iso, sha256_file, write_json  # noqa: E402

MOCK_RE = re.compile(r"(mockJobWorker\(\s*\"[^\"]+\"|@MockitoBean|@MockBean|Mocks\.register\(\s*\"[^\"]+\"|registerJavaDelegateMock\(\s*\"[^\"]+\")")


def tests_dir(p: Project) -> Path:
    return p.app / "src" / "test"


def files(p: Project) -> dict[str, str]:
    base = tests_dir(p)
    return {f.relative_to(p.root).as_posix(): sha256_file(f) for f in sorted(base.rglob("*")) if f.is_file()} if base.is_dir() else {}


def sp(p: Project, name: str) -> Path:
    return p.migration / f"{p.slug}-test-{name}.json"


def load(path: Path, default):
    import json
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else default


def cmd_freeze(p, a):
    cur = files(p)
    if not cur:
        print("ERROR: no test files under app/src/test to freeze.", file=sys.stderr)
        return 1
    write_json(sp(p, "freeze"), {"frozenAt": now_iso(), "by": a.by or "unnamed", "files": cur, "approvedChanges": []})
    print(f"froze {len(cur)} test file(s)")
    return 0


def cmd_verify(p, a):
    fz = load(sp(p, "freeze"), None)
    if not fz:
        print("ERROR: nothing frozen yet (run freeze after the tests are ported and green).", file=sys.stderr)
        return 1
    cur = files(p)
    changed = sorted(k for k in cur if k in fz["files"] and cur[k] != fz["files"][k])
    added = sorted(k for k in cur if k not in fz["files"])
    removed = sorted(k for k in fz["files"] if k not in cur)
    diff = changed + added + removed
    if diff and a.approve_changes:
        if not (a.by and a.reason):
            print("ERROR: --by and --reason (the person's words) are required to approve a changed test.", file=sys.stderr)
            return 1
        fz["approvedChanges"].append({"at": now_iso(), "by": a.by, "reason": a.reason, "files": diff})
        fz["files"] = cur
        write_json(sp(p, "freeze"), fz)
        print(f"approved and re-frozen {len(diff)} change(s)")
        return 0
    for k in changed:
        print(f"CHANGED  {k}")
    for k in added:
        print(f"ADDED    {k}")
    for k in removed:
        print(f"REMOVED  {k}")
    print("freeze:", "VIOLATED (needs the person's approval)" if diff else "intact")
    return 1 if diff else 0


def parse_surefire(p: Project) -> dict[str, str]:
    out: dict[str, str] = {}
    rep = p.app / "target" / "surefire-reports"
    for f in sorted(rep.glob("TEST-*.xml")) if rep.is_dir() else []:
        for tc in ET.parse(f).getroot().iter("testcase"):
            name = f"{tc.get('classname')}#{tc.get('name')}"
            out[name] = "failed" if tc.find("failure") is not None or tc.find("error") is not None else ("skipped" if tc.find("skipped") is not None else "passed")
    return out


def cmd_record_run(p, a):
    res = parse_surefire(p)
    if not res:
        print("ERROR: no surefire reports (app/target/surefire-reports). Run `mvn test` in app/ first.", file=sys.stderr)
        return 1
    write_json(sp(p, f"run-{a.label}"), {"at": now_iso(), "results": res})
    print(f"run {a.label}: {len(res)} test(s), {sum(v == 'passed' for v in res.values())} passed")
    return 0


def cmd_compare(p, a):
    r1, r2 = load(sp(p, "run-1"), None), load(sp(p, "run-2"), None)
    if not (r1 and r2):
        print("ERROR: record both runs first (record-run --label 1, then again with --label 2).", file=sys.stderr)
        return 1
    d = sorted(k for k in set(r1["results"]) | set(r2["results"]) if r1["results"].get(k) != r2["results"].get(k))
    for k in d:
        print(f"DIFFERS {k}: run1={r1['results'].get(k)} run2={r2['results'].get(k)}")
    print("two runs:", "IDENTICAL" if not d else f"{len(d)} test(s) differ (flaky: a finding, not a pass)")
    return 1 if d else 0


def cmd_mocks(p, a):
    appr = load(sp(p, "mocks"), {"approved": []})
    found = []
    for f in sorted(tests_dir(p).rglob("*.java")) if tests_dir(p).is_dir() else []:
        for m in MOCK_RE.finditer(f.read_text(encoding="utf-8", errors="replace")):
            found.append(f"{f.relative_to(p.root).as_posix()}::{' '.join(m.group(1).split())}")
    for k in a.approve or []:
        if k not in appr["approved"]:
            appr["approved"].append(k)
    appr["found"], appr["at"] = sorted(set(found)), now_iso()
    write_json(sp(p, "mocks"), appr)
    unapproved = [k for k in appr["found"] if k not in appr["approved"]]
    for k in unapproved:
        print(f"NEEDS APPROVAL  {k}")
    print(f"mocks: {len(appr['found'])} found, {len(unapproved)} without approval")
    return 1 if unapproved else 0


def cmd_status(p, a):
    fz = load(sp(p, "freeze"), None)
    r1, r2 = load(sp(p, "run-1"), None), load(sp(p, "run-2"), None)
    mk = load(sp(p, "mocks"), None)
    cur = files(p)
    st = {"generatedAt": now_iso(),
          "freeze": "not frozen" if not fz else ("intact" if cur == fz["files"] else "violated"),
          "frozenBy": (fz or {}).get("by"), "approvedChanges": len((fz or {}).get("approvedChanges", [])),
          "twoRuns": "not run" if not (r1 and r2) else ("identical" if r1["results"] == r2["results"] else "different"),
          "mocks": "not scanned" if mk is None else ("all approved" if all(k in mk["approved"] for k in mk["found"]) else "unapproved mocks"),
          "c7Coverage": "unknown (C7 coverage was not measured; CPT coverage report: app/target/coverage-report)"}
    write_json(sp(p, "safeguards"), st)
    for k, v in st.items():
        print(f"{k:16} {v}")
    return 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["freeze", "verify-freeze", "record-run", "compare-runs", "mocks", "status"])
    ap.add_argument("--by")
    ap.add_argument("--reason")
    ap.add_argument("--approve-changes", action="store_true")
    ap.add_argument("--label", choices=["1", "2"])
    ap.add_argument("--approve", action="append")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    return {"freeze": cmd_freeze, "verify-freeze": cmd_verify, "record-run": cmd_record_run, "compare-runs": cmd_compare,
            "mocks": cmd_mocks, "status": cmd_status}[a.command](p, a)


if __name__ == "__main__":
    sys.exit(main())
