#!/usr/bin/env python3
"""Acceptance test of skills/c7_24/pega-service-rest-to-springboot-c7-24 on a real Camunda Run 7.24 (synthetic Pega rules only).

Builds a synthetic parser extract (documented Service-REST rule fields; package authentication Basic) with synchronous services (a path
variable, typed query parameter, header, response header; a POST with typed body parameters and a 201 single-value response; activities
that are converted, hand-written, flaky, slow, not migrated, or contain a step that cannot be converted) and one asynchronous service, then:
  c7_24_service_rest_spec.py -> c7_24_gen_springboot.py --activities -> the hand-written activities are implemented ->
  mvn verify (its own unit tests run) -> java -jar -> HTTP requests against the running app and Camunda Run 7.24:
    401 without / with wrong credentials; success with the response mapping (status, header, JSON body) on both URL forms;
    malformed body / wrong type -> 400 and no process instance started; a method without a service activity -> 405;
    a flaky activity is retried and succeeds; an activity that keeps failing -> incident in the engine and a 500 (retry then incident);
    a step that cannot be converted fails closed (incident, 500); a slow activity -> 504 at the wait timeout;
    asynchronous service: 202 + status URL, RUNNING, then COMPLETED with the response; unknown instance -> 404;
    engine down -> 503, and recovery (the app deploys the processes again) after the engine is back.

Usage: c7_24_springboot_service_test.py [--c7run-dir DIR] [--engine-port 8094] [--app-port 18094] [--keep DIR]
       (without --c7run-dir an engine must already answer at --engine-port; the engine-down case then is skipped)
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

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-rest-to-springboot-c7-24", "scripts"))
sys.path.insert(0, HERE)
import test_activity_c7_24 as T  # noqa: E402  (builders of synthetic activity_logic)

DEFAULT_RUN = r"C:\Program Files\camunda\camunda-bpm-run-7.24.0"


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


def rest_rule(name, package, version, path, methods, props, mode="sync"):
    P = {"pyRuleName": name, "pyResourcePath": path, "pyPrimaryPageClass": "Shop-Work", "pyExecutionMode": mode, "pyCusPackage": package,
         "pyCusClass": version, "pyRESTMethods": {m: {"pxSubscript": m, "pyEnableServiceSLA": "false"} for m in methods}}
    P.update(props)
    return {"key": "RULE-SERVICE-REST %s %s!%s #20261201T000000.000 GMT" % (package.upper(), version, name.upper()),
            "class": "RULE-SERVICE-REST", "name": "%s %s!%s" % (package.upper(), version, name.upper()), "ruleset": "Shop",
            "summary": {}, "properties": P}


def simple_get(name, path, activity, out_param, mode="sync", method="GET"):
    return rest_rule(name, "Shop", "02", path, [method], {
        "py%sServiceActivity" % method: activity, "py%sResponseConditions" % method: [resp(200, params=[(out_param, "Param." + out_param)])]}, mode)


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
    rules = [items, create, simple_get("flaky", "flaky", "FlakyAct", "attempts"), simple_get("slow", "slow", "SlowAct", "done"),
             simple_get("boom", "boom", "NotMigrated", "x"), simple_get("closed", "closed", "JavaStep", "x"),
             simple_get("jobs", "jobs", "JobAct", "result", mode="async", method="POST")]
    pkg = {"key": "DATA-ADMIN-SERVICEPACKAGE SHOP", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "SHOP", "ruleset": None,
           "summary": {"authentication": "Basic", "requires_authentication": "true", "access_group": "Shop:Users", "processing_mode": "stateless"},
           "properties": {"pyServicePackage": "Shop", "pyAuthenticationType": "Basic", "pyRequiresAuthentication": "true"}}
    cls = "Shop-Work"
    acts = [T.act("GetOrderItems", [
                T.step("Property-Set", assign=[("Param.count", "1 + 2")]),
                T.step("Property-Set", assign=[("Param.first", '"item-" + Param.orderId + "-" + .ItemType + "-" + Param.since + "-" + Param.TraceId')])], cls),
            T.act("CreateOrder", [T.step("Property-Set", assign=[("Param.orderId", '"ord-" + .Customer.Name + "-" + Param.amount')])], cls),
            T.act("JavaStep", [T.step("Java", java="int x = 1;")], cls)]

    def logic(a):
        return {"key": "RULE-OBJ-ACTIVITY SHOP-WORK %s #20261201T000000.000 GMT" % a["name"].upper(), "class": "RULE-OBJ-ACTIVITY",
                "name": a["name"], "ruleset": "Shop", "summary": a}
    return {"categories": {"services": rules, "service_packages": [pkg], "activity_logic": [logic(a) for a in acts]}}


# the hand-written part: activities that are not in the archive (a RAP has no activity code for them)
IMPLEMENTATIONS = {
    "FlakyAct": 'int n = Integer.getInteger("flaky.n", 0) + 1; System.setProperty("flaky.n", String.valueOf(n)); '
                'if (n < 2) { throw new IllegalStateException("flaky attempt " + n); } return Map.of("attempts", n);',
    "SlowAct": 'try { Thread.sleep(10000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } return Map.of("done", "yes");',
    "JobAct": 'try { Thread.sleep(3000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } '
              'return Map.of("result", "job-" + variables.get("requestBody"));',
}


def run(cmd, cwd=None, env=None, timeout=900):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def http(method, url, headers=None, body=None, timeout=30, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={**(headers or {}), **({"Content-Type": "application/json"} if data is not None else {})})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode(), dict(r.headers), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers), time.time() - t


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c7run-dir", help="Camunda Run 7.24 folder: the test starts it (start.bat --rest) and restarts it for the engine-down case")
    ap.add_argument("--engine-port", type=int, default=8094)
    ap.add_argument("--app-port", type=int, default=18094)
    ap.add_argument("--keep", help="generate into this folder and keep it")
    a = ap.parse_args(argv)
    engine_api = "http://localhost:%d/engine-rest" % a.engine_port
    eng = {"p": None}

    def engine_up(timeout=150):
        end = time.time() + timeout
        while time.time() < end:
            try:
                urllib.request.urlopen(engine_api + "/version", timeout=3).read()
                return True
            except OSError:
                time.sleep(1)
        return False

    def start_engine():
        env = dict(os.environ, SERVER_PORT=str(a.engine_port), SPRING_DATASOURCE_URL="jdbc:h2:mem:svcrest;DB_CLOSE_ON_EXIT=FALSE")
        eng["p"] = subprocess.Popen(["cmd", "/c", os.path.join(a.c7run_dir, "start.bat"), "--rest"], cwd=a.c7run_dir, env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop_engine():
        if eng["p"]:
            subprocess.run(["taskkill", "/PID", str(eng["p"].pid), "/T", "/F"], capture_output=True)
            eng["p"].wait(60)
            eng["p"] = None
            time.sleep(3)

    work = a.keep or tempfile.mkdtemp(prefix="c7-springboot-svc-")
    os.makedirs(work, exist_ok=True)
    app = None
    log = None
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg, flush=True)
        if not cond:
            fails.append(msg)

    try:
        if a.c7run_dir:
            start_engine()
        if not engine_up():
            print("error: no Camunda 7 engine REST API at %s" % engine_api, file=sys.stderr)
            return 3
        ex, spec, proj = (os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project"))
        json.dump(extract(), open(ex, "w"))
        r = run([sys.executable, "-I", os.path.join(SK, "c7_24_service_rest_spec.py"), ex, "--out", spec])
        expect(r.returncode == 0, "spec: %d Service-REST rules read from the parser output" % len(json.load(open(spec))["services"]))
        by = {x["name"]: x for x in json.load(open(spec))["services"]}
        expect(by["orderitems"]["endpoint_path"] == "/prweb/api/Shop/02/orders/{orderId}/items"
               and by["orderitems"]["pega_path"] == "/PRRestService/Shop/02/orders/{orderId}/items" and by["orderitems"]["disabled_methods"] == ["DELETE"],
               "spec: both URL forms; the DELETE without an activity is not generated")
        expect(by["jobs"]["execution_mode"] == "async" and by["orders"]["execution_mode"] == "sync", "spec: execution mode from the rule")
        r = run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot.py"), spec, "--out-dir", proj, "--activities", ex])
        expect(r.returncode == 0, "generate: project written (%s)" % (r.stderr.splitlines()[0][:90] if r.stderr else ""))
        wdir = os.path.join(proj, "src", "main", "java", "com", "example", "pega", "worker")
        for f in os.listdir(wdir):
            p = os.path.join(wdir, f)
            t = open(p, encoding="utf-8").read()
            for act, code in IMPLEMENTATIONS.items():
                t = re.sub(r'throw new UnsupportedOperationException\("Pega activity %s is not migrated yet[^;]*;' % act, code.replace("\\", "\\\\"), t)
            open(p, "w", encoding="utf-8").write(t)
        r = run(["mvn", "-B", "-q", "verify"], cwd=proj)
        expect(r.returncode == 0, "maven verify: compiles on Spring Boot 3.5 + external task client 7.24 and the generated tests pass")
        if r.returncode != 0:
            print(r.stdout[-4000:], r.stderr[-1500:])
            return 1
        reports = "".join(open(os.path.join(proj, "target", "surefire-reports", f), encoding="utf-8").read()
                          for f in os.listdir(os.path.join(proj, "target", "surefire-reports")) if f.endswith(".txt"))
        expect(re.findall(r"Tests run: (\d+), Failures: 0, Errors: 0", reports) != [], "generated unit tests: %s" % ", ".join(re.findall(r"Tests run: \d+", reports)))
        env = dict(os.environ, PORT=str(a.app_port), ENGINE_REST_URL=engine_api, PEGA_WAIT_TIMEOUT="PT6S", PEGA_BASIC_USER="svc",
                   PEGA_BASIC_PASSWORD="s3cret", PEGA_WORKER_RETRIES="2", PEGA_WORKER_RETRY_DELAY_MS="1000")
        log = open(os.path.join(work, "app.log"), "w")
        app = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-rest-0.1.0.jar")], env=env, stdout=log, stderr=subprocess.STDOUT)
        api = "http://127.0.0.1:%d/prweb/api/Shop/02" % a.app_port
        classic = "http://127.0.0.1:%d/PRRestService/Shop/02" % a.app_port
        up = False
        for _ in range(90):
            if app.poll() is not None:
                break
            try:
                http("GET", api + "/boom", timeout=3)
                up = True
                break
            except OSError:
                time.sleep(1)
        expect(up, "app: started (Spring Boot 3.5, processes deployed to Camunda Run through the REST API)")
        if not up:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1
        auth = {"Authorization": "Basic " + base64.b64encode(b"svc:s3cret").decode()}
        bad = {"Authorization": "Basic " + base64.b64encode(b"svc:nope").decode()}

        def eapi(method, path, body=None):
            st, text, _, _ = http(method, engine_api + path, body=body)
            return st, (json.loads(text) if text.strip() else None)

        def instances(key):
            return eapi("GET", "/history/process-instance/count?processDefinitionKey=" + key)[1]["count"]
        st, *_ = http("GET", api + "/orders/42/items")
        expect(st == 401, "auth: no credentials -> 401")
        st, *_ = http("GET", api + "/orders/42/items", bad)
        expect(st == 401, "auth: wrong credentials -> 401")
        st, body, hdr, t = http("GET", api + "/orders/42/items?Item%20Type=book&since=2026-01-01", {**auth, "X-Trace-Id": "t1"})
        want = {"count": 3, "first": "item-42-book-2026-01-01-t1"}
        expect(st == 200 and json.loads(body) == want,
               "GET: path variable, query parameters and header reached the converted activity; JSON body from the result (%s, %.1fs)" % (body.strip()[:80], t))
        expect(hdr.get("X-Total") == "3" and hdr.get("Content-Type", "").startswith("application/json"), "GET: response header X-Total and content type")
        st, body, hdr, t = http("GET", classic + "/orders/42/items?Item%20Type=book&since=2026-01-01", {**auth, "X-Trace-Id": "t1"})
        expect(st == 200 and json.loads(body) == want, "GET on the classic /PRRestService URL gives the same answer")
        st, body, hdr, t = http("POST", api + "/orders", auth, {"name": "Ann", "amount": 12.5})
        expect(st == 201 and body == "ord-Ann-12.5", "POST: typed body parameters reached the activity; 201, single response value as-is (HTTP %s %r)" % (st, body.strip()[:80]))
        before = instances("PegaService_Shop_v02_orders_POST")
        st, body, *_ = http("POST", api + "/orders", auth, raw=b"{not json")
        expect(st == 400, "POST: malformed JSON -> 400 (%s)" % body.strip()[:80])
        st, body, *_ = http("POST", api + "/orders", auth, {"name": "Ann", "amount": "twelve"})
        expect(st == 400, "POST: a text where a decimal is declared -> 400 (%s)" % body.strip()[:80])
        st, *_ = http("GET", api + "/orders/abc/items", auth)
        expect(st == 400, "GET: path variable that is not a number -> 400")
        expect(instances("PegaService_Shop_v02_orders_POST") == before, "400 answers started no process instance")
        st, *_ = http("DELETE", api + "/orders/42/items", auth)
        expect(st == 405, "DELETE: a method without a service activity is not served (405)")
        # a flaky activity: first attempt fails, the retry (1 s later) succeeds
        st, body, hdr, t = http("GET", api + "/flaky", auth)
        expect(st == 200 and json.loads(body) == {"attempts": 2} and t >= 1.0, "flaky activity: failed once, retried after the delay, answered 200 (%s, %.1fs)" % (body.strip(), t))
        # an activity that is not migrated keeps failing: retries, then an incident; the facade answers 500 with the message
        st, body, hdr, t = http("GET", api + "/boom", auth)
        expect(st == 500 and "not migrated yet" in body, "activity not migrated: 500 with the incident message (%.1fs) %s" % (t, body.strip()[:100]))
        inc = eapi("GET", "/incident?incidentType=failedExternalTask")[1]
        expect(any("not migrated" in (i.get("incidentMessage") or "") for i in inc), "engine: the failed external task is an incident (retries exhausted)")
        applog = open(os.path.join(work, "app.log"), encoding="utf-8", errors="replace").read()
        expect(applog.count("pega.activity.NotMigrated failed") == 2, "worker: NotMigrated was attempted twice (retries=2) before the incident")
        # a step that cannot be converted fails closed
        st, body, hdr, t = http("GET", api + "/closed", auth)
        expect(st == 500 and "not converted" in body.lower(), "unconvertible Java step fails closed: 500 (%s)" % body.strip()[:110])
        # timeout
        st, body, hdr, t = http("GET", api + "/slow", auth)
        expect(st == 504 and 5.5 <= t <= 12, "slow activity: 504 at the wait timeout (%.1fs)" % t)
        # asynchronous mode
        time.sleep(6)  # the slow worker finishes before the async job needs the worker
        st, body, hdr, t = http("POST", api + "/jobs", auth, {"a": 1})
        ack = json.loads(body) if st == 202 else {}
        expect(st == 202 and t < 2 and ack.get("statusUrl", "").startswith("/PRRestService/Shop/status/") and hdr.get("Location") == ack.get("statusUrl"),
               "async POST: 202 with the instance id and a status URL at once (%.1fs) %s" % (t, body.strip()[:100]))
        status_url = "http://127.0.0.1:%d%s" % (a.app_port, ack.get("statusUrl", "/none"))
        st, body, *_ = http("GET", status_url, auth)
        expect(st == 200 and json.loads(body).get("status") == "RUNNING", "status endpoint: RUNNING while the activity works")
        done = None
        for _ in range(30):
            st, body, *_ = http("GET", status_url, auth)
            if st == 200 and json.loads(body).get("status") == "COMPLETED":
                done = json.loads(body)
                break
            time.sleep(0.5)
        expect(done is not None and done["httpStatus"] == 200 and done["result"] == {"result": "job-{'a': 1}"} or (done and done["result"].get("result", "").startswith("job-")),
               "status endpoint: COMPLETED with the response of the rule (%s)" % (json.dumps(done)[:110] if done else "never completed"))
        st, *_ = http("GET", "http://127.0.0.1:%d/PRRestService/Shop/status/no-such-id" % a.app_port, auth)
        expect(st == 404, "status endpoint: unknown instance -> 404")
        st, *_ = http("GET", "http://127.0.0.1:%d/PRRestService/Shop/status/x" % a.app_port)
        expect(st == 401, "status endpoint: authentication required")
        # engine down and recovery
        if a.c7run_dir:
            stop_engine()
            st, body, hdr, t = http("GET", api + "/orders/42/items?Item%20Type=book&since=2026-01-01", {**auth, "X-Trace-Id": "t2"})
            expect(st == 503 and t < 10, "engine down: 503 (%.1fs) %s" % (t, body.strip()[:90]))
            st, body, hdr, t = http("POST", api + "/jobs", auth, {"a": 2})
            expect(st == 503, "engine down: asynchronous start also 503")
            start_engine()
            expect(engine_up(180), "engine restarted (in-memory database: the definitions are gone)")
            ok = False
            for _ in range(60):
                st, body, hdr, t = http("GET", api + "/orders/42/items?Item%20Type=book&since=2026-01-01", {**auth, "X-Trace-Id": "t3"})
                if st == 200:
                    ok = json.loads(body) == {"count": 3, "first": "item-42-book-2026-01-01-t3"}
                    break
                time.sleep(2)
            expect(ok, "recovery: the app deployed the processes again and the workers reconnected: 200 after the engine came back")
        else:
            print("skip  engine-down case (no --c7run-dir)")
    finally:
        if app:
            subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        if log:
            log.close()
        if a.c7run_dir:
            stop_engine()
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
