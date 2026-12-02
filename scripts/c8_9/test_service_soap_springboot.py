#!/usr/bin/env python3
"""Unit tests of skills/pega-service-soap-to-springboot (service_soap_spec.py, gen_springboot_soap.py). Synthetic rules only; no Maven and no
Camunda (compiled and running behaviour: c8run_springboot_soap_test.py).

Usage: test_service_soap_springboot.py          Exit codes: 0 pass | 1 failure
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
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-soap-to-springboot", "scripts"))
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c8run_springboot_soap_test as e2e  # noqa: E402  (its synthetic rules)
import service_soap_spec as spec  # noqa: E402


def cats():
    return copy.deepcopy(e2e.extract()["categories"])


def specs(c=None):
    c = c or cats()
    return {s["name"]: s for s in (spec.map_service(i, c, "urn:pega:soap") for i in c["services"])}


def test_spec_operation_parameters_faults():
    g = specs()["GetOrder"]
    assert g["endpoint_path"] == "/prweb/PRSOAPServlet/SOAP/ShopSoap/Orders/GetOrder" and g["operation"] == "GetOrder"
    assert g["namespace"] == "urn:pega:soap:ShopSoap" and g["style"] == "document" and not g["one_way"]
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
    assert any("namespace" in u for u in g["unresolved"])  # the Pega target namespace is not known: reported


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
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot_soap.py"), sp, "--out-dir", os.path.join(d, "p")] + (extra or []),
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
    assert sorted(o.get("name") for o in root.findall("w:portType/w:operation", ns)) == ["Boom", "GetOrder", "Log"]
    assert root.get("targetNamespace") == "urn:pega:soap:ShopSoap" and 'name="Order_Note"' in w and 'type="xsd:long"' in w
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
    assert '@JobWorker(type = "pega.activity.GetOrderDetails")' in read(d, b + "worker/SoapWorkers.java")
    pom = read(d, "pom.xml")
    assert "spring-boot-starter-web-services" in pom and "<version>4.0.9</version>" in pom and "<httpclient5.version>5.6.5</httpclient5.version>" in pom
    sec = read(d, b + "config/SecurityConfig.java")  # package says Basic and requires authentication
    assert "httpBasic" in sec and "${pega.security.basic.username}" in sec and "PEGA_BASIC_USER" in read(d, "src/main/resources/application.yml")
    assert len(os.listdir(os.path.join(d, "p", "src/main/resources/bpmn"))) == 3 and "@@" not in pom + read(d, "README.md")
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
    assert r.returncode == 0 and 'style="rpc"' in w and '<wsdl:part name="orderId" type="xsd:long"/>' in w and 'namespace="urn:pega:soap:ShopSoap"' in w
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
    assert r.returncode == 4 and "not supported by this generator" in r.stderr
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
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot_soap.py"), os.path.join(d, "none.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="soap-spec-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.extract(), open(ex, "w"))
    cli = [sys.executable, "-I", os.path.join(SK, "service_soap_spec.py"), ex, "--out", os.path.join(d, "s.json")]
    assert subprocess.run(cli, capture_output=True, text=True).returncode == 0
    assert [s["name"] for s in json.load(open(os.path.join(d, "s.json")))["services"]] == ["Boom", "GetOrder", "Log"]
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
    print("service SOAP -> Spring Boot (Camunda 8.9) tests passed")
