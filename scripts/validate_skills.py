#!/usr/bin/env python3
"""Validate every skill under ./skills against the Agent Skills specification rules.

Checks: SKILL.md exists; frontmatter has name + description; name is 1-64 chars of
lowercase letters, digits and hyphens, no leading/trailing/double hyphen, and equals
the directory name; description is 1-1024 chars with no XML tags; compatibility <= 500
chars; body < 500 lines; every relative file mentioned in SKILL.md exists; reference
files > 100 lines have a Contents section; scripts are executable-parsable Python.
This is a local approximation of `skills-ref validate` (https://github.com/agentskills/agentskills).

Usage: validate_skills.py [SKILLS_DIR]      (default: ../skills relative to this file)
Exit codes: 0 all valid | 1 problems found | 2 directory not found
"""
import ast
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def frontmatter(text):
    m = re.match(r"---\n(.*?)\n---\n", text, re.S)
    if not m:
        return None, text
    fm, key = {}, None
    for line in m.group(1).splitlines():
        if re.match(r"^[A-Za-z_-]+:", line):
            key, _, val = line.partition(":")
            fm[key] = val.strip()
        elif key and line.startswith("  "):
            fm.setdefault("_nested_" + key, []).append(line.strip())
    return fm, text[m.end():]


def check(skill_dir):
    errs = []
    name = os.path.basename(skill_dir)
    p = os.path.join(skill_dir, "SKILL.md")
    if not os.path.isfile(p):
        return [f"{name}: SKILL.md missing"]
    text = open(p, encoding="utf-8").read()
    fm, body = frontmatter(text)
    if fm is None:
        return [f"{name}: no YAML frontmatter"]
    n, d = fm.get("name", ""), fm.get("description", "")
    if not 1 <= len(n) <= 64 or not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", n):
        errs.append(f"{name}: invalid name '{n}'")
    if n != name:
        errs.append(f"{name}: name '{n}' must match directory")
    if not 1 <= len(d) <= 1024:
        errs.append(f"{name}: description length {len(d)} not in 1-1024")
    if re.search(r"<[^>]+>", d):
        errs.append(f"{name}: description contains XML-like tags")
    if len(fm.get("compatibility", "")) > 500:
        errs.append(f"{name}: compatibility > 500 chars")
    if any(w in n for w in ("anthropic", "claude")):
        errs.append(f"{name}: reserved word in name")
    lines = body.count("\n")
    if lines >= 500:
        errs.append(f"{name}: body has {lines} lines (limit 500)")
    for rel in sorted(set(re.findall(r"`((?:scripts|references|assets)/[A-Za-z0-9_./-]+)`", body))):
        if not os.path.exists(os.path.join(skill_dir, rel.rstrip("."))):
            errs.append(f"{name}: SKILL.md references missing file {rel}")
    pkg_root = os.path.abspath(skill_dir)  # the package root is the nearest ancestor that holds tools/
    while pkg_root != os.path.dirname(pkg_root) and not os.path.isdir(os.path.join(pkg_root, "tools")):
        pkg_root = os.path.dirname(pkg_root)
    for rel in sorted(set(re.findall(r"`(tools/[A-Za-z0-9_./-]+\.(?:py|md))`", body))):
        if not os.path.exists(os.path.join(pkg_root, rel)):
            errs.append(f"{name}: SKILL.md references missing tool {rel} (looked in package root {pkg_root})")
    for sub in ("references",):
        d_ = os.path.join(skill_dir, sub)
        if os.path.isdir(d_):
            for f in os.listdir(d_):
                t = open(os.path.join(d_, f), encoding="utf-8").read()
                if t.count("\n") > 100 and "## Contents" not in t:
                    errs.append(f"{name}: references/{f} > 100 lines without a Contents section")
    sd = os.path.join(skill_dir, "scripts")
    if os.path.isdir(sd):
        for f in os.listdir(sd):
            if f.endswith(".py"):
                try:
                    ast.parse(open(os.path.join(sd, f), encoding="utf-8").read())
                except SyntaxError as e:
                    errs.append(f"{name}: scripts/{f} syntax error: {e}")
    return errs


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else os.path.normpath(os.path.join(HERE, "..", "skills"))
    if not os.path.isdir(root):
        print(f"error: directory not found: {root}", file=sys.stderr)
        return 2
    problems = []
    # skills live in skills/c7_24/, skills/c8_9/ (one Camunda version each) and skills/shared/ (both): <root>/<group>/<skill>/SKILL.md
    skills = sorted(os.path.join(g, d) for g in os.listdir(root) if os.path.isdir(os.path.join(root, g))
                    for d in os.listdir(os.path.join(root, g)) if os.path.isdir(os.path.join(root, g, d)))
    for s in skills:
        problems += check(os.path.join(root, s))
    for s in skills:
        name = os.path.basename(s)
        print(("FAIL " if any(p.startswith(name + ":") for p in problems) else "ok   ") + s.replace(os.sep, "/"))
    for p in problems:
        print("  - " + p)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
