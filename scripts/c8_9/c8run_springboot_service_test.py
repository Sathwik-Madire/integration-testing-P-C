#!/usr/bin/env python3
"""Acceptance test of skills/pega-service-rest-to-springboot on a real Camunda 8 Run 8.9 (synthetic Pega rules only).

Builds a synthetic parser extract with two Service-REST rules (one with a path variable, a typed query parameter, a header, a
response header; one POST with named body parameters and a 201 single-value response; package authentication Basic), then:
  service_rest_spec.py -> gen_springboot.py -> the activities are implemented (the part a person or Claude writes) ->
  mvn verify (compiles against Spring Boot 4 and the Camunda 8.9 starter, runs the generated MockMvc tests) -> java -jar ->
  HTTP requests against the running app and c8run:
    authentication (401 without / with wrong credentials), path + query + header parameters reach the activity,
    JSON body and response header, 201 + single-value body, a method without a service activity is 405,
    an activity that is not implemented ends as 504 (engine timeout) and not as a hang.

Usage: c8run_springboot_service_test.py [--c8run http://localhost:8080] [--keep DIR]   (c8run must be running; Maven and Java 17+)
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

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-rest-to-springboot", "scripts"))


def param(name, key, dtype="String", **kw):
    return {"pyParameterName": name, "pyDataType": dtype, "pyMapTo": "Clipboard", "pyMapToKey": key,
            "pxObjClass": "Embed-InterfaceParameter", **kw}


def resp(status, params=None, single=None, headers=None, ctype="application/json"):
    out = {"pyHTTPStatusCode": str(status), "pyResponseType": ctype, "pyConditionType": "default", "pxObjClass": "Embed-ResponseCondition",
           "pyResponseHeaders": [{"pyParameterName": n, "pyMapFrom": "Clipboard", "pyMapFromKey": k} for n, k in (headers or [])],
           "pyResponseParameters": [{"pyParameterName": n, "pyMapFrom": "Clipboard", "pyMapFromKey": k} for n, k in (params or [])]}
    if single:
        out["pySingleResponseParameter"] = {"pyMapFrom": "Clipboard", "pyMapFromKey": single}
    return out


def rest_rule(name, package, version, path, methods, props):
    P = {"pyRuleName": name, "pyResourcePath": path, "pyPrimaryPageClass": "Shop-Work", "pyExecutionMode": "sync", "pyCusPackage": package,
         "pyCusClass": version, "pyRESTMethods": {m: {"pxSubscript": m, "pyEnableServiceSLA": "false"} for m in methods}}
    P.update(props)
    return {"key": "RULE-SERVICE-REST %s %s!%s #20261201T000000.000 GMT" % (package.upper(), version, name.upper()),
            "class": "RULE-SERVICE-REST", "name": "%s %s!%s" % (package.upper(), version, name.upper()), "ruleset": "Shop",
            "summary": {}, "properties": P}


def extract():
    items = rest_rule("orderitems", "Shop", "02", "orders/{orderId}/items", ["GET", "DELETE"], {
        "pyGETServiceActivity": "GetOrderItems",
        "pyResourcePathParams": [param("orderId", "Param.orderId", "Integer", pyURISegmentType="Variable")],
        "pyGETRequestQueryString": [param("Item Type", ".ItemType"), param("since", "Param.since", "Date")],
        "pyGETRequestHeaders": [param("X-Trace-Id", "Param.TraceId")],
        "pyGETResponseConditions": [resp(200, params=[("count", "Param.count"), ("first", "Param.first")], headers=[("X-Total", "Param.count")])]})
    create = rest_rule("orders", "Shop", "02", "orders", ["POST"], {
        "pyPOSTServiceActivity": "CreateOrder",
        "pyPOSTRequestParameters": [param("name", ".Customer.Name"), param("amount", "Param.amount", "Decimal")],
        "pyPOSTResponseConditions": [resp(201, single="Param.orderId")]})
    boom = rest_rule("boom", "Shop", "02", "boom", ["GET"], {
        "pyGETServiceActivity": "NotMigrated", "pyGETResponseConditions": [resp(200, params=[("x", "Param.x")])]})
    pkg = {"key": "DATA-ADMIN-SERVICEPACKAGE SHOP", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "SHOP", "ruleset": None,
           "summary": {"authentication": "Basic", "requires_authentication": "true", "access_group": "Shop:Users", "processing_mode": "stateless"},
           "properties": {"pyServicePackage": "Shop", "pyAuthenticationType": "Basic", "pyRequiresAuthentication": "true"}}
    return {"categories": {"services": [items, create, boom], "service_packages": [pkg]}}


IMPLEMENTATIONS = {
    "GetOrderItems": 'return Map.of("count", 3, "first", "item-" + variables.get("orderId") + "-" + variables.get("ItemType")'
                     ' + "-" + variables.get("since") + "-" + variables.get("TraceId"));',
    "CreateOrder": 'return Map.of("orderId", "ord-" + variables.get("Customer_Name") + "-" + variables.get("amount"));',
}


def run(cmd, cwd=None, env=None, timeout=900):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def http(method, url, headers=None, body=None, timeout=30):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={**(headers or {}), **({"Content-Type": "application/json"} if body is not None else {})})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode(), dict(r.headers), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers), time.time() - t


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run", default="http://localhost:8080")
    ap.add_argument("--keep", help="generate into this folder and keep it")
    a = ap.parse_args(argv)
    try:
        urllib.request.urlopen(a.c8run + "/v2/topology", timeout=5).read()
    except OSError as e:
        print("error: Camunda not reachable at %s (%s)" % (a.c8run, e), file=sys.stderr)
        return 3
    work = a.keep or tempfile.mkdtemp(prefix="springboot-svc-")
    os.makedirs(work, exist_ok=True)
    ex, spec, proj = (os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project"))
    json.dump(extract(), open(ex, "w"))
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)
    r = run([sys.executable, "-I", os.path.join(SK, "service_rest_spec.py"), ex, "--out", spec])
    expect(r.returncode == 0, "spec: 3 Service-REST rules read from the parser output")
    s = json.load(open(spec))["services"]
    by = {x["name"]: x for x in s}
    expect(by["orderitems"]["endpoint_path"] == "/prweb/api/Shop/02/orders/{orderId}/items" and by["orderitems"]["disabled_methods"] == ["DELETE"],
           "spec: endpoint built from package/version/path; the DELETE without an activity is not generated")
    expect(any("single response parameter" in n for n in by["orders"]["notes"]), "spec: the single-response-parameter assumption is reported")
    expect(by["orderitems"]["auth"]["type"] == "Basic" and by["orderitems"]["auth"]["requires_authentication"], "spec: authentication taken from the service package")
    r = run([sys.executable, "-I", os.path.join(SK, "gen_springboot.py"), spec, "--out-dir", proj])
    expect(r.returncode == 0, "generate: project written (%s)" % r.stderr.splitlines()[0][:90] if r.stderr else "generate")
    # the hand-written part: implement two of the three activities
    wdir = os.path.join(proj, "src", "main", "java", "com", "example", "pega", "worker")
    for f in os.listdir(wdir):
        p = os.path.join(wdir, f)
        t = open(p, encoding="utf-8").read()
        for act, code in IMPLEMENTATIONS.items():
            t = re.sub(r'throw new UnsupportedOperationException\("Pega activity %s is not migrated yet[^;]*;' % act, code.replace("\\", "\\\\"), t)
        open(p, "w", encoding="utf-8").write(t)
    r = run(["mvn", "-B", "-q", "verify"], cwd=proj)
    expect(r.returncode == 0, "maven verify: compiles on Spring Boot 4 + Camunda 8.9 starter and the generated tests pass")
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-1500:])
        return 1
    reports = "".join(open(os.path.join(proj, "target", "surefire-reports", f), encoding="utf-8").read()
                      for f in os.listdir(os.path.join(proj, "target", "surefire-reports")) if f.endswith(".txt"))
    expect(re.findall(r"Tests run: (\d+), Failures: 0, Errors: 0", reports) != [], "generated tests: %s" % ", ".join(re.findall(r"Tests run: \d+", reports)))
    with socket.socket() as sk:
        sk.bind(("127.0.0.1", 0))
        port = sk.getsockname()[1]
    env = dict(os.environ, PORT=str(port), PEGA_CAMUNDA_REQUEST_TIMEOUT="PT6S", PEGA_BASIC_USER="svc", PEGA_BASIC_PASSWORD="s3cret",
               CAMUNDA_REST_ADDRESS=a.c8run)
    log = open(os.path.join(work, "app.log"), "w")
    app = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-rest-0.1.0.jar")], env=env, stdout=log, stderr=subprocess.STDOUT)
    base = "http://127.0.0.1:%d/prweb/api/Shop/02" % port
    try:
        up = False
        for _ in range(90):
            if app.poll() is not None:
                break
            try:
                http("GET", base + "/boom", timeout=3)
                up = True
                break
            except OSError:
                time.sleep(1)
        expect(up, "app: started (Spring Boot 4, process definitions deployed to c8run)")
        if not up:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1
        auth = {"Authorization": "Basic " + base64.b64encode(b"svc:s3cret").decode()}
        bad = {"Authorization": "Basic " + base64.b64encode(b"svc:nope").decode()}
        st, *_ = http("GET", base + "/orders/42/items")
        expect(st == 401, "auth: no credentials -> 401")
        st, *_ = http("GET", base + "/orders/42/items", bad)
        expect(st == 401, "auth: wrong credentials -> 401")
        st, body, hdr, t = http("GET", base + "/orders/42/items?Item%20Type=book&since=2026-01-01", {**auth, "X-Trace-Id": "t1"})
        expect(st == 200 and json.loads(body) == {"count": 3, "first": "item-42-book-2026-01-01-t1"},
               "GET: path variable, query parameters and header reached the activity; JSON body from the result (%s, %.1fs)" % (body.strip()[:80], t))
        expect(hdr.get("X-Total") == "3" and hdr.get("Content-Type", "").startswith("application/json"), "GET: response header X-Total and content type")
        st, body, hdr, t = http("POST", base + "/orders", auth, {"name": "Ann", "amount": 12.5})
        expect(st == 201 and body == "ord-Ann-12.5", "POST: body parameters reached the activity; 201, the single response value written as-is (HTTP %s %r)" % (st, body.strip()[:80]))
        st, *_ = http("DELETE", base + "/orders/42/items", auth)
        expect(st == 405, "DELETE: a method without a service activity is not served (405)")
        st, body, hdr, t = http("GET", base + "/boom", auth)
        expect(st == 504 and 5 <= t <= 12, "not implemented activity: ends as 504 after the engine timeout (%.1fs), no hang" % t)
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
