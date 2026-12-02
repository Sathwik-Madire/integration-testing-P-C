#!/usr/bin/env python3
"""Extract an integration-relevant inventory from a Pega RAP / product-rule export.

A RAP (Rule-Admin-Product) archive is a ZIP holding <name>_rules.jar and
<name>_schema.jar. The rules jar carries META-INF/contents.txt, a plain-text
index of every exported instance (one key per line). The instance bodies
(instances_*.bin) are an undocumented binary stream and are NOT decoded here,
so this tool yields *names, classes, rulesets and timestamps only*. Rule
settings (cron, URLs, roles...) must be supplied separately; see
references/rap-format-and-limits.md.

Usage:
  extract_rap_inventory.py INPUT [--out FILE|-] [--include-history] [--summary]

INPUT may be: the RAP .zip, a *_rules.jar, or a directory already extracted.
Output: JSON on stdout (or --out file). Progress/warnings go to stderr.

Exit codes: 0 ok | 2 bad arguments or input not found | 3 no contents.txt found
Standard library only. Python 3.9+.
"""
import argparse
import io
import json
import os
import re
import sys
import zipfile
from collections import Counter

CONTENTS = "META-INF/contents.txt"
TS_RE = re.compile(r"\s+#(\d{8}T\d{6}\.\d{3} GMT)$")


def eprint(*a):
    print(*a, file=sys.stderr)


def read_zip_member(zf, suffix):
    for n in zf.namelist():
        if n.endswith(suffix):
            return zf.read(n)
    return None


def load_sources(path):
    """Return (contents_text, application_jsons, manifest_dict)."""
    manifest, apps, contents = {}, [], None

    def from_rules_zip(zf):
        nonlocal contents
        raw = zf.read(CONTENTS) if CONTENTS in zf.namelist() else None
        if raw is not None:
            contents = raw.decode("utf-8", "replace")
        for n in zf.namelist():
            if n.startswith("META-INF/applications/") and n.endswith(".json"):
                try:
                    apps.append(json.loads(zf.read(n).decode("utf-8", "replace")))
                except ValueError:
                    eprint(f"warn: could not parse {n}")

    def parse_manifest(raw):
        for line in raw.decode("utf-8", "replace").splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                manifest.setdefault(k.strip(), v.strip())

    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in files:
                p = os.path.join(root, f)
                if f.lower().endswith("_rules.jar"):
                    with zipfile.ZipFile(p) as zf:
                        from_rules_zip(zf)
                elif f == "MANIFEST.MF" and root.endswith("META-INF") and not manifest:
                    parse_manifest(open(p, "rb").read())
                elif f == "contents.txt" and contents is None:
                    contents = open(p, encoding="utf-8", errors="replace").read()
        return contents, apps, manifest

    with zipfile.ZipFile(path) as outer:
        names = outer.namelist()
        if CONTENTS in names:  # the input is itself a rules jar
            from_rules_zip(outer)
        for n in names:
            if n.lower().endswith("_rules.jar"):
                with zipfile.ZipFile(io.BytesIO(outer.read(n))) as inner:
                    from_rules_zip(inner)
        if "META-INF/MANIFEST.MF" in names:
            parse_manifest(outer.read("META-INF/MANIFEST.MF"))
    return contents, apps, manifest


def parse_contents(text, include_history):
    rows, skipped = [], Counter()
    lines = text.splitlines()
    for line in lines[1:]:  # first line is the column header
        if not line.strip():
            continue
        parts = line.split("*")
        key = parts[0]
        cls, _, rest = key.partition(" ")
        if cls.startswith("HISTORY-") and not include_history:
            skipped["HISTORY-*"] += 1
            continue
        m = TS_RE.search(rest)
        timestamp = m.group(1) if m else ""
        name = TS_RE.sub("", rest)
        rs_ver = parts[1] if len(parts) > 1 else ""
        ruleset, _, version = rs_ver.partition(":")
        rows.append({
            "class": cls,
            "name": name,
            "ruleset": ruleset,
            "version": version,
            "availability": parts[2] if len(parts) > 2 else "",
            "updated": parts[3] if len(parts) > 3 else "",
            "owning_file": parts[4] if len(parts) > 4 else "",
            "rule_timestamp": timestamp,
            "kind": "rule" if timestamp else "data",
        })
    return rows, skipped


def app_summary(apps):
    out = []
    for a in apps:
        out.append({
            "name": a.get("pyRuleName") or a.get("pxInsName"),
            "label": a.get("pyLabel"),
            "ruleset": a.get("pyRuleSet"),
            "version": a.get("pyProductVersion"),
            "description": a.get("pyDescription"),
            "ruleset_list": a.get("pyRuleSetList", []),
            "built_on": [d.get("pyAppName") for d in a.get("pyDependsOnList", []) if isinstance(d, dict)],
            "class_of_app": {k: a.get(k) for k in ("pyDataClassOfApp", "pyIntClassOfApp", "pyLinkClassOfApp") if a.get(k)},
            "work_types": [w.get("pyWorkTypeImplementationClassName") for w in a.get("pyWorkMetaData", []) if isinstance(w, dict)],
        })
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog="Exit codes: 0 ok, 2 bad input, 3 no contents.txt found.")
    ap.add_argument("input", help="RAP .zip, *_rules.jar, or extracted directory")
    ap.add_argument("--out", default="-", help="output file, or '-' for stdout (default)")
    ap.add_argument("--include-history", action="store_true",
                    help="keep HISTORY-* audit rows (usually ~85%% of the index; off by default)")
    ap.add_argument("--summary", action="store_true",
                    help="emit only counts and application metadata, no instance list")
    args = ap.parse_args(argv)

    if not os.path.exists(args.input):
        eprint(f"error: input not found: {args.input}")
        return 2
    try:
        contents, apps, manifest = load_sources(args.input)
    except zipfile.BadZipFile:
        eprint("error: input is not a valid zip/jar; pass the RAP .zip, a *_rules.jar, or an extracted directory")
        return 2
    if not contents:
        eprint(f"error: {CONTENTS} not found. Is this a Pega product-rule (RAP) export? "
               "Expected <name>_rules.jar inside the zip.")
        return 3

    rows, skipped = parse_contents(contents, args.include_history)
    result = {
        "schema": "pega-rap-inventory/1",
        "source": {
            "file": os.path.basename(os.path.normpath(args.input)),
            "artifact": manifest.get("ArtifactName"),
            "artifact_version": manifest.get("ArtifactVersion"),
            "archive_type": manifest.get("Pega-Archive-Type"),
            "engine_version": manifest.get("Engine-Version") or manifest.get("PRPC-Engine"),
            "declared_instance_count": manifest.get("Instance-Count"),
            "export_date": manifest.get("Export-Date"),
        },
        "applications": app_summary(apps),
        "counts_by_class": dict(Counter(r["class"] for r in rows).most_common()),
        "counts_by_ruleset": dict(Counter(r["ruleset"] for r in rows).most_common()),
        "skipped": dict(skipped),
        "note": "Names and classes only. Instance bodies are binary and not decoded.",
    }
    if not args.summary:
        result["instances"] = rows
    text = json.dumps(result, indent=2, ensure_ascii=False)
    if args.out == "-":
        print(text)
    else:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        eprint(f"wrote {args.out}: {len(rows)} instances ({sum(skipped.values())} history rows skipped)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
