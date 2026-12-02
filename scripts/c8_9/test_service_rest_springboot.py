#!/usr/bin/env python3
"""Unit tests of skills/pega-service-rest-to-springboot (service_rest_spec.py, gen_springboot.py). Synthetic rules only; no Maven,
no Camunda (the compiled and running behaviour is tested by c8run_springboot_service_test.py).

Usage: test_service_rest_springboot.py          Exit codes: 0 pass | 1 failure
"""
import copy
import filecmp
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-rest-to-springboot", "scripts"))
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c8run_springboot_service_test as e2e  # noqa: E402  (its synthetic rules)
import gen_springboot as gen  # noqa: E402
import service_rest_spec as spec  # noqa: E402


def cats():
    return copy.deepcopy(e2e.extract()["categories"])


def specs(c=None):
    c = c or cats()
    return {s["name"]: s for s in (spec.map_service(i, c) for i in c["services"])}


def test_spec_fields():
    s = specs()
    o, c, b = s["orderitems"], s["orders"], s["boom"]
    assert o["endpoint_path"] == "/prweb/api/Shop/02/orders/{orderId}/items" and o["class_name"] == "OrdersOrderIdItems"
    assert [m["method"] for m in o["methods"]] == ["GET"] and o["disabled_methods"] == ["DELETE"]
    g = o["methods"][0]
    pv = [p for p in g["path_params"] if p["kind"] == "variable"][0]
    assert (pv["name"], pv["java_name"], pv["type"], pv["variable"]) == ("orderId", "orderId", "Long", "orderId")
    q = {p["name"]: p for p in g["query_params"]}
    assert (q["Item Type"]["java_name"], q["Item Type"]["variable"]) == ("itemType", "ItemType")  # a name with a space
    assert q["since"]["type"] == "LocalDate" and g["header_params"][0]["variable"] == "TraceId"
    rc = g["response_conditions"][0]
    assert rc["status"] == 200 and [p["json_name"] for p in rc["params"]] == ["count", "first"] and rc["headers"][0]["name"] == "X-Total"
    assert all(p["json_name_derived"] is False for p in rc["params"])
    post = c["methods"][0]
    assert [(p["name"], p["variable"], p["type"]) for p in post["body_params"]] == [("name", "Customer_Name", "String"), ("amount", "amount", "BigDecimal")]
    assert post["response_conditions"][0]["status"] == 201 and post["response_conditions"][0]["single"]["variable"] == "orderId"
    assert any("single response parameter" in n for n in c["notes"])
    assert any("NotMigrated" in u for u in b["unresolved"])  # the activity is application logic
    assert o["auth"] == {"package": "Shop", "type": "Basic", "requires_authentication": True, "access_group": "Shop:Users",
                         "processing_mode": "stateless", "ssl": None}


def test_spec_reports_what_the_archive_lacks():
    c = cats()
    c["service_packages"] = []
    s = specs(c)["boom"]
    assert any("not in the archive" in u for u in s["unresolved"]) and s["auth"]["requires_authentication"] is None
    c = cats()
    c["services"][2]["properties"]["pyGETResponseConditions"][0]["pyConditionType"] = "when"
    assert any("response condition of type 'when'" in u for u in specs(c)["boom"]["unresolved"])
    c = cats()
    c["services"][2]["properties"]["pyGETServiceActivity"] = ""
    assert any("nothing to generate" in u for u in specs(c)["boom"]["unresolved"]) and specs(c)["boom"]["methods"] == []
    c = cats()
    P = c["services"][0]["properties"]
    P["pyGETRequestQueryString"] = [e2e.param("Item Type", ".A"), e2e.param("item-type", ".B")]  # same camelCase name twice
    names = [p["java_name"] for p in specs(c)["orderitems"]["methods"][0]["query_params"]]
    assert len(set(names)) == 2, names
    c = cats()
    c["services"][0]["properties"]["pyEndpointURL"] = "https://h/prweb/api/Shop/02/orders/{orderId}/items"
    assert specs(c)["orderitems"]["endpoint_source"] == "pyEndpointURL"


def gen_project(extra=None, cs=None):
    d = tempfile.mkdtemp(prefix="gen-test-")
    sp = os.path.join(d, "spec.json")
    json.dump({"services": list(specs(cs).values())}, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot.py"), sp, "--out-dir", os.path.join(d, "p")] + (extra or []),
                       capture_output=True, text=True)
    return d, r


def read(d, rel):
    return open(os.path.join(d, "p", rel), encoding="utf-8").read()


