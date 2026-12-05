#!/usr/bin/env python3
"""
class_bindings.py -- give every C7 Java class that is NOT a worker an explicit disposition.

    python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project projects/<slug> [--sync]
    python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project projects/<slug> --set <fqcn> <ported|retired|manual|pending> [--target <path-or-fqcn>] [--reason <text>]

Workers are tracked by bindings jobTypeBindings[]; every other main-source class (controllers, services,
engine clients) is tracked in bindings classBindings[] = {c7Class, roles, disposition, target, reason}.
  ported   target required: a path under <ws>/app/src (or a fqcn mapping to a file there) that exists
  retired  non-empty reason
  manual   non-empty reason; an open item (OI-class-<fqcn>) is added to openItems[]
  pending  not decided yet; the readiness row `class_dispositions` fails while any remain
--sync adds missing entries (never overwrites), auto-retires process-application-only classes, and reports
entries whose class left the inventory. Exit 0 for sync/list; 1 only for an invalid --set.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path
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
from c7c8.common import Project, configure_stdio, now_iso, read_json, write_json  # noqa: E402

DISPOSITIONS = ("pending", "ported", "retired", "manual")
APP_RETIRED_REASON = "replaced by generated Application.java"


def _load(path: Path):
    try:
        data = read_json(path)
    except (Exception, SystemExit):  # noqa: BLE001 - read_json exits on missing files; callers report
        return None
    return data if isinstance(data, dict) else None


def java_classes(inv: dict) -> dict[str, list[str]]:
    """fqcn -> roles for main-source Java classes (test sources excluded)."""
    out: dict[str, list[str]] = {}
    for n in inv.get("nodes", []):
        if n.get("type") != "javaClass" or not n.get("fqcn"):
            continue
        f = str(n.get("file", "")).replace("\\", "/")
        if "/src/test/" in f or f.startswith("src/test/"):
            continue
        out[n["fqcn"]] = list(n.get("roles", []))
    return out


def worker_covered(inv: dict, bindings: dict) -> set[str]:
    """Classes implemented by a worker: referenced by a jobTypeBindings entry (fqcn, `${bean}`, topic) or wired
    to one of its BPMN elements by an implemented-by / listens-on edge."""
    jts = [j for j in bindings.get("jobTypeBindings", []) if isinstance(j, dict)]
    refs = {str(j.get("c7Reference")) for j in jts if j.get("c7Reference")}
    refs |= {str(j.get("c7Implementation")) for j in jts if j.get("c7Implementation")}
    elements = {str(e) for j in jts for e in j.get("elements", [])}
    nodes = {n.get("fqcn"): n for n in inv.get("nodes", []) if n.get("type") == "javaClass"}
    covered: set[str] = set()
    for fqcn, n in nodes.items():
        bean = n.get("beanName")
        if fqcn in refs or (bean and ("${%s}" % bean in refs or bean in refs)):
            covered.add(fqcn)
        elif any(t in refs for t in n.get("topics", [])):
            covered.add(fqcn)
    for e in inv.get("edges", []):
        if e.get("rel") not in ("implemented-by", "listens-on") or not str(e.get("to", "")).startswith("java:"):
            continue
        src = str(e.get("from", ""))
        local = src.split("/", 1)[1] if src.startswith("el:") and "/" in src else src.split(":", 1)[-1]
        fq = str(e["to"])[5:]
        if (local in elements or (src.startswith("topic:") and local in refs)) and fq in nodes:
            covered.add(fq)
    return covered


def sync(inv: dict, bindings: dict) -> dict:
    classes = java_classes(inv)
    covered = worker_covered(inv, bindings)
    entries = bindings.setdefault("classBindings", [])
    have = {e.get("c7Class") for e in entries if isinstance(e, dict)}
    added = []
    for fqcn, roles in sorted(classes.items()):
        if fqcn in covered or fqcn in have:
            continue
        auto = roles == ["process-application"]
        entries.append({"c7Class": fqcn, "roles": roles, "disposition": "retired" if auto else "pending",
                        "target": None, "reason": APP_RETIRED_REASON if auto else ""})
        added.append(fqcn)
    gone = sorted(c for c in have if c not in classes)
    return {"added": added, "gone": gone}


def _target_exists(ws: Path, target: str) -> bool:
    src = ws / "app" / "src"
    p = Path(target)
    cand = p if p.is_absolute() else ws / target
    try:
        if cand.is_file() and src.resolve() in cand.resolve().parents:
            return True
    except OSError:
        return False
    if "/" not in target and "\\" not in target and not target.endswith(".java"):
        rel = target.replace(".", "/") + ".java"
        return any(src.rglob(rel)) if src.is_dir() else False
    return False


def set_disposition(ws: Path, bindings: dict, fqcn: str, disp: str, target: str | None, reason: str | None) -> str | None:
    """Apply one disposition; return an error message, or None on success."""
    entry = next((e for e in bindings.get("classBindings", []) if e.get("c7Class") == fqcn), None)
    if entry is None:
        return f"{fqcn} is not in classBindings[]; run --sync first (or the class is covered by a worker)"
    if disp not in DISPOSITIONS:
        return f"unknown disposition {disp!r}; valid: {', '.join(DISPOSITIONS)}"
    if disp == "ported":
        if not target:
            return "ported requires --target <path under app/src or fqcn>"
        if not _target_exists(ws, target):
            return f"ported target {target!r} does not exist under {ws / 'app' / 'src'}"
    if disp in ("retired", "manual") and not (reason or "").strip():
        return f"{disp} requires a non-empty --reason"
    entry.update({"disposition": disp, "target": target if disp == "ported" else None,
                  "reason": (reason or "").strip()})
    if disp == "manual":
        items = bindings.setdefault("openItems", [])
        oid = f"OI-class-{fqcn}"
        if not any(o.get("id") == oid for o in items):
            items.append({"id": oid, "callSite": f"class {fqcn}", "question": entry["reason"], "status": "open"})
    return None


def _table(bindings: dict) -> None:
    rows = bindings.get("classBindings", [])
    print(f"{'disposition':<11} {'class':<60} {'roles':<30} target/reason")
    for e in rows:
        print(f"{e.get('disposition', ''):<11} {e.get('c7Class', ''):<60} {','.join(e.get('roles', [])):<30} "
              f"{e.get('target') or e.get('reason') or ''}")
    print(f"pending: {sum(1 for e in rows if e.get('disposition') == 'pending')}")


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("--sync", action="store_true")
    ap.add_argument("--set", nargs=2, metavar=("FQCN", "DISPOSITION"))
    ap.add_argument("--target")
    ap.add_argument("--reason")
    args = ap.parse_args(argv)
    project = Project(Path(args.project))
    bindings = _load(project.bindings)
    if bindings is None:
        print(f"bindings file missing or unreadable: {project.bindings}")
        return 1 if args.set else 0
    if args.sync or not args.set:
        inv = _load(project.inventory)
        if inv is None:
            print(f"inventory missing or unreadable: {project.inventory}")
            return 0
        if args.sync:
            res = sync(inv, bindings)
            for c in res["added"]:
                print(f"added: {c}")
            for c in res["gone"]:
                print(f"not in inventory any more (left in place): {c}")
            bindings.setdefault("meta", {})["lastModified"] = now_iso()
            write_json(project.bindings, bindings)
    if args.set:
        err = set_disposition(project.root, bindings, args.set[0], args.set[1], args.target, args.reason)
        if err:
            print(f"ERROR: {err}")
            return 1
        bindings.setdefault("meta", {})["lastModified"] = now_iso()
        write_json(project.bindings, bindings)
    _table(bindings)
    return 0


if __name__ == "__main__":
    sys.exit(main())
