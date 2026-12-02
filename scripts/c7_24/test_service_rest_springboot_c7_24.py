#!/usr/bin/env python3
"""Unit tests of skills/c7_24/pega-service-rest-to-springboot-c7-24 (c7_24_service_rest_spec.py, c7_24_gen_springboot.py,
c7_24_service_rest_bpmn.py, the lookup tables). Synthetic rules only (documented Service-REST rule fields); no Maven, no Camunda
(the compiled and running behaviour is tested by c7_24_springboot_service_test.py).

Usage: test_service_rest_springboot_c7_24.py [--archive-smoke]     Exit codes: 0 pass | 1 failure
--archive-smoke additionally runs spec + generator over any archive zip next to the repository (optional, never required).
"""
import copy
import filecmp
import glob
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-rest-to-springboot-c7-24", "scripts"))
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c7_24_springboot_service_test as e2e  # noqa: E402  (its synthetic rules)
import c7_24_gen_springboot as gen  # noqa: E402
import c7_24_service_rest_spec as spec  # noqa: E402

GEN = os.path.join(SK, "c7_24_gen_springboot.py")
SPEC = os.path.join(SK, "c7_24_service_rest_spec.py")
BASE = "src/main/java/com/example/pega/"


def cats():
    return copy.deepcopy(e2e.extract()["categories"])


def rule(c, name):
    return next(x for x in c["services"] if x["name"].endswith("!" + name.upper()))


def specs(c=None):
    c = c or cats()
    return {s["name"]: s for s in (spec.map_service(i, c) for i in c["services"])}


def test_tables_are_data():
    t = json.load(open(os.path.join(SK, "c7_24_service_rest_tables.json"), encoding="utf-8"))
    for k in ("method_order", "java_types", "execution_modes", "response_condition_types", "pega_defaults", "facade_status", "message_data_map_to"):
        assert k in t, k
    assert t["pega_defaults"]["mapping_error"] == 500 and t["facade_status"]["malformed_request"] == 400
    src = open(os.path.join(SK, "c7_24_service_rest_spec.py"), encoding="utf-8").read() + open(GEN, encoding="utf-8").read()
    assert "HSBC" not in src and "Getworkstatuscount" not in src  # nothing of a reference archive is hard-coded


def test_spec_fields():
    s = specs()
    o, c, b, j = s["orderitems"], s["orders"], s["boom"], s["jobs"]
    assert o["endpoint_path"] == "/prweb/api/Shop/02/orders/{orderId}/items" and o["class_name"] == "OrdersOrderIdItems"
    assert o["pega_path"] == "/PRRestService/Shop/02/orders/{orderId}/items"
    assert [m["method"] for m in o["methods"]] == ["GET"] and o["disabled_methods"] == ["DELETE"]
    g = o["methods"][0]
    pv = [p for p in g["path_params"] if p["kind"] == "variable"][0]
    assert (pv["name"], pv["java_name"], pv["type"], pv["variable"]) == ("orderId", "orderId", "Long", "orderId")
    q = {p["name"]: p for p in g["query_params"]}
    assert (q["Item Type"]["java_name"], q["Item Type"]["variable"]) == ("itemType", "ItemType")  # a name with a space
    assert q["since"]["type"] == "LocalDate" and g["header_params"][0]["variable"] == "TraceId"
    rc = g["response_conditions"][0]
    assert rc["status"] == 200 and [p["json_name"] for p in rc["params"]] == ["count", "first"] and rc["headers"][0]["name"] == "X-Total"
    post = c["methods"][0]
    assert [(p["name"], p["variable"], p["type"]) for p in post["body_params"]] == [("name", "Customer_Name", "String"), ("amount", "amount", "BigDecimal")]
    assert post["response_conditions"][0]["status"] == 201 and post["response_conditions"][0]["single"]["variable"] == "orderId"
    assert any("single response parameter" in n for n in c["notes"])
    assert any("NotMigrated" in u for u in b["unresolved"])  # the activity is application logic and not in the archive
    assert not any("GetOrderItems" in u for u in o["unresolved"])  # it is in the archive: converted
    assert o["auth"] == {"package": "Shop", "type": "Basic", "requires_authentication": True, "access_group": "Shop:Users",
                         "processing_mode": "stateless", "ssl": None}
    assert o["execution_mode"] == "sync" and j["execution_mode"] == "async"


