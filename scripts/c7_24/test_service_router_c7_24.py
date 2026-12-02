#!/usr/bin/env python3
"""Tests of the Pega service router (pega-service-to-camunda-c7-24). Synthetic data only. Exit 0 pass | 1 fail."""
import json, os, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
S = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-to-camunda-c7-24", "scripts"))
sys.path.insert(0, S)
import service_to_bpmn as r  # noqa: E402
fails = []


def check(c, m):
    print(("ok    " if c else "FAIL  ") + m)
    if not c:
        fails.append(m)


def svc(name, cls, typ, pkg="P"):
    return {"key": cls + " " + name, "name": name + " #1", "class": cls, "summary": {"type": typ, "package": pkg}}


ex = {"categories": {"services": [svc("A", "RULE-SERVICE-REST", "REST"), svc("B", "RULE-SERVICE-SOAP", "SOAP"),
                                  svc("C", "RULE-SERVICE-EMAIL", "Email"), svc("D", "RULE-SERVICE-JMS", "JMS")],
                     "service_packages": [{"name": "P"}], "listeners": [{"name": "L"}]}}
o = r.route(ex["categories"]["services"], ["P"], ["L"], "out")
by = {e["name"]: e for e in o["routes"]}
check(by["A"]["skill"].endswith("rest-to-springboot-c7-24") and by["B"]["skill"].endswith("soap-to-springboot-c7-24")
      and by["C"]["skill"].endswith("email-to-springboot-c7-24"), "rest, soap, email routed to their skills")
check(by["D"]["skill"] is None and o["unrouted"] == ["D"], "JMS is reported as no generator")
check(all(len(by[n]["commands"]) == 2 for n in "ABC") and "/service-rest-spec.json" in by["A"]["commands"][1], "two commands per routed service")
check(len(o["notes"]) == 2, "package and listener notes")
with tempfile.TemporaryDirectory() as t:
    p = os.path.join(t, "e.json")
    json.dump(ex, open(p, "w"))
    check(r.main([p, "--out-dir", t]) == 0, "cli: extract input")
    json.dump(ex["categories"]["services"], open(p, "w"))
    check(r.main([p]) == 0, "cli: list input")
    open(p, "w").write("{}")
    check(r.main([p]) == 2, "cli: bad input exits 2")
print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
sys.exit(1 if fails else 0)
