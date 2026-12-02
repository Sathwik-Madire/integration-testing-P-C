#!/usr/bin/env python3
"""Acceptance test of skills/c7_24/pega-service-soap-to-springboot-c7-24 on a real Camunda Run 7.24 (synthetic Pega rules only).

The synthetic extract is built from the documented Service-SOAP rule fields (package, class, method, request / response parameters and headers,
When fault, execution mode, service activity, service package authentication); nothing of any real archive is used. Services: GetOrder (typed
parameters, a SOAP header, a response header, a When fault), Log (one-way), Boom (its activity is never implemented: fails closed), Slow (its
activity outlives the timeout). Flow:
  c7_24_service_soap_spec.py -> c7_24_gen_springboot_soap.py -> the activities are implemented (the part written by hand) ->
  mvn verify (compiles on Spring Boot 3.5.5 + Spring Web Services + the external task client, runs the generated unit tests) -> Camunda Run 7.24
  (start.bat --rest) -> java -jar -> real SOAP over HTTP: WSDL, 401 without / with bad credentials, success with response mapping and header,
  malformed envelope and invalid value as faults with no process started, When fault, one-way, failing activity (fault + incident), timeout
  (fault + the instance cancelled), unknown operation, engine down (fault, no hang) and recovery (the engine lost its in-memory deployments).

Usage: c7_24_springboot_soap_test.py [--c7run-dir DIR] [--engine-port 8095] [--app-port 18095] [--keep DIR]
Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-soap-to-springboot-c7-24", "scripts"))
NS = "urn:PegaRULES:SOAP.ShopSoap:Orders"
KEY = "PegaSoap_ShopSoap_Orders_%s"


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
    slow = soap_rule("Slow", {"pyServiceActivity": "SlowOne", "pyRequestParameters": [row("x", "Param.x")], "pyResponseParameters": [out("y", "Param.y")]})
    pkg = {"key": "DATA-ADMIN-SERVICEPACKAGE SHOPSOAP", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "SHOPSOAP", "ruleset": None,
           "summary": {"authentication": "Basic", "requires_authentication": "true", "access_group": "Shop:Users", "processing_mode": "stateless"},
           "properties": {"pyServicePackage": "ShopSoap", "pyAuthenticationType": "Basic", "pyRequiresAuthentication": "true"}}
    return {"categories": {"services": [get, log, boom, slow], "service_packages": [pkg]}}


IMPLEMENTATIONS = {
    "GetOrderDetails": '''Object id = variables.get("orderId");
        if (id instanceof Number n && n.longValue() == 666L) {  // the engine returns small numbers as Integer: compare as numbers
            return Map.of("OrderBlocked", true, "faultString", "order is blocked");
        }
        return Map.of("status", "SHIPPED:" + id + ":" + variables.get("includeItems") + ":" + variables.get("channel") + ":" + variables.get("TraceId")
                + ":" + variables.get("OrderNote"), "total", new java.math.BigDecimal("19.90"), "itemCount", 3, "serverNode", "node-1");''',
    "LogEvent": 'return Map.of();',
    "SlowOne": 'try { Thread.sleep(15000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }\n        return Map.of("y", "late");',
}


def run(cmd, cwd=None, timeout=900):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def post(url, body, headers=None, timeout=60):
    req = urllib.request.Request(url, data=body.encode(), method="POST", headers={"Content-Type": "text/xml; charset=utf-8", "SOAPAction": '""', **(headers or {})})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode(), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), time.time() - t


def get_json(url):
    try:
        with urllib.request.urlopen(url, timeout=10) as r:
            return json.loads(r.read().decode() or "null")
    except (OSError, ValueError):
        return None


def envelope(body, header=""):
    return ('<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header>%s</soapenv:Header><soapenv:Body>%s</soapenv:Body>'
            '</soapenv:Envelope>' % (header, body))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c7run-dir", default="C:/Program Files/camunda/camunda-bpm-run-7.24.0")
    ap.add_argument("--engine-port", type=int, default=8095)
    ap.add_argument("--app-port", type=int, default=18095)
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    if not os.path.exists(os.path.join(a.c7run_dir, "start.bat")):
        print("error: no start.bat in %s" % a.c7run_dir, file=sys.stderr)
        return 3
    rest = "http://127.0.0.1:%d/engine-rest" % a.engine_port
    work = a.keep or tempfile.mkdtemp(prefix="c7-springboot-soap-")
    os.makedirs(work, exist_ok=True)
    ex, spec, proj = os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project")
    json.dump(extract(), open(ex, "w"))
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg, flush=True)
        if not cond:
            fails.append(msg)
    r = run([sys.executable, "-I", os.path.join(SK, "c7_24_service_soap_spec.py"), ex, "--out", spec])
    expect(r.returncode == 0, "spec: 4 Service-SOAP rules read from the parser output")
    s = {x["name"]: x for x in json.load(open(spec))["services"]}
    expect(s["GetOrder"]["endpoint_path"] == "/prweb/PRSOAPServlet/SOAP/ShopSoap/Orders/GetOrder" and s["Log"]["one_way"], "spec: Pega endpoint form, one-way found")
    r = run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_soap.py"), spec, "--out-dir", proj])
    expect(r.returncode == 0, "generate: project written (%s)" % (r.stderr.splitlines() or [""])[0][:80])
    wf = os.path.join(proj, "src", "main", "java", "com", "example", "pega", "worker", "SoapWorkers.java")
    t = open(wf, encoding="utf-8").read()
    for act, code in IMPLEMENTATIONS.items():
        t = re.sub(r"(run%s\([^)]*\) \{\s*)throw new UnsupportedOperationException\([^;]*;" % act, lambda m: m.group(1) + code.replace("\\", "\\\\"), t)
    open(wf, "w", encoding="utf-8").write(t)
    r = run(["mvn", "-B", "-q", "verify"], cwd=proj)
    expect(r.returncode == 0, "maven verify: compiles on Spring Boot 3.5.5 + Spring WS + external task client; generated unit tests pass")
    if r.returncode != 0:
        print(r.stdout[-5000:], r.stderr[-1500:])
        return 1
    procs = {"engine": None, "app": None}

    def kill(name):
        p = procs[name]
        if p is not None:
            subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
            try:
                p.wait(60)
            except subprocess.TimeoutExpired:
                pass
            procs[name] = None

    def start_engine():
        env = dict(os.environ, SERVER_PORT=str(a.engine_port), SPRING_DATASOURCE_URL="jdbc:h2:mem:svcsoap;DB_CLOSE_ON_EXIT=FALSE")
        procs["engine"] = subprocess.Popen(["cmd", "/c", os.path.join(a.c7run_dir, "start.bat"), "--rest"], cwd=a.c7run_dir, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def engine_up(timeout=180):
        end = time.time() + timeout
        while time.time() < end:
            if get_json(rest + "/version"):
                return True
            time.sleep(2)
        return False

    def count(name):
        c = get_json(rest + "/history/process-instance/count?processDefinitionKey=" + KEY % name)
        return c["count"] if c else -1
    base = "http://127.0.0.1:%d/prweb/PRSOAPServlet" % a.app_port
    auth = {"Authorization": "Basic " + base64.b64encode(b"svc:s3cret").decode()}
    ep = base + "/SOAP/ShopSoap/Orders/GetOrder"
    app_log = open(os.path.join(work, "app.log"), "w")
    try:
        start_engine()
        if not engine_up():
            print("error: Camunda Run 7.24 REST API not reachable at %s" % rest, file=sys.stderr)
            return 3
        env = dict(os.environ, PORT=str(a.app_port), PEGA_ENGINE_REQUEST_TIMEOUT="PT5S", PEGA_BASIC_USER="svc", PEGA_BASIC_PASSWORD="s3cret", ENGINE_REST_URL=rest)
        procs["app"] = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-soap-0.1.0.jar")], env=env, stdout=app_log, stderr=subprocess.STDOUT)
        up = False
        for _ in range(90):
            if procs["app"].poll() is not None:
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
        expect(up, "app: started (Spring Boot 3.5.5 + Spring Web Services; BPMN deployed to Camunda Run through /deployment/create)")
        if not up:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1
        defs = get_json(rest + "/process-definition?key=" + KEY % "GetOrder")
        expect(bool(defs) and defs[0].get("historyTimeToLive") is not None, "deployment: process definition on the engine with historyTimeToLive (%s)" % (defs[0].get("historyTimeToLive") if defs else None))
        wsdl = urllib.request.urlopen(urllib.request.Request(base + "/ShopSoap.wsdl", headers=auth), timeout=10).read().decode()
        ET.fromstring(wsdl)
        expect('operation name="GetOrder"' in wsdl and 'operation name="Boom"' in wsdl and ("127.0.0.1:%d" % a.app_port) in wsdl, "WSDL: served, lists the operations, SOAP address follows the request URL")
        good = envelope("<GetOrder xmlns='%s'><orderId>42</orderId></GetOrder>" % NS)
        before = count("GetOrder")
        st, *_ = post(ep, good)
        expect(st == 401, "auth: no credentials -> 401")
        st, *_ = post(ep, good, {"Authorization": "Basic " + base64.b64encode(b"svc:wrong").decode()})
        expect(st == 401 and count("GetOrder") == before, "auth: bad credentials -> 401, no process started")
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>42</orderId><includeItems>true</includeItems><Order_Note>fragile</Order_Note></GetOrder>" % NS,
                                        "<TraceId xmlns='%s'>t-9</TraceId>" % NS), auth)
        root = ET.fromstring(body) if st == 200 else None
        txt = lambda n: (root.find(".//{%s}GetOrderResponse/%s" % (NS, n)).text if root is not None else None)
        expect(st == 200 and txt("status") == "SHIPPED:42:true:soap:t-9:fragile" and txt("total") is not None and float(txt("total")) == 19.9 and txt("itemCount") == "3",
               "GetOrder: typed parameters, SOAP header and activity parameter reached the activity through the engine; response mapped (HTTP %s %.1fs) %s" % (st, t, body[:240]))
        expect(root is not None and root.find(".//{%s}ServerNode" % NS) is not None and root.find(".//{%s}ServerNode" % NS).text == "node-1", "GetOrder: response SOAP header from the result")
        expect(count("GetOrder") == before + 1, "GetOrder: exactly one process instance was started")
        before = count("GetOrder")
        st, body, t = post(ep, "<not-xml <<<", auth)
        expect(st in (400, 500) and count("GetOrder") == before and "SHIPPED" not in body, "malformed envelope: rejected (HTTP %s), no process started: %s" % (st, body[:120].replace("\n", " ")))
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>abc</orderId></GetOrder>" % NS), auth)
        expect(st == 500 and "Client" in body and "orderId" in body and count("GetOrder") == before, "invalid value: Client fault (Mapping Error), HTTP 500, no process started")
        st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>666</orderId></GetOrder>" % NS), auth)
        expect(st == 500 and "Server" in body and "order is blocked" in body, "When fault: the rule's boolean became a Server fault with the configured text (HTTP %s %s)" % (st, body[:160]))
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Log", envelope("<Log xmlns='%s'><message>hi</message></Log>" % NS), auth)
        expect(st in (200, 202) and "Fault" not in body, "one-way operation: accepted, no fault (HTTP %s)" % st)
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Boom", envelope("<Boom xmlns='%s'><x>1</x></Boom>" % NS), auth)
        inc = get_json(rest + "/incident?processDefinitionKeyIn=" + KEY % "Boom") or []
        expect(st == 500 and "Server" in body and t < 15 and len(inc) >= 1, "failing activity (not migrated): Server fault in %.1fs and an incident on the engine (%d): %s" % (t, len(inc), body[-160:].replace("\n", " ")))
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Slow", envelope("<Slow xmlns='%s'><x>1</x></Slow>" % NS), auth)
        time.sleep(1)
        hist = get_json(rest + "/history/process-instance?processDefinitionKey=" + KEY % "Slow") or [{}]
        expect(st == 500 and "Server" in body and "timeout" in body and 4 <= t <= 12 and hist[0].get("state") == "EXTERNALLY_TERMINATED",
               "timeout: Server fault after the engine timeout (%.1fs), the instance is cancelled (%s)" % (t, hist[0].get("state")))
        st, body, t = post(base + "/SOAP/ShopSoap/Orders/Nope", envelope("<Nope xmlns='%s'/>" % NS), auth)
        expect(st == 404, "unknown operation: HTTP 404 (got HTTP %s)" % st)
        # engine down and recovery
        kill("engine")
        time.sleep(3)
        st, body, t = post(ep, good, auth)
        expect(st == 500 and "Server" in body and "not reachable" in body and t < 20, "engine down: Server fault, no hang (%.1fs)" % t)
        start_engine()
        expect(engine_up(), "engine restarted (in-memory database: its deployments are gone)")
        ok, last = False, ""
        for _ in range(40):
            st, body, t = post(ep, envelope("<GetOrder xmlns='%s'><orderId>7</orderId></GetOrder>" % NS), auth)
            if st == 200 and "SHIPPED:7" in body:
                ok = True
                break
            last = body[-120:]
            time.sleep(3)
        expect(ok, "recovery: the app re-deployed the BPMN, its workers re-subscribed, calls succeed again %s" % ("" if ok else last))
    finally:
        kill("app")
        kill("engine")
        app_log.close()
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