def test_execution_modes_from_the_documented_labels():
    for label, want in (("Execute synchronously", "sync"), ("Execute asynchronously (queue for execution)", "async"), ("sync", "sync"), ("async", "async"),
                        ("Execute synchronously (queue on error)", "sync")):
        c = cats()
        rule(c, "orderitems")["properties"]["pyExecutionMode"] = label
        assert specs(c)["orderitems"]["execution_mode"] == want, label
    c = cats()
    rule(c, "orderitems")["properties"]["pyExecutionMode"] = "Execute synchronously (queue on error)"
    assert any("queue on error" in n and "[unverified" in n for n in specs(c)["orderitems"]["notes"])
    c = cats()
    rule(c, "orderitems")["properties"]["pyExecutionMode"] = "weird"
    assert any("not a known value" in n for n in specs(c)["orderitems"]["notes"])


def test_response_conditions_and_message_data():
    c = cats()
    P = rule(c, "boom")["properties"]
    P["pyGETResponseConditions"] = [dict(e2e.resp(200, params=[("x", "Param.x")])),
                                    dict(e2e.resp(500), pyConditionType="Mapping Error", pyHTTPStatusCode="422"),
                                    dict(e2e.resp(503), pyConditionType="Service Error"),
                                    dict(e2e.resp(200), pyConditionType="When"), dict(e2e.resp(200), pyConditionType="Queue When")]
    s = specs(c)["boom"]
    assert s["methods"][0]["error_statuses"]["mapping_error"] == 422 and s["methods"][0]["error_statuses"]["service_error"] == 503
    assert [x for x in s["unresolved"] if "When / Queue When" in x].__len__() == 2
    c = cats()
    rule(c, "orders")["properties"]["pyPOSTRequestParameters"][0]["pyMapTo"] = "XML ParseRule"
    assert any("message data Map To 'XML ParseRule'" in u for u in specs(c)["orders"]["unresolved"])
    c = cats()
    c["service_packages"] = []
    s = specs(c)["boom"]
    assert any("not in the archive" in u for u in s["unresolved"]) and s["auth"]["requires_authentication"] is None
    c = cats()
    rule(c, "boom")["properties"]["pyGETServiceActivity"] = ""
    assert any("nothing to generate" in u for u in specs(c)["boom"]["unresolved"]) and specs(c)["boom"]["methods"] == []
    c = cats()
    P = rule(c, "orderitems")["properties"]
    P["pyGETRequestQueryString"] = [e2e.param("Item Type", ".A"), e2e.param("item-type", ".B")]  # same camelCase name twice
    names = [p["java_name"] for p in specs(c)["orderitems"]["methods"][0]["query_params"]]
    assert len(set(names)) == 2, names
    c = cats()
    rule(c, "orderitems")["properties"]["pyEndpointURL"] = "https://h/prweb/api/Shop/02/orders/{orderId}/items"
    assert specs(c)["orderitems"]["endpoint_source"] == "pyEndpointURL"


def gen_project(extra=None, cs=None, activities=True):
    d = tempfile.mkdtemp(prefix="gen-test-")
    c = cs or e2e.extract()["categories"]
    ex = os.path.join(d, "extract.json")
    json.dump({"categories": c}, open(ex, "w"))
    sp = os.path.join(d, "spec.json")
    cc = copy.deepcopy(c)
    json.dump({"services": [spec.map_service(i, cc) for i in cc["services"]]}, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", GEN, sp, "--out-dir", os.path.join(d, "p")] + (["--activities", ex] if activities else []) + (extra or []),
                       capture_output=True, text=True)
    return d, r


def read(d, rel):
    return open(os.path.join(d, "p", rel), encoding="utf-8").read()


