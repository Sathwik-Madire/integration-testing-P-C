#!/usr/bin/env python3
"""
c7_inventory.py -- Stage 1: snapshot and inventory a Camunda 7 solution.

    python .claude/skills/c7-assessment/scripts/c7_inventory.py --source <c7-project-dir | model file | models dir>
                                 [--name "<solution name>"] [--target 8.9]
                                 [--workspace .] [--force-refresh]

Creates <workspace>/<slug>/ with:
  c7-source/                                read-only snapshot of the input
  migration/<slug>-c7-inventory.json        inventory graph (immutable after Stage 1 approval)
  migration/<slug>-migration-bindings.json  empty bindings (only if absent)

Prints `SLUG=<slug>` on success. Exit 0 = written or unchanged, 1 = error.
"""
from __future__ import annotations

import argparse
import re
import shutil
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

from lxml import etree  # noqa: E402
from c7c8.common import parse_safe  # noqa: E402

from c7c8.common import (BPMN_SUFFIXES, DEFAULT_TARGET, DMN_SUFFIXES, SUPPORTED_TARGETS, long_path, SCHEMA_VERSION, SKIP_DIRS, TOOL_VERSION, NS, Project, is_generic_name,  # noqa: E402
                         iter_files, normalize_target, now_iso, q, read_json, sha256_file, slugify, write_json)
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402
from c7c8.inventory import InventoryBuilder  # noqa: E402
from c7c8.preflight import git_state  # noqa: E402
from c7c8.schema import validate  # noqa: E402

MAX_COPY_BYTES = 5 * 1024 * 1024
COPY_SUFFIXES = {".bpmn", ".xml", ".dmn", ".cmmn", ".form", ".html", ".htm", ".js", ".java", ".groovy", ".kt",
                 ".yaml", ".yml", ".properties", ".gradle", ".kts", ".json", ".md", ".feature", ".sql"}


def detect_name(source: Path) -> str | None:
    """Solution name from the build file, else from the single executable process."""
    root = source if source.is_dir() else source.parent
    pom = root / "pom.xml"
    if source.is_dir() and pom.is_file():
        text = pom.read_text(encoding="utf-8", errors="replace")
        text = re.sub(r"<parent>.*?</parent>", "", text, flags=re.S)
        text = re.sub(r"<dependencies>.*?</dependencies>|<build>.*?</build>|<dependencyManagement>.*?</dependencyManagement>",
                      "", text, flags=re.S)
        for tag in ("name", "artifactId"):
            m = re.search(rf"<{tag}>\s*([^<$]+?)\s*</{tag}>", text)
            if m and not is_generic_name(m.group(1)):
                return m.group(1)
    executable, called = [], set()
    for f in iter_files(source):
        if f.name.lower().endswith(BPMN_SUFFIXES):
            try:
                tree = parse_safe(f)
            except etree.XMLSyntaxError:
                continue
            for p in tree.getroot().iter(q("bpmn", "process")):
                if p.get("isExecutable") == "true":
                    executable.append((p.get("id"), p.get("name") or p.get("id")))
            called |= {c.get("calledElement") for c in tree.getroot().iter(q("bpmn", "callActivity"))}
    # several processes: prefer the top-level one (not called by any call activity)
    roots = [name for pid, name in executable if pid not in called]
    return (roots or [name for _, name in executable] or [None])[0]


def snapshot(source: Path, dest: Path) -> list[Path]:
    source, dest = long_path(source), long_path(dest)  # deep repositories exceed 260 characters on Windows
    copied = []
    if source.is_file():
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, dest / source.name)
        return [dest / source.name]
    for f in iter_files(source):
        if f.suffix.lower() not in COPY_SUFFIXES and f.name not in ("pom.xml", "build.gradle", "build.gradle.kts"):
            continue
        if f.stat().st_size > MAX_COPY_BYTES:
            continue
        rel = f.relative_to(source)
        if any(part in SKIP_DIRS for part in rel.parts):
            continue
        out = dest / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, out)
        copied.append(out)
    return copied


def source_hashes(source: Path) -> dict[str, str]:
    source = long_path(source)
    base = source if source.is_dir() else source.parent
    out = {}
    for f in iter_files(source):
        if f.suffix.lower() in COPY_SUFFIXES or f.name in ("pom.xml", "build.gradle", "build.gradle.kts"):
            if f.stat().st_size <= MAX_COPY_BYTES:
                out[f.relative_to(base).as_posix()] = sha256_file(f)
    return out


def empty_bindings(slug: str, name: str, target: str, inventory_version: int) -> dict:
    return {
        "meta": {"schemaVersion": SCHEMA_VERSION, "slug": slug, "projectName": name, "inventoryVersion": inventory_version,
                 "target": target, "lastModified": now_iso()},
        "elementMappings": [], "findingResolutions": [], "jobTypeBindings": [], "formBindings": [],
        "decisionBindings": [], "testScenarios": [], "openItems": [], "capabilityOverrides": {},
    }


