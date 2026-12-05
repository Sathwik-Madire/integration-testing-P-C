#!/usr/bin/env python3
"""Turn a Pega RAP inventory into a Camunda migration plan.

Reads the JSON from extract_rap_inventory.py, matches every instance against
assets/mapping.json (longest class-prefix wins) and writes:
  migration-plan.json   machine-readable plan (one entry per in-scope instance)
  MIGRATION_PLAN.md     human-readable plan grouped by category
  details-needed.json   template listing the settings still needed per instance

Settings that the RAP index cannot supply (cron, URLs, roles...) can be merged
in with --details (see assets/rule-details.template.json); mapped entries then
carry them and the skills' generator scripts can consume them.

Usage:
  plan_camunda_migration.py INVENTORY.json --out-dir DIR [--target c8|c7]
        [--rulesets NAME[,NAME...]|all] [--details FILE] [--dry-run]

Default scope: the application's own ruleset and its '<name>Int' sibling.
Everything outside scope is still counted in the plan (never silently dropped).

Exit codes: 0 ok | 2 bad arguments / unreadable input | 4 mapping file problem
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import sys
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MAPPING = os.path.normpath(os.path.join(HERE, "..", "assets", "mapping.json"))
CATEGORIES = ["job-scheduler", "connector", "service", "access"]


def eprint(*a):
    print(*a, file=sys.stderr)


def load_json(path, what, code):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        eprint(f"error: cannot read {what} '{path}': {e}")
        sys.exit(code)


def best_match(cls, entries):
    best = None
    for e in entries:
        if cls.upper().startswith(e["match"]) and (best is None or len(e["match"]) > len(best["match"])):
            best = e
    return best


def default_scope(inv):
    """All rulesets of the application record (own + built-on layers); own rulesets for noisy classes."""
    scopes = set()
    for a in inv.get("applications", []):
        for x in a.get("ruleset_list", []):
            scopes.add(x.split(":")[0])
        rs = a.get("ruleset")
        if rs:
            scopes.update({rs, rs + "Int"})
    return scopes


def own_rulesets(inv):
    own = set()
    for a in inv.get("applications", []):
        if a.get("ruleset"):
            own.update({a["ruleset"], a["ruleset"] + "Int"})
    return own


def details_for(details, inst):
    if not details:
        return None
    for k in (f"{inst['class']} {inst['name']}", inst["name"]):
        if k in details:
            return details[k]
    return None


def build_plan(inv, mapping, target, scope, details, own=None):
    plan, unmapped, out_of_scope = [], Counter(), Counter()
    for inst in inv.get("instances", []):
        e = best_match(inst["class"], mapping["entries"])
        if e is None:
            unmapped[inst["class"]] += 1
            continue
        if scope is not None and inst["ruleset"] not in scope:
            out_of_scope[f"{e['category']}:{inst['ruleset']}"] += 1
            continue
        if own and inst["class"].upper().startswith("DATA-ADMIN-WORKBASKET") and inst["ruleset"] not in own:
            out_of_scope[f"{e['category']}:{inst['ruleset']} (framework workbaskets)"] += 1
            continue
        t = e[target]
        d = details_for(details, inst)
        plan.append({
            "pega_class": inst["class"],
            "pega_name": inst["name"],
            "ruleset": inst["ruleset"],
            "category": e["category"],
            "pega_meaning": e["pega"],
            "target": target,
            "camunda_primary": t["primary"],
            "camunda_alternatives": t.get("alternatives", []),
            "confidence": e["confidence"],
            "use_skill": "%s-%s" % (e["skill"], {"c8": "c8-9", "c7": "c7-24"}[target]),
            "details_needed": e["details_needed"],
            "details_supplied": d,
            "status": "ready" if d else "needs-details",
        })
    return plan, unmapped, out_of_scope


def render_md(inv, plan, unmapped, out_of_scope, target, scope):
    tname = "Camunda 8" if target == "c8" else "Camunda 7"
    src = inv.get("source", {})
    L = [f"# Pega to {tname} integration migration plan", ""]
    L.append(f"Source: `{src.get('file')}` (artifact {src.get('artifact')} {src.get('artifact_version')}, "
             f"Pega engine {src.get('engine_version')}). Scope: "
             f"{'all rulesets' if scope is None else ', '.join(sorted(scope))}.")
    L += ["", "> Names and classes come from the RAP index. Settings (cron, URLs, roles) are NOT in the index; "
          "entries marked `needs-details` require them before conversion.", ""]
    by_cat = defaultdict(list)
    for p in plan:
        by_cat[p["category"]].append(p)
    L += ["## Summary", "", "| Category | Items | Needs details | Low confidence |", "|---|---|---|---|"]
    for c in CATEGORIES:
        items = by_cat.get(c, [])
        L.append(f"| {c} | {len(items)} | {sum(i['status']=='needs-details' for i in items)} | "
                 f"{sum(i['confidence']=='low' for i in items)} |")
    L.append("")
    titles = {"job-scheduler": "Job schedulers, queue processors and SLAs", "connector": "Connectors (outbound)",
              "service": "Services and listeners (inbound)", "access": "Access groups, roles and identities"}
    for c in CATEGORIES:
        items = by_cat.get(c, [])
        if not items:
            continue
        L += [f"## {titles[c]}", "", "| Pega rule | Class | Camunda target | Confidence | Status |", "|---|---|---|---|---|"]
        shown = Counter()
        for i in items:
            shown[i["pega_class"]] += 1
            if shown[i["pega_class"]] > 8:
                continue
            L.append(f"| {i['pega_name']} | {i['pega_class']} | {i['camunda_primary']} | {i['confidence']} | {i['status']} |")
        for k, n in shown.items():
            if n > 8:
                L.append(f"| ... {n - 8} more | {k} | same target as above | | |")
        L += ["", f"Use skill: `{items[0]['use_skill']}`. Settings needed per item: "
              + "; ".join(sorted({d for i in items for d in i['details_needed']})) + ".", ""]
    if out_of_scope:
        L += ["## Out of scope (framework / other rulesets)", ""]
        L += [f"- {k}: {v}" for k, v in sorted(out_of_scope.items())]
        L += ["", "Re-run with `--rulesets all` or a specific list to include them.", ""]
    if unmapped:
        L += ["## Classes with no integration mapping (informational)", ""]
        L += [f"- {k}: {v}" for k, v in unmapped.most_common(25)]
        L.append("")
    return "\n".join(L)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog="Exit codes: 0 ok, 2 bad input, 4 mapping problem.")
    ap.add_argument("inventory", help="JSON from extract_rap_inventory.py (without --summary)")
    ap.add_argument("--out-dir", required=True, help="directory to write outputs into (created if missing)")
    ap.add_argument("--target", choices=["c8", "c7"], default="c8", help="Camunda target (default c8)")
    ap.add_argument("--rulesets", default=None,
                    help="comma-separated rulesets in scope, or 'all'. Default: application ruleset + '<name>Int'")
    ap.add_argument("--details", help="JSON of supplied rule settings keyed by rule name or 'CLASS NAME'")
    ap.add_argument("--mapping", default=DEFAULT_MAPPING, help="mapping table (default: assets/mapping.json)")
    ap.add_argument("--dry-run", action="store_true", help="print the summary, write nothing")
    args = ap.parse_args(argv)

    inv = load_json(args.inventory, "inventory", 2)
    if "instances" not in inv:
        eprint("error: inventory has no 'instances'. Re-run extract_rap_inventory.py without --summary.")
        return 2
    mapping = load_json(args.mapping, "mapping", 4)
    details = load_json(args.details, "details", 2) if args.details else None

    if args.rulesets == "all":
        scope = None
    elif args.rulesets:
        scope = {s.strip() for s in args.rulesets.split(",") if s.strip()}
    else:
        scope = default_scope(inv) or None
        if scope is None:
            eprint("warn: no application ruleset found in inventory; using all rulesets")

    own = own_rulesets(inv) if (scope is not None and not args.rulesets) else None
    plan, unmapped, out_of_scope = build_plan(inv, mapping, args.target, scope, details, own)
    md = render_md(inv, plan, unmapped, out_of_scope, args.target, scope)
    counts = Counter(p["category"] for p in plan)
    eprint("in-scope items: " + ", ".join(f"{c}={counts.get(c, 0)}" for c in CATEGORIES)
           + f"; out-of-scope={sum(out_of_scope.values())}; unmapped classes={len(unmapped)}")
    if args.dry_run:
        print(md)
        return 0

    os.makedirs(args.out_dir, exist_ok=True)
    needs = [{"key": f"{p['pega_class']} {p['pega_name']}", "category": p["category"],
              "settings": {d: "" for d in p["details_needed"]}} for p in plan if p["status"] == "needs-details"]
    with open(os.path.join(args.out_dir, "migration-plan.json"), "w", encoding="utf-8") as f:
        json.dump({"schema": "pega-camunda-plan/1", "target": args.target, "items": plan,
                   "out_of_scope": dict(out_of_scope), "unmapped_classes": dict(unmapped)}, f, indent=2, ensure_ascii=False)
    with open(os.path.join(args.out_dir, "MIGRATION_PLAN.md"), "w", encoding="utf-8") as f:
        f.write(md + "\n")
    with open(os.path.join(args.out_dir, "details-needed.json"), "w", encoding="utf-8") as f:
        json.dump(needs, f, indent=2, ensure_ascii=False)
    eprint(f"wrote migration-plan.json, MIGRATION_PLAN.md, details-needed.json to {args.out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