def test_generated_project():
    d, r = gen_project()
    assert r.returncode == 0, r.stderr
    ctl = read(d, BASE + "api/OrdersOrderIdItemsController.java")
    assert '"${pega.compat.rest-service-path:/PRRestService}/Shop/02/orders/{orderId}/items"' in ctl
    assert '"${pega.compat.api-path:/prweb/api}/Shop/02/orders/{orderId}/items"' in ctl
    assert '@PathVariable("orderId") Long orderId' in ctl and '@RequestParam(name = "Item Type", required = false) String itemType' in ctl
    assert "@DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate since" in ctl and '@RequestHeader(name = "X-Trace-Id", required = false) String xTraceId' in ctl
    assert 'put(vars, "ItemType", itemType);' in ctl and 'List.of("count", "first")' in ctl and 'response.header("X-Total"' in ctl
    assert "invoker.invoke(" in ctl and "TemporalAccessor" in ctl
    post = read(d, BASE + "api/OrdersController.java")
    assert '@PostMapping' in post and '@RequestBody(required = false) Map<String, Object> body' in post
    assert 'RequestChecks.value(body, "amount", "BigDecimal", false)' in post
    assert "ResponseEntity.status(201)" in post and 'Object payload = result.get("orderId");' in post
    assert "DeleteMapping" not in ctl
    jobs = read(d, BASE + "api/JobsController.java")
    assert "invoker.start(" in jobs and "ResponseEntity.status(202)" in jobs and "pxQueueItemID" in jobs and "Map.entry(" in jobs
    assert os.path.exists(os.path.join(d, "p", BASE + "api/StatusController.java"))
    st = read(d, BASE + "api/StatusController.java")
    assert '"${pega.compat.rest-service-path:/PRRestService}/Shop/status/{id}"' in st
    # workers: converted activity, stub, fail closed
    w = read(d, BASE + "worker/OrdersOrderIdItemsWorkers.java")
    assert '@ExternalTaskSubscription("pega.activity.GetOrderItems")' in w and "ExternalTaskHandler" in w and "Pega.run(Activities::" in w and "PegaWorker" not in w
    stub = read(d, BASE + "worker/BoomWorkers.java")
    assert "UnsupportedOperationException" in stub
    acts = read(d, BASE + "activity/Activities.java")
    assert "Pega.notConverted" in acts  # the Java step fails closed
    assert os.path.exists(os.path.join(d, "p", BASE + "activity/NotConverted.java")) and os.path.exists(os.path.join(d, "p", "activity-conversion.json"))
    # BPMN: start -> external service task -> end, history time to live
    bd = os.path.join(d, "p", "src", "main", "resources", "bpmn")
    assert sorted(os.listdir(bd)) == ["PegaService_Shop_v02_boom_GET.bpmn", "PegaService_Shop_v02_closed_GET.bpmn", "PegaService_Shop_v02_flaky_GET.bpmn",
                                      "PegaService_Shop_v02_jobs_POST.bpmn", "PegaService_Shop_v02_orders_POST.bpmn",
                                      "PegaService_Shop_v02_orders__orderId__items_GET.bpmn", "PegaService_Shop_v02_slow_GET.bpmn"]
    ns = {"b": "http://www.omg.org/spec/BPMN/20100524/MODEL"}
    cam = "{http://camunda.org/schema/1.0/bpmn}"
    for f in os.listdir(bd):
        root = ET.parse(os.path.join(bd, f)).getroot()
        proc = root.find("b:process", ns)
        assert proc.get(cam + "historyTimeToLive") == "P30D"
        task = proc.find("b:serviceTask", ns)
        assert task.get(cam + "type") == "external" and task.get(cam + "topic").startswith("pega.activity.")
        assert [e.tag.split("}")[1] for e in proc if e.tag.endswith(("startEvent", "serviceTask", "endEvent"))] == ["startEvent", "serviceTask", "endEvent"]
    pom = read(d, "pom.xml")
    assert "<version>3.5.5</version>" in pom and "org.camunda.bpm.springboot</groupId>" in pom and "camunda-bpm-spring-boot-starter-external-task-client" in pom and "<version>7.24.0</version>" in pom
    assert "jakarta.xml.bind-api" in pom and "jaxb-runtime" in pom and "camunda-bpm-spring-boot-starter</artifactId>" not in pom and "<artifactId>camunda-external-task-client" not in pom
    assert "@@" not in "".join(read(d, f) for f in ("pom.xml", "src/main/resources/application.yml", "README.md"))
    yml = read(d, "src/main/resources/application.yml")
    assert "camunda:" in yml and "    client:" in yml and "base-url:" in yml and "lock-duration:" in yml and "max-tasks:" in yml and "async-response-timeout: ${PEGA_WORKER_LONG_POLL_MS:1000}" in yml
    assert not os.path.exists(os.path.join(d, "p", BASE + "worker/PegaWorker.java")) and not os.path.exists(os.path.join(d, "p", BASE + "worker/ActivityWorkers.java"))
    tasks = read(d, BASE + "worker/ActivityTasks.java")
    assert "handleFailure(" in tasks and "before - 1" in tasks and "ExternalTaskHandler handler(" in tasks
    assert "ENGINE_REST_URL" in yml and "ENGINE_REST_USER" in yml and "ENGINE_REST_PASSWORD" in yml and "ENGINE_REST_BASIC" not in yml and "PEGA_BASIC_USER" in yml
    sec = read(d, BASE + "config/SecurityConfig.java")
    assert "httpBasic" in sec and "${pega.security.basic.username}" in sec and "spring-boot-starter-security" in pom and "s3cret" not in sec
    assert "Shop: Shop:Users" in sec  # the access group is noted
    assert "Pega deprecates HTTP Basic" in read(d, "README.md") and "access group Shop:Users" in read(d, "README.md")
    # engine client facts
    inv = read(d, BASE + "camunda/EngineProcessInvoker.java")
    assert "/process-definition/key/" in inv and "/history/process-instance/" in inv and "/history/variable-instance" in inv and '"Json"' in inv
    assert os.path.exists(os.path.join(d, "p", "src/test/java/com/example/pega/camunda/EngineProcessInvokerTest.java"))
    tst = read(d, "src/test/java/com/example/pega/api/OrdersControllerTest.java")
    assert "malformed_body_is_400_and_nothing_starts" in tst and "never()" in tst and "wrong_type_of_amount_is_400" in tst
    assert "acknowledges_with_202" in read(d, "src/test/java/com/example/pega/api/JobsControllerTest.java")
    # deterministic
    d2, _ = gen_project()
    cmp = filecmp.dircmp(os.path.join(d, "p"), os.path.join(d2, "p"))
    assert not cmp.diff_files and not cmp.left_only and not cmp.right_only


