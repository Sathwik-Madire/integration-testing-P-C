#!/usr/bin/env python3
"""Route the Pega inbound services of a parsed archive to the Camunda 7.24 generator that converts them.

  service_to_bpmn.py integration-extract.json [--out-dir out]      (parser_integration.py output)
  service_to_bpmn.py services.json                                 (the parser's specs/services.json list)

For every Rule-Service-* found it names the generator skill and prints the exact commands (spec step, generate step).
Scope for now: REST, SOAP, e-mail (scripts/service_routes.json holds the table; add a row when a generator exists).
Every other service type is reported as "no generator", never guessed. Service packages and listeners are listed so the
owner can see what carries authentication, access group and mailbox settings.
Nothing is hard-coded from any archive: names come from the input.

Output: JSON on stdout {"target","routes":[{name,type,package,skill,status,commands,result}],"unrouted":[...],"notes":[...]}
Exit codes: 0 ok | 2 bad input
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TARGET = "camunda-7.24"


def load_routes():
    d = json.load(open(os.path.join(HERE, "service_routes.json"), encoding="utf-8"))
    return d["routes"], d["out_of_scope_message"]


def service_type(item):
    """rest / soap / email ... from a parser item (summary.type or the rule class) or a services.json entry."""
    t = (item.get("summary") or {}).get("type") or item.get("type")
    if not t and item.get("class"):
        t = item["class"].split("-", 2)[-1]
    return (t or "other").lower()


def service_name(item):
    return (item.get("name") or "").split(" ")[0] if item.get("key") else item.get("name", "")


def route(items, packages, listeners, out_dir):
    routes, table_msg = load_routes()
    res = {"target": TARGET, "routes": [], "unrouted": [], "notes": []}
    seen_types = set()
    for it in items:
        t = service_type(it)
        s = it.get("summary") or it
        entry = {"name": service_name(it), "type": t, "package": s.get("package")}
        r = routes.get(t)
        if r:
            seen_types.add(t)
            entry.update({"skill": r["skill"], "status": "generator available", "result": r["result"]})
        else:
            entry.update({"skill": None, "status": "no generator", "result": table_msg})
            res["unrouted"].append(entry["name"])
        res["routes"].append(entry)
    for t in sorted(seen_types):  # commands once per type: the generators handle every rule of the archive
        r = routes[t]
        spec = "%s/service-%s-spec.json" % (out_dir.rstrip("/\\"), t)
        cmds = [r["spec"].format(extract="<integration-extract.json>", out=out_dir),
                r["generate"].format(spec=spec, out=out_dir)]
        for e in res["routes"]:
            if e["type"] == t:
                e["commands"] = cmds
    if packages:
        res["notes"].append("Service packages (%s) carry authentication, access group and processing mode: the generators read them; "
                            "check the access group against the Camunda authorizations skill." % ", ".join(sorted(packages)))
    if listeners:
        res["notes"].append("Listeners (%s) hold mailbox / folder / blocked settings: the e-mail generator reads them." % ", ".join(sorted(listeners)))
    if not items:
        res["notes"].append("no Rule-Service-* found in the input")
    return res


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="integration-extract.json or services.json")
    ap.add_argument("--out-dir", default="out", help="where the generator commands write (default: out)")
    a = ap.parse_args(argv)
    try:
        d = json.load(open(a.input, encoding="utf-8"))
    except (OSError, ValueError) as e:
        print("error: cannot read input: %s" % e, file=sys.stderr)
        return 2
    if isinstance(d, list):
        items, packages, listeners = d, [], []
    elif isinstance(d, dict) and isinstance(d.get("categories"), dict):
        c = d["categories"]
        items = c.get("services", [])
        packages = [i.get("name", "") for i in c.get("service_packages", [])]
        listeners = [i.get("name", "") for i in c.get("listeners", [])]
    else:
        print("error: input must be an integration-extract.json (has 'categories') or a services.json list", file=sys.stderr)
        return 2
    print(json.dumps(route(items, packages, listeners, a.out_dir), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
