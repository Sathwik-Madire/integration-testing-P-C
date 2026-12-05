#!/usr/bin/env python3
"""classify_files.py - inventory: artifact types present, Camunda line (7/8) and versions.

Plain: Looks at which kinds of files the project holds and which Camunda version it uses, so the right checks are chosen.

Usage: python3 classify_files.py <repo_dir> [inventory.json]
Use the result to decide which references/*-rules.md files to load and which rules are N/A.
"""
import json
import re
import sys
from pathlib import Path

from _common import SERVER_SUFFIXES, SKIPPED, cli, is_server_script, is_test, read, walk

KINDS = {".java": "java", ".kt": "java", ".bpmn": "bpmn", ".dmn": "dmn", ".form": "form"}
FRONTEND = {".ts", ".tsx", ".js", ".jsx", ".vue", ".svelte"}
DOCS = {".md", ".json", ".jsonl", ".txt", ".csv"}


def camunda_hints(text):
    hints = []
    for m in re.finditer(r"(org\.camunda\.bpm[\w.]*|io\.camunda[\w.]*|spring-zeebe[\w-]*|zeebe-client[\w-]*)", text):
        window = text[m.start():m.start() + 400]
        ver = re.search(r"<version>\s*([^<\s]+)\s*</version>|:(\d+\.\d+\.\d+)", window)
        v = (ver.group(1) or ver.group(2)) if ver else None
        if v and v.startswith("${"):
            prop = re.search(r"<%s>([^<]+)</%s>" % (re.escape(v[2:-1]), re.escape(v[2:-1])), text)
            v = prop.group(1) if prop else v
        hints.append({"line": "camunda7" if m.group(1).startswith("org.camunda.bpm") else "camunda8",
                      "artifact": m.group(1), "version": v})
    return hints


def classify(repo):
    repo = Path(repo)
    inv = {k: [] for k in ("java", "bpmn", "dmn", "form", "workers", "html", "frontend", "config", "build", "docker",
                           "tests", "docs")}
    inv["camunda"] = []
    for p in walk(repo, suffixes=set(KINDS) | FRONTEND | SERVER_SUFFIXES | DOCS | {".html", ".htm", ".yml", ".yaml", ".properties"},
                  names={"pom.xml", "build.gradle", "build.gradle.kts", "package.json", "go.mod", "requirements.txt",
                         "pyproject.toml"}, prefixes=("Dockerfile",)):
        rel = p.relative_to(repo).as_posix()
        if is_test(p, repo):
            inv["tests"].append(rel)
        elif p.suffix in KINDS:
            inv[KINDS[p.suffix]].append(rel)
        elif p.suffix in DOCS and p.name not in ("package.json", "package-lock.json", "tsconfig.json"):
            inv["docs"].append(rel)  # scanned by scan_config for secrets/internal data
        elif is_server_script(p, repo):
            inv["workers"].append(rel)
        elif p.suffix in FRONTEND:
            inv["frontend"].append(rel)
        elif p.suffix in (".html", ".htm"):
            inv["html"].append(rel)
        elif re.match(r"(application|bootstrap).*\.(ya?ml|properties)$", p.name) or "values" in p.name:
            inv["config"].append(rel)
        elif p.name in ("pom.xml", "build.gradle", "build.gradle.kts", "package.json", "go.mod", "requirements.txt",
                        "pyproject.toml"):
            inv["build"].append(rel)
            text = read(p)
            for h in camunda_hints(text):
                inv["camunda"].append(dict(h, file=rel))
        elif p.name.startswith("Dockerfile"):
            inv["docker"].append(rel)
    for rel in inv["bpmn"]:
        t = read(repo / rel)
        if "camunda.org/schema/zeebe" in t:
            inv["camunda"].append({"line": "camunda8", "artifact": "bpmn", "version": None, "file": rel})
        elif "camunda.org/schema/1.0/bpmn" in t:
            inv["camunda"].append({"line": "camunda7", "artifact": "bpmn", "version": None, "file": rel})
    lines = {h["line"] for h in inv["camunda"]}
    inv["camunda_line"] = "mixed" if len(lines) > 1 else (lines.pop() if lines else None)
    vers = [h["version"] for h in inv["camunda"] if h.get("version") and not h["version"].startswith("${")]
    inv["camunda_version"] = vers[0] if vers else None
    inv["skipped_files"] = [p for p, _ in SKIPPED]
    inv["skipped_detail"] = [{"file": p, "reason": why} for p, why in SKIPPED]
    inv["engines"] = ["camunda"] if inv["camunda"] else []
    inv["coverage_notes"] = coverage_notes(inv)
    return inv


def coverage_notes(inv):
    """Plain sentences for the engines this scan only partly covers; the summary prints them under 'What was not checked'."""
    notes = []
    if inv["workers"] and not inv["java"]:
        notes.append("Workers written in TypeScript, JavaScript, Python or Go are checked by pattern search only.")
    return notes


def main():
    repo, out = cli(sys.argv, "-")
    data = json.dumps(classify(repo), indent=2)
    if out == "-":
        print(data)
    else:
        Path(out).write_text(data, encoding="utf-8")
        print("classify_files: inventory -> %s" % out)


if __name__ == "__main__":
    main()