def test_options_url_forms_modes_and_isolation():
    d, r = gen_project(["--url-forms", "classic"])
    ctl = read(d, BASE + "api/OrdersController.java")
    assert r.returncode == 0 and "pega.compat.api-path" not in ctl and "pega.compat.rest-service-path" in ctl
    d, r = gen_project(["--url-forms", "bogus"])
    assert r.returncode == 2
    d, r = gen_project(["--execution-mode", "async"])
    assert r.returncode == 0 and "invoker.start(" in read(d, BASE + "api/OrdersController.java")
    d, r = gen_project(["--execution-mode", "sync"])
    assert "invoker.start(" not in read(d, BASE + "api/JobsController.java") and not os.path.exists(os.path.join(d, "p", BASE + "api/StatusController.java"))
    d, r = gen_project(activities=False)
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", BASE + "activity"))
    assert "UnsupportedOperationException" in read(d, BASE + "worker/OrdersWorkers.java")  # every activity a stub: fails closed
    # the skill does not import from the Camunda 8 skills or tools
    for f in glob_py():
        t = open(f, encoding="utf-8").read()
        assert "c8_9" not in t.replace("camunda 8", "") or f.endswith("activity_gen.py"), f
        assert "import io.camunda" not in t, f


def glob_py():
    return [os.path.join(SK, f) for f in os.listdir(SK) if f.endswith(".py")]


def test_error_condition_statuses_reach_the_controller():
    c = cats()
    P = rule(c, "boom")["properties"]
    P["pyGETResponseConditions"] = [dict(e2e.resp(200, params=[("x", "Param.x")])),
                                    dict(e2e.resp(422), pyConditionType="Mapping Error"), dict(e2e.resp(503), pyConditionType="Service Error")]
    d, r = gen_project(cs=c)
    ctl = read(d, BASE + "api/BoomController.java")
    assert r.returncode == 0 and "ResponseEntity.status(422)" in ctl and "== 500 ? 503 : e.getStatus()" in ctl and "@ExceptionHandler" in ctl