def test_generated_project():
    d, r = gen_project()
    assert r.returncode == 0, r.stderr
    base = "src/main/java/com/example/pega/"
    ctl = read(d, base + "api/OrdersOrderIdItemsController.java")
    assert '@RequestMapping("${pega.compat.base-path:/prweb/api}/Shop/02/orders/{orderId}/items")' in ctl
    assert '@PathVariable("orderId") Long orderId' in ctl and '@RequestParam(name = "Item Type", required = false) String itemType' in ctl
    assert "@DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate since" in ctl and '@RequestHeader(name = "X-Trace-Id", required = false) String xTraceId' in ctl
    assert 'put(vars, "ItemType", itemType);' in ctl and 'List.of("count", "first")' in ctl and 'response.header("X-Total"' in ctl
    assert "TemporalAccessor" in ctl  # dates become ISO text
    post = read(d, base + "api/OrdersController.java")
    assert '@PostMapping' in post and '@RequestBody(required = false) Map<String, Object> body' in post and 'body.get("name")' in post
    assert "ResponseEntity.status(201)" in post and "Object payload = result.get(\"orderId\");" in post
    assert "DeleteMapping" not in ctl  # no activity, not generated
    w = read(d, base + "worker/OrdersOrderIdItemsWorkers.java")
    assert '@JobWorker(type = "pega.activity.GetOrderItems")' in w and "UnsupportedOperationException" in w
    for rel in os.listdir(os.path.join(d, "p", "src", "main", "resources", "bpmn")):
        root = ET.parse(os.path.join(d, "p", "src", "main", "resources", "bpmn", rel)).getroot()
        assert root.find(".//{http://camunda.org/schema/zeebe/1.0}taskDefinition").get("type").startswith("pega.activity.")
    assert sorted(os.listdir(os.path.join(d, "p", "src", "main", "resources", "bpmn"))) == [
        "PegaService_Shop_v02_boom_GET.bpmn", "PegaService_Shop_v02_orders_POST.bpmn", "PegaService_Shop_v02_orders__orderId__items_GET.bpmn"]
    pom = read(d, "pom.xml")
    assert "<version>4.0.9</version>" in pom and "<httpclient5.version>5.6.5</httpclient5.version>" in pom and "camunda-spring-boot-starter" in pom
    assert "@@" not in "".join(read(d, f) for f in ("pom.xml", "src/main/resources/application.yml", "README.md"))
    # Basic from the package: security present, credentials from the environment only
    sec = read(d, base + "config/SecurityConfig.java")
    assert "httpBasic" in sec and "${pega.security.basic.username}" in sec and "spring-boot-starter-security" in pom
    assert "PEGA_BASIC_USER" in read(d, "src/main/resources/application.yml") and "s3cret" not in sec
    assert "Pega deprecates HTTP Basic" in read(d, "README.md")
    # deterministic
    d2, _ = gen_project()
    cmp = filecmp.dircmp(os.path.join(d, "p"), os.path.join(d2, "p"))
    assert not cmp.diff_files and not cmp.left_only


def test_authentication_modes_and_exit_codes():
    d, r = gen_project(["--auth", "oauth2"])
    assert r.returncode == 0 and "oauth2ResourceServer" in read(d, "src/main/java/com/example/pega/config/SecurityConfig.java")
    assert "PEGA_JWT_ISSUER_URI" in read(d, "src/main/resources/application.yml") and "oauth2-resource-server" in read(d, "pom.xml")
    d, r = gen_project(["--auth", "none"])
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/config"))
    c = cats()
    c["service_packages"][0]["summary"]["authentication"] = "Custom authentication"
    d, r = gen_project(cs=c)
    assert r.returncode == 4 and "not supported by this generator" in r.stderr and "--auth" in r.stderr
    c = cats()
    c["service_packages"][0]["summary"]["requires_authentication"] = "false"
    d, r = gen_project(cs=c)
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/config"))  # open, as Pega had it
    c = cats()  # two packages: one open, one Basic -> Basic with the open package's paths permitted
    other = copy.deepcopy(c["services"][2])
    other["properties"].update({"pyCusPackage": "Open", "pyRuleName": "ping"})
    other["key"], other["name"] = other["key"].replace("SHOP", "OPEN"), other["name"].replace("SHOP", "OPEN")
    c["services"].append(other)
    c["service_packages"].append({"key": "P OPEN", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "OPEN", "summary": {"authentication": "Basic", "requires_authentication": "false"},
                                  "properties": {"pyServicePackage": "Open"}})
    d, r = gen_project(cs=c)
    sec = read(d, "src/main/java/com/example/pega/config/SecurityConfig.java")
    assert r.returncode == 0 and 'requestMatchers(base + "/Open/**").permitAll()' in sec and "authenticated()" in sec
    c = cats()  # Basic and OAuth in one app is a decision for the user
    other = copy.deepcopy(c["services"][2])
    other["properties"].update({"pyCusPackage": "Two", "pyRuleName": "x2"})
    c["services"].append(other)
    c["service_packages"].append({"key": "P TWO", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "TWO", "summary": {"authentication": "OAuth 2.0", "requires_authentication": "true"},
                                  "properties": {"pyServicePackage": "Two"}})
    d, r = gen_project(cs=c)
    assert r.returncode == 4 and "different authentication" in r.stderr
    sp = os.path.join(d, "s.json")
    json.dump({"services": [dict(s, methods=[]) for s in specs().values()]}, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot.py"), sp, "--out-dir", os.path.join(d, "q")], capture_output=True, text=True)
    assert r.returncode == 3
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot.py"), os.path.join(d, "nope.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2
    d, r = gen_project(["--java-package", "Bad.Package"])
    assert r.returncode == 2


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="spec-test-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.extract(), open(ex, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "service_rest_spec.py"), ex, "--out", os.path.join(d, "s.json"), "--service", "orders"],
                       capture_output=True, text=True)
    assert r.returncode == 0 and [s["name"] for s in json.load(open(os.path.join(d, "s.json")))["services"]] == ["orders"]
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "service_rest_spec.py"), ex, "--out", os.path.join(d, "s.json"), "--service", "none"],
                       capture_output=True, text=True)
    assert r.returncode == 3
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "service_rest_spec.py"), os.path.join(d, "x.json"), "--out", d], capture_output=True, text=True)
    assert r.returncode == 2


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("service REST -> Spring Boot (Camunda 8.9) tests passed")
