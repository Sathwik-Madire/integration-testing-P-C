#!/usr/bin/env python3
"""Unit tests of skills/c7_24/pega-service-soap-to-springboot-c7-24 (c7_24_service_soap_spec.py, c7_24_gen_springboot_soap.py). Synthetic rules only,
built from the documented Service-SOAP fields; no Maven and no Camunda (compiled and running behaviour: c7_24_springboot_soap_test.py).

Usage: test_service_soap_springboot_c7_24.py          Exit codes: 0 pass | 1 failure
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
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-soap-to-springboot-c7-24", "scripts"))
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c7_24_springboot_soap_test as e2e  # noqa: E402  (its synthetic rules)
import c7_24_service_soap_spec as spec  # noqa: E402


def cats():
    return copy.deepcopy(e2e.extract()["categories"])


def specs(c=None):
    c = c or cats()
    return {s["name"]: s for s in (spec.map_service(i, c, None) for i in c["services"])}


def test_spec_operation_parameters_faults():
    g = specs()["GetOrder"]
    assert g["endpoint_path"] == "/prweb/PRSOAPServlet/SOAP/ShopSoap/Orders/GetOrder" and g["operation"] == "GetOrder"
    assert g["namespace"] == "urn:PegaRULES:SOAP.ShopSoap:Orders" and g["style"] == "document" and not g["one_way"]
    assert [(p["name"], p["type"], p["xsd_type"], p["variable"]) for p in g["request"]] == [
        ("orderId", "Long", "xsd:long", "orderId"), ("includeItems", "Boolean", "xsd:boolean", "includeItems"), ("Order_Note", "String", "xsd:string", "OrderNote")]
    assert g["request"][2]["pega_name"] == "Order Note"  # a Pega name with a space is a valid XML name
    assert [h["name"] for h in g["request_headers"]] == ["TraceId"] and [h["name"] for h in g["response_headers"]] == ["ServerNode"]
    assert [(p["name"], p["type"]) for p in g["response"]] == [("status", "String"), ("total", "BigDecimal"), ("itemCount", "Long")]
    assert g["activity_params"] == {"channel": "soap"}
    assert [(f["kind"], f["variable"], f["map_from"], f["map_from_key"]) for f in g["faults"]] == [("when", "OrderBlocked", "Constant", "order is blocked")]
    assert specs()["Log"]["one_way"] and not specs()["Boom"]["one_way"]
    assert g["auth"]["type"] == "Basic" and g["auth"]["requires_authentication"]
    assert any("OrderBlocked" in u and "when rule" in u for u in g["unresolved"]) and any("GetOrderDetails" in u for u in g["unresolved"])
    assert any("target namespace urn:PegaRULES:SOAP.ShopSoap:Orders" in n and "[doc]" in n for n in g["notes"])  # the documented default namespace
    assert any("[unverified] WS-Security" in n for n in g["notes"])  # facts the Pega help does not give are marked


def test_spec_reports_unsupported_and_missing():
    c = cats()
    c["services"][0]["properties"]["pyStyleUse"] = "RPC/encoded"
    assert any("RPC/encoded" in u for u in specs(c)["GetOrder"]["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyStyleUse"] = "RPC/literal"
    assert specs(c)["GetOrder"]["style"] == "rpc"
    c = cats()
    del c["services"][0]["properties"]["pyStyleUse"]
    s = specs(c)["GetOrder"]
    assert s["style"] == "document" and any("style and use are not found" in n for n in s["notes"])
    c = cats()
    c["services"][0]["properties"]["pyExecutionMode"] = "Execute asynchronously (queue for execution)"
    assert any("queues the request" in u for u in specs(c)["GetOrder"]["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyWSSecurityProfile"] = "Profile1"
    assert any("WS-Security" in u for u in specs(c)["GetOrder"]["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyFaultConditions"].append({"pyConditionType": "Queue When", "pyConditionKey": "Q"})
    c["services"][0]["properties"]["pyFaultConditions"].append({"pyConditionType": "Mapping Error", "pyMapFrom": "Constant", "pyMapFromKey": "bad"})
    f = specs(c)["GetOrder"]
    assert [x["kind"] for x in f["faults"]] == ["when", "queue_when", "mapping_error"] and any("Queue When" in u for u in f["unresolved"])
    c = cats()
    c["service_packages"] = []
    assert any("not in the archive" in u for u in specs(c)["GetOrder"]["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyRequestParameters"][0]["pyDataType"] = "Weird"
    assert any("xsd:string used" in n for n in specs(c)["GetOrder"]["notes"])
    c = cats()  # an Email-style rule keeps the response inside its conditions
    P = c["services"][1]["properties"]
    P["pyResponseConditions"] = [{"pyConditionType": "default", "pyResponseParameters": [e2e.out("ok", "Param.ok")], "pyResponseHeaders": []}]
    assert [p["name"] for p in specs(c)["Log"]["response"]] == ["ok"]


def gen(spec_obj, extra=None):
    d = tempfile.mkdtemp(prefix="soap-gen-")
    sp = os.path.join(d, "spec.json")
    json.dump(spec_obj, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_soap.py"), sp, "--out-dir", os.path.join(d, "p")] + (extra or []),
                       capture_output=True, text=True)
    return d, r


def read(d, rel):
    return open(os.path.join(d, "p", rel), encoding="utf-8").read()


def spec_obj(c=None):
    return {"services": list(specs(c).values())}


def test_generated_project():
    d, r = gen(spec_obj())
    assert r.returncode == 0, r.stderr
    b = "src/main/java/com/example/pega/"
    w = read(d, "src/main/resources/wsdl/ShopSoap.wsdl")
    root = ET.fromstring(w)
    ns = {"w": "http://schemas.xmlsoap.org/wsdl/"}
    assert sorted(o.get("name") for o in root.findall("w:portType/w:operation", ns)) == ["Boom", "GetOrder", "Log", "Slow"]
    assert root.get("targetNamespace") == "urn:PegaRULES:SOAP.ShopSoap:Orders" and 'name="Order_Note"' in w and 'type="xsd:long"' in w
    log_op = [o for o in root.findall("w:portType/w:operation", ns) if o.get("name") == "Log"][0]
    assert log_op.find("w:output", ns) is None  # one-way: no output message
    assert 'soap:header message="tns:GetOrderRequestMsg" part="TraceId"' in w and 'soap:header message="tns:GetOrderResponseMsg" part="ServerNode"' in w
    ep = read(d, b + "soap/GetOrderEndpoint.java")
    assert '@PayloadRoot(namespace = NS, localPart = "GetOrder")' in ep and 'SoapSupport.value(request, "orderId", "Long")' in ep
    assert 'SoapSupport.header(ctx, "TraceId")' in ep and 'SoapSupport.setHeader(ctx, NS, "ServerNode", result.get("serverNode"))' in ep
    assert 'ACTIVITY_PARAMS.put("channel", "soap");' in ep and 'throw new ServiceFaultException("order is blocked")' in ep and "ProcessInvocationException" in ep
    assert "@ResponsePayload" in ep and "public Element handle" in ep
    log = read(d, b + "soap/LogEndpoint.java")
    assert "public void handle" in log and "@ResponsePayload" not in log
    cfg = read(d, b + "soap/WebServiceConfig.java")
    assert '"/prweb/PRSOAPServlet/*"' in cfg and "setTransformWsdlLocations(true)" in cfg and 'wsdl/ShopSoap.wsdl' in cfg and "SOAP_12" not in cfg
    wk = read(d, b + "worker/SoapWorkers.java")
    assert '@ExternalTaskSubscription("pega.activity.GetOrderDetails")' in wk and "runner.handler(this::runGetOrderDetails)" in wk and "ExternalTaskHandler" in wk and "@JobWorker" not in wk and "io.camunda" not in wk and "JavaDelegate" not in wk
    assert "UnsupportedOperationException" in wk  # an activity that is not in the archive fails closed
    wd = os.listdir(os.path.join(d, "p", "src/main/java/com/example/pega/worker"))
    assert "ActivityTaskRunner.java" in wd and "WorkerConfig.java" in wd and "ExternalTaskSubscriber.java" not in wd
    rn = read(d, b + "worker/ActivityTaskRunner.java")
    assert "handleFailure(task, String.valueOf(e.getMessage()), details(e), retries, " in rn and "getRetries()" in rn and "- 1)" in rn
    yml = read(d, "src/main/resources/application.yml")
    assert "async-response-timeout: ${pega.worker.long-poll-ms}" in yml and "base-url: ${pega.engine-rest-url}" in yml and "lock-duration" in yml and "max-tasks" in yml
    inv = read(d, b + "camunda/EngineProcessInvoker.java")
    assert "ENGINE_REST_USER" in yml and "ENGINE_REST_PASSWORD" in yml and "ENGINE_REST_BASIC" not in yml and "long-poll-ms: 1000" in yml
    assert "engine-rest-user" in inv and "ENGINE_REST_BASIC" not in inv and "engine-rest-basic" not in inv
    wc = read(d, b + "worker/WorkerConfig.java")
    assert "BasicAuthProvider(user, password)" in wc and "engine-rest-basic" not in wc
    assert "/process-definition/key/" in inv and "/history/process-instance/" in inv and "/history/variable-instance" in inv and "/deployment/create" in inv
    bp = read(d, "src/main/resources/bpmn/PegaSoap_ShopSoap_Orders_GetOrder.bpmn")
    assert 'camunda:historyTimeToLive="P7D"' in bp and 'camunda:type="external"' in bp and 'camunda:topic="pega.activity.GetOrderDetails"' in bp and "zeebe" not in bp
    ET.fromstring(bp)
    pom = read(d, "pom.xml")
    assert "spring-boot-starter-web-services" in pom and "<version>3.5.5</version>" in pom and "camunda-bpm-spring-boot-starter-external-task-client" in pom and "org.camunda.bpm.springboot" in pom and "<version>7.24.0</version>" in pom
    assert "jakarta.xml.bind-api" in pom and "jaxb-runtime" in pom and "io.camunda" not in pom and "<java.version>17</java.version>" in pom
    sec = read(d, b + "config/SecurityConfig.java")  # package says Basic and requires authentication
    assert "httpBasic" in sec and "${pega.security.basic.username}" in sec and "PEGA_BASIC_USER" in read(d, "src/main/resources/application.yml") and "ENGINE_REST_URL" in read(d, "src/main/resources/application.yml")
    assert len(os.listdir(os.path.join(d, "p", "src/main/resources/bpmn"))) == 4 and "@@" not in pom + read(d, "README.md")
    d2, _ = gen(spec_obj())
    cmp = filecmp.dircmp(os.path.join(d, "p"), os.path.join(d2, "p"))
    assert not cmp.diff_files and not cmp.left_only


def test_soap12_rpc_and_authentication_modes():
    d, r = gen(spec_obj(), ["--soap-version", "1.2"])
    assert r.returncode == 0 and "SOAP_12" in read(d, "src/main/java/com/example/pega/soap/WebServiceConfig.java")
    assert "wsdl/soap12/" in read(d, "src/main/resources/wsdl/ShopSoap.wsdl")
    c = cats()
    for s in c["services"]:
        s["properties"]["pyStyleUse"] = "RPC/literal"
    d, r = gen(spec_obj(c))
    w = read(d, "src/main/resources/wsdl/ShopSoap.wsdl")
    assert r.returncode == 0 and 'style="rpc"' in w and '<wsdl:part name="orderId" type="xsd:long"/>' in w and 'namespace="urn:PegaRULES:SOAP.ShopSoap:Orders"' in w
    d, r = gen(spec_obj(), ["--auth", "oauth2"])
    assert r.returncode == 0 and "oauth2ResourceServer" in read(d, "src/main/java/com/example/pega/config/SecurityConfig.java")
    d, r = gen(spec_obj(), ["--auth", "none"])
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/config"))
    c = cats()
    c["service_packages"][0]["summary"]["requires_authentication"] = "false"
    d, r = gen(spec_obj(c))
    assert r.returncode == 0 and not os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/config"))  # open, as Pega had it
    c = cats()
    c["service_packages"][0]["summary"]["authentication"] = "Custom authentication"
    d, r = gen(spec_obj(c))
    assert r.returncode == 4 and "Custom authentication" in r.stderr and "AuthService" in r.stderr
    c = cats()
    c["service_packages"] = []
    d, r = gen(spec_obj(c))
    assert r.returncode == 4 and "authentication not in the archive" in r.stderr
    d, r = gen({"services": [dict(s, activity=None) for s in specs().values()]})
    assert r.returncode == 3
    d, r = gen(spec_obj(), ["--java-package", "Bad.Pkg"])
    assert r.returncode == 2
    d, r = gen(spec_obj(), ["--service", "Log"])
    assert r.returncode == 0 and os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/soap/LogEndpoint.java")) \
        and not os.path.exists(os.path.join(d, "p", "src/main/java/com/example/pega/soap/GetOrderEndpoint.java"))
    d = tempfile.mkdtemp()
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_soap.py"), os.path.join(d, "none.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2


def activity_extract():
    """A synthetic activity_logic category: GetOrderDetails has a convertible Property-Set and a Java step (not converted: fails closed at run time)."""
    step = {"page": None, "description": None, "params": {}, "pass_params": False, "when": None, "transition": None, "repeat": None, "java": None, "children": []}
    a = {"name": "GetOrderDetails", "class": "Shop-Work-Order", "ruleset": None, "type": None, "steps": [
        dict(step, n=1, method="Property-Set", assign=[["Param.status", '"OK:" + Param.orderId']]),
        dict(step, n=2, method="Java", assign=[], java="int x = 1;")]}
    ex = e2e.extract()
    ex["categories"]["activity_logic"] = [{"key": "k", "class": "RULE-OBJ-ACTIVITY", "name": "GetOrderDetails", "summary": a, "properties": {}}]
    return ex


def test_activities_become_external_task_workers_and_fail_closed():
    d = tempfile.mkdtemp(prefix="soap-act-")
    ex = os.path.join(d, "extract.json")
    json.dump(activity_extract(), open(ex, "w"))
    d2, r = gen(spec_obj(), ["--activities", ex])
    assert r.returncode == 0, r.stderr
    b = "src/main/java/com/example/pega/"
    wk = read(d2, b + "worker/SoapWorkers.java")
    assert "public Map<String, Object> runGetOrderDetails(Map<String, Object> variables)" in wk and "Pega.run(Activities::" in wk
    assert '@ExternalTaskSubscription("pega.activity.GetOrderDetails")' in wk and "runner.handler(this::runGetOrderDetails)" in wk and "PegaStore store" in wk
    assert "@JobWorker" not in wk and "io.camunda" not in wk
    assert "UnsupportedOperationException" in wk  # LogEvent, NotMigrated, SlowOne are not in the archive: stubs that throw
    assert os.path.exists(os.path.join(d2, "p", b + "activity", "PegaClipboard.java")) and os.path.exists(os.path.join(d2, "p", "activity-conversion.json"))
    rep = json.load(open(os.path.join(d2, "p", "activity-conversion.json")))
    assert [x["status"] for x in rep[0]["steps"]] == ["converted", "not converted"] or any(x["status"] != "converted" for x in rep[0]["steps"])
    assert "NotConverted" in read(d2, b + "activity/Activities.java") and "not converted" in read(d2, "README.md")
    d3, _ = gen(spec_obj(), ["--activities", ex])
    cmp = filecmp.dircmp(os.path.join(d2, "p"), os.path.join(d3, "p"))
    assert not cmp.diff_files and not cmp.left_only  # deterministic


def test_isolation_and_data_tables():
    for f in os.listdir(SK):
        if f.endswith((".py", ".json")):
            t = open(os.path.join(SK, f), encoding="utf-8").read()
            assert "c8_9" not in t and "c8_9_tools" not in t and "PEGA_TOOLS" not in t, f
    for root, _, files in os.walk(os.path.join(SK, "..", "assets")):
        for f in files:
            t = open(os.path.join(root, f), encoding="utf-8").read()
            assert "io.camunda" not in t and "zeebe" not in t.lower() and "c8_9" not in t, f
    # lookup tables are data: a new XSD type or authentication type in the JSON changes behaviour without a code change
    assert set(spec.XSD) >= {"string", "integer", "decimal", "datetime"} and spec.fault_kind("Mapping Error") == "mapping_error" and spec.fault_kind("???") == "other"
    c = cats()
    c["services"][0]["properties"]["pyRequestParameters"][0]["pyDataType"] = "Integer"
    assert specs(c)["GetOrder"]["request"][0]["xsd_type"] == spec.TABLES["xsd_types"]["integer"][0]
    c = cats()
    c["service_packages"][0]["summary"]["authentication"] = "OAuth 2.0"
    d, r = gen(spec_obj(c))
    assert r.returncode == 4 and "REST only" in r.stderr  # [doc] OAuth 2.0 is not an authentication type of a SOAP package
    d, r = gen(spec_obj(c), ["--auth", "oauth2"])
    assert r.returncode == 0 and "oauth2ResourceServer" in read(d, "src/main/java/com/example/pega/config/SecurityConfig.java")


def test_documented_fields_from_the_help_tables():
    # custom target namespace and the default urn:PegaRULES:SOAP.<package>:<class>
    c = cats()
    assert spec.map_service(c["services"][0], c, "urn:acme:shop")["namespace"] == "urn:acme:shop"
    # the four execution modes of the Pega help
    for mode, one_way, queued in (("Execute synchronously", False, False), ("Execute synchronously (one-way operation)", True, False),
                                  ("Execute asynchronously (queue for execution)", False, True), ("One-way operation (queue for execution)", True, True)):
        c = cats()
        c["services"][0]["properties"]["pyExecutionMode"] = mode
        g = specs(c)["GetOrder"]
        assert g["one_way"] == one_way and any("queues the request" in u for u in g["unresolved"]) == queued, mode
    c = cats()
    del c["services"][0]["properties"]["pyExecutionMode"]
    assert any("[unverified] the default execution mode" in n for n in specs(c)["GetOrder"]["notes"])
    # Map To / Map From: credentials never reach the process, a constant response value, an unsupported mapping is reported
    c = cats()
    P = c["services"][0]["properties"]
    P["pyRequestParameters"].append(e2e.row("secret", "Param.secret", pyMapTo="Password"))
    P["pyRequestParameters"].append(e2e.row("doc", "Param.doc", "XML Page", pyMapTo="XML ParseRule"))
    P["pyResponseParameters"].append({"pyParameterName": "version", "pyDataType": "string", "pyMapFrom": "Constant", "pyMapFromKey": "v1"})
    P["pyResponseParameters"].append({"pyParameterName": "blob", "pyDataType": "string", "pyMapFrom": "XML Stream", "pyMapFromKey": "S"})
    P["pyFaultConditions"] += [{"pyConditionType": "Service Error", "pyMapFrom": "Constant", "pyMapFromKey": "service is down"},
                               {"pyConditionType": "Mapping Error", "pyMapFrom": "Constant", "pyMapFromKey": "bad request"},
                               {"pyConditionType": "Security Error", "pyMapFrom": "Constant", "pyMapFromKey": "no"}]
    P["pySOAPActionURI"] = "urn:acme#GetOrder"
    g = specs(c)["GetOrder"]
    assert {p["name"]: p["handling"] for p in g["request"]}["secret"] == "credential" and any("Password" in n or "credentials" in n for n in g["notes"])
    assert any("XML Page" in n and "carried as text" in n for n in g["notes"]) and any("XML Stream" in n for n in g["notes"])
    assert g["soap_action"] == "urn:acme#GetOrder" and any("Security Error" in u for u in g["unresolved"])
    d, r = gen(spec_obj(c))
    assert r.returncode == 0, r.stderr
    ep = read(d, "src/main/java/com/example/pega/soap/GetOrderEndpoint.java")
    assert '"secret"' not in ep  # no credential in the process variables
    assert 'out.put("version", "v1");' in ep and 'throw new ServiceFaultException("service is down")' in ep and 'throw new MappingFaultException("bad request")' in ep
    assert 'soapAction="urn:acme#GetOrder"' in read(d, "src/main/resources/wsdl/ShopSoap.wsdl")
    # two service classes of one package: one WSDL (and namespace) per class
    c = cats()
    c["services"][1]["properties"]["pyCusClass"] = "Audit"
    d, r = gen(spec_obj(c))
    assert r.returncode == 0 and os.path.exists(os.path.join(d, "p", "src/main/resources/wsdl/ShopSoap_Orders.wsdl"))         and 'targetNamespace="urn:PegaRULES:SOAP.ShopSoap:Audit"' in read(d, "src/main/resources/wsdl/ShopSoap_Audit.wsdl")


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="soap-spec-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.extract(), open(ex, "w"))
    cli = [sys.executable, "-I", os.path.join(SK, "c7_24_service_soap_spec.py"), ex, "--out", os.path.join(d, "s.json")]
    assert subprocess.run(cli, capture_output=True, text=True).returncode == 0
    assert [s["name"] for s in json.load(open(os.path.join(d, "s.json")))["services"]] == ["Boom", "GetOrder", "Log", "Slow"]
    assert subprocess.run(cli + ["--service", "nope"], capture_output=True, text=True).returncode == 3
    assert subprocess.run(cli[:3] + [os.path.join(d, "x.json"), "--out", d], capture_output=True, text=True).returncode == 2


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("service SOAP -> Spring Boot (Camunda 7.24) tests passed")
