#!/usr/bin/env python3
"""c8_9_connector_index.py - discover EVERY outbound connector Camunda ships and write c8_9-connector-index.json.

c8_9_connector_catalog.py keeps full property metadata for the few connectors map_connectors.py writes by hand. This tool
is the wide net used by connector_match.py: it lists all element templates in camunda/connectors at the given release
tags (the list is read from the git tree, nothing is named here) and records, per outbound connector:
  name, description, template id/version, job type, every zeebe:input (binding, label, type, required, has default, condition),
  the default value of every property (to tell which conditional inputs are active by default)
  and the hosts that appear in default values (e.g. https://slack.com/api) - used to recognise a REST call that a
  dedicated connector already covers.

Usage:
  c8_9_connector_index.py [--tags 8.9.23] [--out c8_9-connector-index.json]

Needs network access to raw.githubusercontent.com and api.github.com. Standard library only.
Exit codes: 0 ok | 2 bad arguments | 3 download or parse failure
"""
import argparse
import concurrent.futures
import datetime
import json
import os
import re
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = "camunda/connectors"
URL_RE = re.compile(r"https?://([A-Za-z0-9.-]+\.[A-Za-z]{2,})")


def get(url, tries=4):
    req = urllib.request.Request(url, headers={"User-Agent": "pega-to-camunda-index"})
    for n in range(tries):  # the host drops connections under load: retry with a growing pause
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except OSError:
            if n == tries - 1:
                raise
            time.sleep(1 + 2 * n)


def template_paths(tag):
    """{file name: path} of the current (non-versioned, non-hybrid) element templates of one release."""
    tree = json.loads(get("https://api.github.com/repos/%s/git/trees/%s?recursive=1" % (REPO, tag)))["tree"]
    out = {}
    for t in tree:
        p = t["path"]
        if (p.startswith("connectors/") and "/element-templates/" in p and "/versioned/" not in p
                and "hybrid" not in p and p.endswith(".json")):
            out.setdefault(os.path.basename(p), p)
    return out


def summarize(tpl):
    job_type, inbound, inputs, hosts, defaults = None, False, [], set(), {}
    for p in tpl.get("properties", []):
        b = p.get("binding", {})
        if (b.get("type") == "zeebe:taskDefinition" and b.get("property") == "type") or b.get("type") == "zeebe:taskDefinition:type":
            job_type = p.get("value") or job_type
        if b.get("type") == "zeebe:property" and b.get("name") == "inbound.type":
            inbound, job_type = True, p.get("value")
        if p.get("id") and p.get("value") is not None:
            defaults[p["id"]] = p["value"]  # lets a condition be evaluated for the template's default state
        if b.get("type") == "zeebe:input":
            inputs.append({"binding": b.get("name"), "label": p.get("label"), "type": p.get("type"),
                           "required": bool((p.get("constraints") or {}).get("notEmpty")) and p.get("optional") is not True,
                           "has_value": p.get("value") not in (None, ""), "group": p.get("group"),
                           "condition": p.get("condition")})
        v = p.get("value")
        if isinstance(v, str):
            hosts.update(h.lower() for h in URL_RE.findall(v))
    # a template that targets only start/boundary/receive events is an inbound connector
    types = [a for a in (tpl.get("appliesTo") or [])]
    return {"template_id": tpl.get("id"), "template_version": tpl.get("version"), "name": tpl.get("name"),
            "description": (tpl.get("description") or "").strip(), "job_type": job_type,
            "direction": "inbound" if inbound or "bpmn:StartEvent" in types and "bpmn:Task" not in types else "outbound",
            "engines": (tpl.get("engines") or {}).get("camunda"), "inputs": inputs, "defaults": defaults, "default_hosts": sorted(hosts)}


def fetch(tag, path):
    url = "https://raw.githubusercontent.com/%s/%s/%s" % (REPO, tag, path)
    info = summarize(json.loads(get(url)))
    info["source"] = url
    return info


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tags", default="8.9.23", help="comma list of camunda/connectors release tags")
    ap.add_argument("--out", default=os.path.join(HERE, "c8_9-connector-index.json"))
    a = ap.parse_args(argv)
    tags = [t.strip() for t in a.tags.split(",") if t.strip()]
    if not tags or not all(re.fullmatch(r"8\.\d+\.\d+", t) for t in tags):
        print("error: --tags must look like 8.9.23", file=sys.stderr)
        return 2
    idx = {"source": "https://github.com/%s (element-templates at release tags)" % REPO,
           "generated": datetime.date.today().isoformat(), "tags": {}, "connectors": {}}
    for tag in tags:
        minor = ".".join(tag.split(".")[:2])
        idx["tags"][minor] = tag
        try:
            paths = template_paths(tag)
            with concurrent.futures.ThreadPoolExecutor(3) as ex:
                infos = dict(zip(paths, ex.map(lambda p: fetch(tag, p), paths.values())))
        except Exception as e:
            print("error: %s: %s" % (tag, e), file=sys.stderr)
            return 3
        for fname, info in sorted(infos.items()):
            key = re.sub(r"\.json$", "", fname)
            c = idx["connectors"].setdefault(key, {"versions": {}})
            c["versions"][minor] = info
        print("ok %s: %d templates" % (tag, len(infos)), file=sys.stderr)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(idx, f, indent=1)
        f.write("\n")
    print("wrote %s (%d connectors)" % (os.path.normpath(a.out), len(idx["connectors"])), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
