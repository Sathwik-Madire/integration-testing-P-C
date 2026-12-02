#!/usr/bin/env python3
"""Acceptance test of skills/pega-service-soap-to-springboot on a real Camunda 8 Run 8.9 (synthetic Pega rules only).

No archive available contains a Service-SOAP rule, so the test builds one shaped like the rows that Service-REST and Service-Email rules
store (a package with Basic authentication, three operations: GetOrder with typed parameters, a SOAP header, a response header and a When
fault; Log, one-way; Boom, whose activity is never implemented), then:
  service_soap_spec.py -> gen_springboot_soap.py -> the activities are implemented (the part written by hand) ->
  mvn verify (compiles on Spring Boot 4 + Spring Web Services + the Camunda 8.9 starter, runs the generated tests) -> java -jar ->
  real SOAP over HTTP: the WSDL (with the real address), 401 without credentials, a typed request answered with its response and
  response header, an invalid value as a Client fault, a When fault as a Server fault, a one-way operation, an unimplemented activity as a
  Server fault after the engine timeout.

Usage: c8run_springboot_soap_test.py [--c8run http://localhost:8080] [--keep DIR]    (c8run running; Maven and Java 17+)
Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-soap-to-springboot", "scripts"))
NS = "urn:pega:soap:ShopSoap"


def row(name, key, dtype="String", **kw):
    return {"pyParameterName": name, "pyDataType": dtype, "pyMapTo": "Clipboard", "pyMapToKey": key, "pxObjClass": "Embed-InterfaceParameter", **kw}


def out(name, key, dtype="String"):
    return {"pyParameterName": name, "pyDataType": dtype, "pyMapFrom": "Clipboard", "pyMapFromKey": key, "pxObjClass": "Embed-InterfaceParameter"}


def soap_rule(method, props):
    P = {"pyRuleName": method, "pyCusPackage": "ShopSoap", "pyCusClass": "Orders", "pyCusMethod": method, "pyPrimaryPageClass": "Shop-Work-Order",
         "pyExecutionMode": "Execute synchronously", "pyStyleUse": "Document/literal"}
    P.update(props)
    return {"key": "RULE-SERVICE-SOAP SHOPSOAP ORDERS!%s #20261201T000000.000 GMT" % method.upper(), "class": "RULE-SERVICE-SOAP",
            "name": "SHOPSOAP ORDERS!%s" % method.upper(), "ruleset": "Shop", "summary": {}, "properties": P}


def extract():
    get = soap_rule("GetOrder", {
        "pyServiceActivity": "GetOrderDetails", "pyServiceActivityParams": {"pyTempPlaceHolder": "x", "channel": "soap"},
        "pyRequestHeaders": [row("TraceId", "Param.TraceId")],
        "pyRequestParameters": [row("orderId", "Param.orderId", "Integer"), row("includeItems", "Param.includeItems", "Boolean"),
                                row("Order Note", ".OrderNote")],
        "pyResponseHeaders": [out("ServerNode", "Param.serverNode")],
        "pyResponseParameters": [out("status", "Param.status"), out("total", "Param.total", "Decimal"), out("itemCount", "Param.itemCount", "Integer")],
        "pyFaultConditions": [{"pyConditionType": "When", "pyConditionKey": "OrderBlocked", "pyMapFrom": "Constant", "pyMapFromKey": "order is blocked"}]})
    log = soap_rule("Log", {"pyServiceActivity": "LogEvent", "pyExecutionMode": "Execute synchronously (one-way operation)",
                            "pyRequestParameters": [row("message", "Param.message")]})
    boom = soap_rule("Boom", {"pyServiceActivity": "NotMigrated", "pyRequestParameters": [row("x", "Param.x")], "pyResponseParameters": [out("y", "Param.y")]})
    pkg = {"key": "DATA-ADMIN-SERVICEPACKAGE SHOPSOAP", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "SHOPSOAP", "ruleset": None,
           "summary": {"authentication": "Basic", "requires_authentication": "true", "access_group": "Shop:Users", "processing_mode": "stateless"},
           "properties": {"pyServicePackage": "ShopSoap", "pyAuthenticationType": "Basic", "pyRequiresAuthentication": "true"}}
    return {"categories": {"services": [get, log, boom], "service_packages": [pkg]}}


IMPLEMENTATIONS = {
    "GetOrderDetails": '''Object id = variables.get("orderId");
        if (id instanceof Number n && n.longValue() == 666L) {  // the engine returns small numbers as Integer: compare as numbers
            return Map.of("OrderBlocked", true, "faultString", "order is blocked");
        }
        return Map.of("status", "SHIPPED:" + id + ":" + variables.get("includeItems") + ":" + variables.get("channel") + ":" + variables.get("TraceId")
                + ":" + variables.get("OrderNote"), "total", new java.math.BigDecimal("19.90"), "itemCount", 3, "serverNode", "node-1");''',
    "LogEvent": 'return Map.of();',
}


def run(cmd, cwd=None, timeout=900):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def post(url, body, headers=None, timeout=40):
    req = urllib.request.Request(url, data=body.encode(), method="POST", headers={"Content-Type": "text/xml; charset=utf-8", "SOAPAction": '""', **(headers or {})})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode(), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), time.time() - t


def envelope(body, header=""):
    return ('<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header>%s</soapenv:Header><soapenv:Body>%s</soapenv:Body>'
            '</soapenv:Envelope>' % (header, body))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run", default="http://localhost:8080")
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    try:
        urllib.request.urlopen(a.c8run + "/v2/topology", timeout=5).read()
    except OSError as e:
        print("error: Camunda not reachable at %s (%s)" % (a.c8run, e), file=sys.stderr)
        return 3
    work = a.keep or tempfile.mkdtemp(prefix="springboot-soap-")
    os.makedirs(work, exist_ok=True)
    ex, spec, proj = os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project")
    json.dump(extract(), open(ex, "w"))
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)
    r = run([sys.executable, "-I", os.path.join(SK, "service_soap_spec.py"), ex, "--out", spec])
    expect(r.returncode == 0, "spec: 3 Service-SOAP rules read from the parser output")
    s = {x["name"]: x for x in json.load(open(spec))["services"]}
    g = s["GetOrder"]
    expect(g["endpoint_path"] == "/prweb/PRSOAPServlet/SOAP/ShopSoap/Orders/GetOrder" and g["style"] == "document" and not g["one_way"], "spec: Pega endpoint form, Document/literal found by value")
    expect([p["name"] for p in g["request"]] == ["orderId", "includeItems", "Order_Note"] and g["request"][0]["type"] == "Long" and g["request"][2]["pega_name"] == "Order Note",
           "spec: typed request parameters (a name with a space becomes a valid XML name)")
    expect(s["Log"]["one_way"] and [f["kind"] for f in g["faults"]] == ["when"], "spec: one-way execution mode and the When fault found")
    r = run([sys.executable, "-I", os.path.join(SK, "gen_springboot_soap.py"), spec, "--out-dir", proj])
    expect(r.returncode == 0, "generate: project written (%s)" % (r.stderr.splitlines() or [""])[0][:80])
    wf = os.path.join(proj, "src", "main", "java", "com", "example", "pega", "worker", "SoapWorkers.java")
    t = open(wf, encoding="utf-8").read()
    for act, code in IMPLEMENTATIONS.items():
        t = re.sub(r"(run%s\([^)]*\) \{\s*)throw new UnsupportedOperationException\([^;]*;" % act, lambda m: m.group(1) + code.replace("\\", "\\\\"), t)
    open(wf, "w", encoding="utf-8").write(t)
    r = run(["mvn", "-B", "-q", "verify"], cwd=proj)
    expect(r.returncode == 0, "maven verify: compiles on Spring Boot 4 + Spring Web Services + Camunda starter; generated tests pass")
    if r.returncode != 0:
        print(r.stdout[-4000:], r.stderr[-1500:])
        return 1
    with socket.socket() as sk:
        sk.bind(("127.0.0.1", 0))
        port = sk.getsockname()[1]
    env = dict(os.environ, PORT=str(port), PEGA_CAMUNDA_REQUEST_TIMEOUT="PT6S", PEGA_BASIC_USER="svc", PEGA_BASIC_PASSWORD="s3cret", CAMUNDA_REST_ADDRESS=a.c8run)
    log = open(os.path.join(work, "app.log"), "w")
    app = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-soap-0.1.0.jar")], env=env, stdout=log, stderr=subprocess.STDOUT)
    base = "http://127.0.0.1:%d/prweb/PRSOAPServlet" % port
    auth = {"Authorization": "Basic " + base64.b64encode(b"svc:s3cret").decode()}
    ep = base + "/SOAP/ShopSoap/Orders/GetOrder"
    try:
        up = False
        for _ in range(90):
            if app.poll() is not None:
                break
            try:
                urllib.request.urlopen(urllib.request.Request(base + "/ShopSoap.wsdl", headers=auth), timeout=3).read()
                up = True
                break
            except urllib.error.HTTPError:
                up = True
                break
            except OSError:
                time.sleep(1)
        expect(up, "app: started (Spring Boot 4 + Spring Web Services, processes deployed to c8run)")
        if not up:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1
        wsdl = urllib.request.urlopen(urllib.request.Request(base + "/ShopSoap.wsdl", headers=auth), timeout=10).read().decode()
        ET.fromstring(wsdl)
        expect('operation name="GetOrder"' in wsdl and 'operation name="Boom"' in wsdl and ("127.0.0.1:%d" % port) in wsdl, "WSDL: served, lists the operations, SOAP address follows the request URL")
        st, *_ = post(ep, envelope("<GetOrder xmlns='%s'><orderId>42</orderId></GetOrder>" % NS))
        expect(st == 401, "auth: no credentials -> 401")
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>42</orderId><includeItems>true</includeItems><Order_Note>fragile</Order_Note></GetOrder>" % NS,
                                        "<TraceId xmlns='%s'>t-9</TraceId>" % NS), auth)
        root = ET.fromstring(body) if st == 200 else None
        txt = lambda n: (root.find(".//{%s}GetOrderResponse/%s" % (NS, n)).text if root is not None else None)
        expect(st == 200 and txt("status") == "SHIPPED:42:true:soap:t-9:fragile" and txt("total") is not None and float(txt("total")) == 19.9 and txt("itemCount") == "3",
               "GetOrder: typed parameters, SOAP header and activity parameter reached the activity; response built (HTTP %s %.1fs) %s" % (st, t, body[:260]))
        expect(root is not None and root.find(".//{%s}ServerNode" % NS) is not None and root.find(".//{%s}ServerNode" % NS).text == "node-1", "GetOrder: response SOAP header from the result")
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>abc</orderId></GetOrder>" % NS), auth)
        expect(st == 500 and "Client" in body and "orderId" in body, "invalid value: Client fault (Mapping Error), HTTP 500")
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>666</orderId></GetOrder>" % NS), auth)
        expect(st == 500 and "Server" in body and "order is blocked" in body, "When fault: the rule's boolean became a Server fault with the configured text, HTTP 500 (got HTTP %s %s)" % (st, body[:200]))
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Log", envelope("<Log xmlns='%s'><message>hi</message></Log>" % NS), auth)
        expect(st in (200, 202) and "Fault" not in body, "one-way operation: accepted, no response body (HTTP %s)" % st)
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Boom", envelope("<Boom xmlns='%s'><x>1</x></Boom>" % NS), auth)
        expect(st == 500 and "Server" in body and 5 <= t <= 14, "not implemented activity: Server fault after the engine timeout (%.1fs), no hang" % t)
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Nope", envelope("<Nope xmlns='%s'/>" % NS), auth)
        expect(st == 404, "unknown operation: HTTP 404 (Spring Web Services: no endpoint for that first Body element) (got HTTP %s)" % st)
    finally:
        app.terminate()
        try:
            app.wait(15)
        except subprocess.TimeoutExpired:
            app.kill()
        log.close()
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
