#!/usr/bin/env python3
"""
run_checks.py -- record every READY-gate check through evidence.record, in dependency order.

    python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project projects/<slug> [--skip cpt,runtime]

Order: quality_gate, bpmnlint, parity, code_gate, dead_code, cpt, runtime. Each command is run by
`evidence.record` (never hand-written), except code_gate, which records its own sub-evidence and
aggregate. A skipped (or unavailable) check records nothing and so stays `missing` => NOT READY.
bpmnlint is `migration_quality_gate.py --lint` (needs npx); cpt is `mvn -q test` in <ws>/app (Maven
via ORKEST_MVN, PATH or .tools/maven, shared with code_gate); runtime needs a live cluster and app.
Exit 1 if any recorded check failed.
"""
from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
from c7c8 import evidence  # noqa: E402
from c7c8.common import Project, require_project  # noqa: E402
from c7c8.official import java_major  # noqa: E402
from code_gate import find_mvn  # noqa: E402

TOOLS = Path(__file__).resolve().parent
PY = sys.executable
ORDER = ("quality_gate", "bpmnlint", "parity", "code_gate", "dead_code", "cpt", "runtime")


def cluster_ready(project: Project) -> dict:
    """The process tests and the runtime check run against the local Camunda 8 Run cluster (no container is started).

    {"ok": True} when the app's test profile points CPT at a local cluster and that cluster answers, else {"ok": False, "reason": ...}.
    The profile is app/src/test/resources/application-cpt.yaml with `runtime-mode: remote` and a `rest-address` default.
    """
    profile = project.app / "src" / "test" / "resources" / "application-cpt.yaml"
    if not profile.is_file():
        return {"ok": False, "reason": "app/src/test/resources/application-cpt.yaml is missing (write it from .claude/skills/c8-worker-app/references/application-cpt-template.yaml)"}
    text = profile.read_text(encoding="utf-8")
    m = re.search(r"rest-address:\s*\$\{[A-Z_]+:(http://(?:localhost|127\.0\.0\.1)[^}]*)\}", text)
    if "runtime-mode: remote" not in text or not m:
        return {"ok": False, "reason": "application-cpt.yaml must set runtime-mode: remote and a local rest-address default"}
    address = m.group(1).rstrip("/")
    try:
        with urllib.request.urlopen(address + "/v2/topology", timeout=5) as r:
            if r.status == 200:
                return {"ok": True}
    except OSError:
        pass
    return {"ok": False, "reason": f"the local Camunda 8 Run cluster does not answer at {address}; start it (skill start) and run this again"}


def run_code_gate(project: Project) -> int:
    """code_gate.py records code_gate_compile/package/run and the aggregate itself."""
    return subprocess.run([PY, str(_SKILLS / "c7-delegate-to-worker" / "scripts" / "code_gate.py"), "--project", str(project.root)]).returncode


def main(argv: list[str] | None = None) -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("--skip", default="", help="comma-separated check ids to skip (they stay missing)")
    args = ap.parse_args(argv)
    project = require_project(Project(Path(args.project)), need_inventory=False)
    skip = {s.strip() for s in args.skip.split(",") if s.strip()}
    unknown = skip - set(ORDER)
    if unknown:
        ap.error(f"unknown check id(s): {sorted(unknown)}; valid: {', '.join(ORDER)}")
    ws = str(project.root)
    failed: list[str] = []
    # keep classBindings[] current; the readiness row class_dispositions is the gate, nothing is recorded here
    cb = subprocess.run([PY, str(_SKILLS / "c7-api-to-camundaclient" / "scripts" / "class_bindings.py"), "--project", ws, "--sync"], capture_output=True, text=True)
    print(f"class_bindings: {cb.stdout.strip().splitlines()[-1] if cb.stdout.strip() else 'no output'}")

    def rec(cid: str, argv_: list[str], cwd: Path | None = None) -> None:
        ev = evidence.record(project, cid, argv_, cwd=cwd)
        print(f"{cid}: exit {ev['exitCode']}")
        if ev["exitCode"] != 0:
            failed.append(cid)

    cluster: dict | None = None
    for cid in ORDER:
        if cid in skip:
            print(f"{cid}: skipped; stays missing, so the gate will say NOT READY")
            continue
        if cid in ("cpt", "runtime"):
            if cluster is None:  # preflight once: Java for Maven/CPT, and the local cluster the tests run against
                java = java_major()
                print(f"preflight: java {java if java else 'not found'}" + ("" if java and java >= 21 else " (Java 21 is required)"))
                cluster = cluster_ready(project)
            if not cluster["ok"]:
                print(f"cluster not ready: {cluster['reason']}; nothing recorded for {cid}, so the gate will say NOT READY")
                continue
        if cid == "quality_gate":
            rec(cid, [PY, str(_SKILLS / "c7-bpmn-conversion" / "scripts" / "migration_quality_gate.py"), "--project", ws])
        elif cid == "bpmnlint":
            if not shutil.which("npx"):
                print("bpmnlint: npx not found; nothing recorded, so the gate will say NOT READY")
                continue
            rec(cid, [PY, str(_SKILLS / "c7-bpmn-conversion" / "scripts" / "migration_quality_gate.py"), "--project", ws, "--lint"])
        elif cid == "parity":
            rec(cid, [PY, str(_SKILLS / "migrate-pipeline" / "scripts" / "migration_check.py"), "--project", ws, "--no-evidence"])
        elif cid == "code_gate":
            rc = run_code_gate(project)
            print(f"code_gate: exit {rc}")
            if rc != 0:
                failed.append(cid)
        elif cid == "dead_code":
            rec(cid, [PY, str(_SKILLS / "c7-delegate-to-worker" / "scripts" / "dead_code.py"), "--project", ws])
        elif cid == "cpt":
            mvn = find_mvn()
            if not mvn:
                print("cpt: Maven not found (ORKEST_MVN, PATH, .tools/maven); nothing recorded")
                continue
            rec(cid, [mvn, "-q", "test"], cwd=project.app)
        elif cid == "runtime":
            cmd = [PY, str(_SKILLS / "migrate-pipeline" / "scripts" / "runtime_smoke.py"), "--project", ws, "--deploy", "--timeout", "120"]
            baseline = project.migration / f"{project.slug}-c7-baseline.json"
            if baseline.is_file():
                cmd += ["--baseline", str(baseline)]
            rec(cid, cmd)
    if failed:
        print("failed checks: " + ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