def test_authentication_modes_and_exit_codes():
    d, r = gen_project(["--auth", "oauth2"])
    assert r.returncode == 0 and "oauth2ResourceServer" in read(d, BASE + "config/SecurityConfig.java")
    assert "PEGA_JWT_ISSUER_URI" in read(d, "src/main/resources/application.yml") and "oauth2-resource-server" in read(d, "pom.xml")
    assert "jwk-set-uri" in read(d, "src/test/resources/application.properties")
    d, r = gen_project(["--auth", "none"])
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", BASE + "config"))
    c = cats()
    c["service_packages"][0]["summary"]["authentication"] = "Custom authentication"
    d, r = gen_project(cs=c)
    assert r.returncode == 4 and "not supported by this generator" in r.stderr and "--auth" in r.stderr
    c = cats()
    c["service_packages"][0]["summary"]["requires_authentication"] = "false"
    d, r = gen_project(cs=c)
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", BASE + "config"))  # open, as Pega had it
    c = cats()  # two packages: one open, one Basic -> Basic with the open package's paths permitted
    other = copy.deepcopy(rule(c, "boom"))
    other["properties"].update({"pyCusPackage": "Open", "pyRuleName": "ping"})
    other["key"], other["name"] = other["key"].replace("SHOP", "OPEN"), other["name"].replace("SHOP", "OPEN")
    c["services"].append(other)
    c["service_packages"].append({"key": "P OPEN", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "OPEN", "summary": {"authentication": "Basic", "requires_authentication": "false"},
                                  "properties": {"pyServicePackage": "Open"}})
    d, r = gen_project(cs=c)
    sec = read(d, BASE + "config/SecurityConfig.java")
    assert r.returncode == 0 and 'requestMatchers(restPath + "/Open/**", apiPath + "/Open/**").permitAll()' in sec and "authenticated()" in sec
    c = cats()  # Basic and OAuth in one app is a decision for the user
    other = copy.deepcopy(rule(c, "boom"))
    other["properties"].update({"pyCusPackage": "Two", "pyRuleName": "x2"})
    c["services"].append(other)
    c["service_packages"].append({"key": "P TWO", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "TWO", "summary": {"authentication": "OAuth 2.0", "requires_authentication": "true"},
                                  "properties": {"pyServicePackage": "Two"}})
    d, r = gen_project(cs=c)
    assert r.returncode == 4 and "different authentication" in r.stderr
    sp = os.path.join(d, "s.json")
    json.dump({"services": [dict(s, methods=[]) for s in specs().values()]}, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", GEN, sp, "--out-dir", os.path.join(d, "q")], capture_output=True, text=True)
    assert r.returncode == 3
    r = subprocess.run([sys.executable, "-I", GEN, os.path.join(d, "nope.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2
    d, r = gen_project(["--java-package", "Bad.Package"])
    assert r.returncode == 2


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="spec-test-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.extract(), open(ex, "w"))
    r = subprocess.run([sys.executable, "-I", SPEC, ex, "--out", os.path.join(d, "s.json"), "--service", "orders"], capture_output=True, text=True)
    assert r.returncode == 0 and [s["name"] for s in json.load(open(os.path.join(d, "s.json")))["services"]] == ["orders"]
    r = subprocess.run([sys.executable, "-I", SPEC, ex, "--out", os.path.join(d, "s.json"), "--service", "none"], capture_output=True, text=True)
    assert r.returncode == 3
    r = subprocess.run([sys.executable, "-I", SPEC, os.path.join(d, "x.json"), "--out", d], capture_output=True, text=True)
    assert r.returncode == 2


def archive_smoke():
    """Optional: spec + generator over any parsed archive next to the repository. Only asserts that the tools run consistently."""
    zips = sorted(glob.glob(os.path.join(HERE, "..", "..", "..", "*.zip")))[:2]
    parser = os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts", "parser_integration.py")
    for z in zips:
        d = tempfile.mkdtemp(prefix="smoke-")
        r = subprocess.run([sys.executable, "-I", parser, z, "--out-dir", d], capture_output=True, text=True)
        ex = os.path.join(d, "integration-extract.json")
        if r.returncode != 0 or not os.path.exists(ex):
            print("smoke: %s not parsed, skipped" % os.path.basename(z))
            continue
        r = subprocess.run([sys.executable, "-I", SPEC, ex, "--out", os.path.join(d, "s.json")], capture_output=True, text=True)
        assert r.returncode in (0, 3), r.stderr
        if r.returncode == 0:
            r = subprocess.run([sys.executable, "-I", GEN, os.path.join(d, "s.json"), "--out-dir", os.path.join(d, "p"), "--activities", ex, "--auth", "none"],
                               capture_output=True, text=True)
            assert r.returncode in (0, 3), r.stderr
        print("smoke: %s ok (exit %d)" % (os.path.basename(z), r.returncode))


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    if "--archive-smoke" in sys.argv:
        archive_smoke()
    print("service REST -> Spring Boot (Camunda 7.24) tests passed")