def summarize(inv: dict) -> dict:
    by_type, by_sev, by_cat = {}, {}, {}
    for n in inv["nodes"]:
        by_type[n["type"]] = by_type.get(n["type"], 0) + 1
    for f in inv["findings"]:
        by_sev[f["severity"]] = by_sev.get(f["severity"], 0) + 1
        by_cat[f["category"]] = by_cat.get(f["category"], 0) + 1
    elements = [n for n in inv["nodes"] if n["type"] == "element" and n.get("bpmnType") != "sequenceFlow"]
    return {"nodeCounts": by_type, "findingsBySeverity": by_sev, "findingsByCategory": by_cat,
            "processes": [n["processId"] for n in inv["nodes"] if n["type"] == "process"],
            "executableProcesses": [n["processId"] for n in inv["nodes"] if n["type"] == "process" and n.get("isExecutable")],
            "flowElementCount": len(elements),
            "jobTypes": sorted({n["jobType"] for n in elements if n.get("jobType")})}


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser(description="Snapshot and inventory a Camunda 7 solution.")
    ap.add_argument("--source", required=True, help="C7 project directory, a model file, or a directory of models")
    ap.add_argument("--name", help="Human solution name (default: from pom.xml or the executable process)")
    ap.add_argument("--target", default=None, help=f"Camunda 8 target version: {', '.join(SUPPORTED_TARGETS)} (default: {DEFAULT_TARGET})")
    ap.add_argument("--workspace", default=pp.PROJECTS_DIR, help=f"Directory in which <slug>/ is created (default: {pp.PROJECTS_DIR})")
    ap.add_argument("--force-refresh", action="store_true", help="Re-snapshot and re-inventory even if the input changed")
    ap.add_argument("--allow-dirty", action="store_true", help="Inventory a git source with uncommitted changes")
    args = ap.parse_args()

    target = normalize_target(args.target)
    source = Path(args.source).resolve()
    if not source.exists():
        print(f"ERROR: source not found: {source}", file=sys.stderr)
        return 1
    if not any(f.name.lower().endswith((*BPMN_SUFFIXES, *DMN_SUFFIXES)) for f in iter_files(source)):
        print(f"ERROR: no BPMN or DMN model found in {source}; there is nothing to migrate. Point --source at the Camunda 7 project or at its models.", file=sys.stderr)
        return 1
    git = git_state(source)
    if git.get("error"):
        print(f"ERROR: git cannot read the source repository: {git['error']}", file=sys.stderr)
        return 1
    if not git["isRepo"]:
        print("NOTE: source is not a git repository; no git baseline recorded.")
    elif git["dirty"] and not args.allow_dirty:
        print("ERROR: the source has uncommitted changes (dirty working tree); commit/stash them or pass --allow-dirty:\n"
              + git["porcelain"], file=sys.stderr)
        return 1
    name = (args.name or detect_name(source) or "").strip()
    if not name or is_generic_name(name):
        print(f"ERROR: could not derive a meaningful solution name (got '{name}'). Pass --name \"<solution name>\".", file=sys.stderr)
        return 1
    slug = slugify(name)
    if not slug:
        print(f"ERROR: name '{name}' yields an empty slug; pass --name", file=sys.stderr)
        return 1
    project = Project(Path(args.workspace).resolve() / slug)
    if source == project.root or project.root in source.parents:
        print("ERROR: the source must not be inside the migration project directory", file=sys.stderr)
        return 1

    if project.inventory.is_file():
        old = read_json(project.inventory, "inventory")
        if old.get("meta", {}).get("target") != target and not args.force_refresh:
            print(f"ERROR: {project.inventory} was made for target {old.get('meta', {}).get('target')}, not {target}. The findings depend on the target; "
                  "re-run with --force-refresh to rebuild it for the new target and mark downstream stages stale.", file=sys.stderr)
            return 1
        if old.get("meta", {}).get("inputHashes") == source_hashes(source) and not args.force_refresh:
            print(f"UNCHANGED: {project.inventory} matches the input. Use --force-refresh to rebuild.")
            print(f"SLUG={slug}")
            return 0
        if not args.force_refresh:
            print(f"ERROR: {project.inventory} exists and the C7 input changed. The inventory is immutable after Stage 1 "
                  "approval; re-run with --force-refresh and mark downstream stages stale.", file=sys.stderr)
            return 1
        inventory_version = old.get("meta", {}).get("inventoryVersion", 1) + 1
        shutil.rmtree(project.snapshot, ignore_errors=True)
    else:
        inventory_version = 1

    project.root.mkdir(parents=True, exist_ok=True)
    snapshot(source, project.snapshot)
    builder = InventoryBuilder(project.snapshot, project.root, target, source_root=source).scan()
    inv = {
        "meta": {"schemaVersion": SCHEMA_VERSION, "slug": slug, "projectName": name, "inventoryVersion": inventory_version,
                 "sourceRoot": str(source), "snapshotRoot": project.snapshot.relative_to(project.root).as_posix(),
                 "target": target, "createdAt": now_iso(), "toolVersion": TOOL_VERSION,
                 "sources": builder.sources, "inputHashes": source_hashes(source), "git": git},
        "nodes": builder.nodes,
        "edges": builder.edges,
        "findings": builder.findings.items,
        "capabilityFlags": dict(sorted(builder.flags.items())),
    }
    inv["summary"] = summarize(inv)
    errors = validate(inv, "inventory")
    if errors:
        print("ERROR: inventory failed schema validation:\n  " + "\n  ".join(errors[:20]), file=sys.stderr)
        return 1
    write_json(project.inventory, inv)
    if not project.bindings.is_file():
        write_json(project.bindings, empty_bindings(slug, name, target, inventory_version))
    else:
        b = read_json(project.bindings, "bindings")
        b["meta"]["inventoryVersion"] = inventory_version
        b["meta"]["target"] = target
        b["meta"]["lastModified"] = now_iso()
        write_json(project.bindings, b)

    s = inv["summary"]
    print(f"Inventory for '{name}' (target {target}) written to {project.inventory}")
    print(f"  processes: {', '.join(s['processes']) or '-'} | flow elements: {s['flowElementCount']} | job types: {len(s['jobTypes'])}")
    print(f"  nodes: {s['nodeCounts']}")
    print(f"  findings: {s['findingsBySeverity']}")
    print(f"  capabilities: {', '.join(k for k, v in inv['capabilityFlags'].items() if v)}")
    print(f"SLUG={slug}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
