#!/usr/bin/env python3
"""
change_summary.py -- what changed between the C7 input and the C8 output, by asset type (no git needed).

    python .claude/skills/c7-outcome-report/scripts/change_summary.py --project projects/<slug> [--json]

Compares projects/<slug>/c7-source (the read-only snapshot) with the C8 output: app/ (code, tests, configuration), resources/ (models, forms).
Counts files and lines added/deleted per asset type: Code | BPMN/DMN/forms | Other. A C7 file is matched to its C8 counterpart by its path
under app/ (code) or by process/decision id (models). Unmatched C8 files count as additions, unmatched C7 files as deletions. Binary files are listed apart.
Writes migration/<slug>-change-summary.json.
"""
from __future__ import annotations

import argparse
import difflib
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
from c7c8.common import BPMN_SUFFIXES, DMN_SUFFIXES, Project, configure_stdio, now_iso, write_json  # noqa: E402

MODEL_EXT = BPMN_SUFFIXES + DMN_SUFFIXES + (".form",)
CODE_EXT = (".java", ".kt", ".groovy", ".xml", ".yaml", ".yml", ".properties", ".sh", ".bat", ".gradle", ".kts")


def kind(path: str) -> str:
    low = path.lower()
    if low.endswith(MODEL_EXT):
        return "BPMN/DMN/forms"
    if low.endswith(CODE_EXT):
        return "Code"
    return "Other"


def read(path: Path):
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except (UnicodeDecodeError, OSError):
        return None


def diff_counts(old: list[str] | None, new: list[str] | None) -> tuple[int, int]:
    old, new = old or [], new or []
    add = dele = 0
    for line in difflib.unified_diff(old, new, lineterm="", n=0):
        if line.startswith("+") and not line.startswith("+++"):
            add += 1
        elif line.startswith("-") and not line.startswith("---"):
            dele += 1
    return add, dele


def summarize(p: Project) -> dict:
    snap = p.snapshot
    old_files = {f.relative_to(snap).as_posix(): f for f in snap.rglob("*") if f.is_file()} if snap.is_dir() else {}
    pairs: list[tuple[str, Path | None, Path | None]] = []
    used_old: set[str] = set()
    # code and config under app/: same path under app/ as in the snapshot
    app_files = {f.relative_to(p.app).as_posix(): f for f in p.app.rglob("*") if f.is_file() and "target" not in f.relative_to(p.app).parts} if p.app.is_dir() else {}
    for rel, f in app_files.items():
        o = old_files.get(rel)
        if o:
            used_old.add(rel)
        pairs.append((f"app/{rel}", o, f))
    # models: by file stem of the C7 model (converted names keep the id) else unmatched
    new_models = sorted(f for f in p.resources.glob("*") if f.is_file()) if p.resources.is_dir() else []
    old_models = {Path(r).stem: (r, f) for r, f in old_files.items() if r.lower().endswith(MODEL_EXT)}
    for f in new_models:
        hit = old_models.get(f.stem)
        if hit:
            used_old.add(hit[0])
        pairs.append((f"resources/{f.name}", hit[1] if hit else None, f))
    for rel, o in old_files.items():
        if rel not in used_old and not any(rel.endswith(s) for s in (".class",)):
            pairs.append((rel, o, None))
    rows = {k: {"files": 0, "additions": 0, "deletions": 0} for k in ("Code", "BPMN/DMN/forms", "Other")}
    binary = []
    for name, o, n in pairs:
        ro, rn = (read(o) if o else None), (read(n) if n else None)
        if (o and ro is None) or (n and rn is None):
            binary.append(name)
            continue
        add, dele = diff_counts(ro, rn)
        if add or dele or (o is None) != (n is None):
            r = rows[kind(name)]
            r["files"] += 1
            r["additions"] += add
            r["deletions"] += dele
    for r in rows.values():
        r["total"] = r["additions"] + r["deletions"]
    total = {k: sum(r[k] for r in rows.values()) for k in ("files", "additions", "deletions", "total")}
    note = None if p.app.is_dir() else "app/ does not exist yet (code stages not run): every C7 code file counts as a deletion until the C8 app is written"
    return {"generatedAt": now_iso(), "basis": "snapshot c7-source vs app/ and resources/ (not git)", "note": note, "rows": rows, "total": total, "binary": sorted(binary)}


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    s = summarize(p)
    write_json(p.migration / f"{p.slug}-change-summary.json", s)
    print("| Asset type | Files changed | Line additions | Line deletions | Total changed lines |\n|---|---:|---:|---:|---:|")
    for k, r in s["rows"].items():
        print(f"| {k} | {r['files']} | {r['additions']} | {r['deletions']} | {r['total']} |")
    t = s["total"]
    print(f"| Total | {t['files']} | {t['additions']} | {t['deletions']} | {t['total']} |")
    if s.get("note"):
        print("note:", s["note"])
    if s["binary"]:
        print("binary files (no line counts):", ", ".join(s["binary"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
