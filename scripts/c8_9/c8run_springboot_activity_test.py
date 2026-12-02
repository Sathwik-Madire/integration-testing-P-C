#!/usr/bin/env python3
"""Live acceptance test (Camunda 8 Run 8.9): converted Pega activity logic as the job workers of a generated Spring Boot Service-REST app.

Synthetic rules; no hand-written worker. Generates with --activities, runs `mvn verify` (Spring Boot 4 + Camunda starter: the generated
worker, store and hooks wiring must compile and start), starts the jar and calls it:
  OrderDetail   path + query values reach the clipboard, property sets and expressions, a precondition, a call to another activity;
                the response is read from the clipboard
  NeedsHook     a step that calls an external activity: a PegaHooksCustomizer bean (user code) provides it
  JavaStep      a Java step is not converted: the job fails and the caller gets 504, not a made-up answer

Usage: c8run_springboot_activity_test.py [--c8run http://localhost:8080] [--keep DIR]     Exit: 0 pass | 1 fail | 3 Camunda not reachable
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import c8run_springboot_service_test as base  # noqa: E402
import test_activity_py as T  # noqa: E402

SK = base.SK


def extract():
    detail = base.rest_rule("orderdetail", "Shop", "02", "orders/{orderId}", ["GET"], {
        "pyGETServiceActivity": "OrderDetail",
        "pyResourcePathParams": [base.param("orderId", "Param.orderId", "Integer", pyURISegmentType="Variable")],
        "pyGETRequestQueryString": [base.param("qty", ".qty", "Integer")],
        "pyGETResponseConditions": [base.resp(200, params=[("label", ".label"), ("total", "Param.total"), ("stamp", ".stamp"), ("big", ".big")])]})
    hook = base.rest_rule("needshook", "Shop", "02", "hook", ["GET"], {
        "pyGETServiceActivity": "NeedsHook", "pyGETResponseConditions": [base.resp(200, params=[("mailedTo", ".mailedTo")])]})
    closed = base.rest_rule("closed", "Shop", "02", "closed", ["GET"], {
        "pyGETServiceActivity": "JavaStep", "pyGETResponseConditions": [base.resp(200, params=[("x", ".x")])]})
    pkg = {"key": "DATA-ADMIN-SERVICEPACKAGE SHOP", "class": "DATA-ADMIN-SERVICEPACKAGE", "name": "SHOP", "ruleset": None,
           "summary": {"authentication": "Basic", "requires_authentication": "false", "access_group": "Shop:Users", "processing_mode": "stateless"},
           "properties": {"pyServicePackage": "Shop", "pyAuthenticationType": "Basic", "pyRequiresAuthentication": "false"}}
    cls = "Shop-Work"
    acts = [
        T.act("Stamp", [T.step("Property-Set", assign=[(".stamp", '"T-" + Param.orderId')])], cls),
        T.act("OrderDetail", [
            T.step("Property-Set", assign=[(".label", '"Order " + Param.orderId')]),
            T.step("Property-Set", assign=[("Param.total", ".qty * 2")]),
            T.step("Property-Set", assign=[(".big", '"yes"')], when=".qty > 5", tw="2", tf="3"),
            T.step("Call Stamp", call={"orderId": "Param.orderId"})], cls),
        T.act("NeedsHook", [T.step("Call SendSimpleEmail", call={"To": "a@b.example"})], cls),
        T.act("JavaStep", [T.step("Java", java="int x = 1;")], cls)]

    def logic(a):
        return {"key": "RULE-OBJ-ACTIVITY SHOP-WORK %s #20261201T000000.000 GMT" % a["name"].upper(), "class": "RULE-OBJ-ACTIVITY",
                "name": a["name"], "ruleset": "Shop", "summary": a}
    return {"categories": {"services": [detail, hook, closed], "service_packages": [pkg], "activity_logic": [logic(a) for a in acts]}}


HOOKS = '''package com.example.pega.worker;

import com.example.pega.activity.PegaHooksCustomizer;
import org.springframework.stereotype.Component;

/** User code: what the converter cannot know. */
@Component
public class MyHooks implements PegaHooksCustomizer {
    @Override
    public void customize(com.example.pega.activity.PegaHooks hooks) {
        hooks.external("SendSimpleEmail", (params, clip) -> clip.set(".mailedTo", "sent to " + params.get("To"), null));
    }
}
'''


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run", default="http://localhost:8080")
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    try:
        import urllib.request
        urllib.request.urlopen(a.c8run + "/v2/topology", timeout=5).read()
    except OSError as e:
        print("error: Camunda not reachable at %s (%s)" % (a.c8run, e), file=sys.stderr)
        return 3
    work = a.keep or tempfile.mkdtemp(prefix="springboot-act-")
    os.makedirs(work, exist_ok=True)
    ex, spec, proj = os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project")
    json.dump(extract(), open(ex, "w"))
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)
    r = base.run([sys.executable, "-I", os.path.join(SK, "service_rest_spec.py"), ex, "--out", spec])
    expect(r.returncode == 0, "spec: 3 Service-REST rules read")
    r = base.run([sys.executable, "-I", os.path.join(SK, "gen_springboot.py"), spec, "--out-dir", proj, "--auth", "none", "--activities", ex])
    expect(r.returncode == 0, "generate with --activities: %s" % (r.stderr.strip().splitlines() or [""])[0][:100])
    pdir = os.path.join(proj, "src", "main", "java", "com", "example", "pega")
    workers = "".join(open(os.path.join(pdir, "worker", f), encoding="utf-8").read() for f in os.listdir(os.path.join(pdir, "worker")))
    expect("Pega.run(Activities::activity_OrderDetail" in workers and "UnsupportedOperationException" not in workers,
           "the workers run the converted activities instead of stubs")
    conv = json.load(open(os.path.join(proj, "activity-conversion.json")))
    st = {x["activity"]: [s["status"] for s in x["steps"]] for x in conv}
    expect(st["OrderDetail"] == ["converted"] * 4 and st["NeedsHook"] == ["hook"] and st["JavaStep"] == ["not_converted"],
           "activity-conversion.json: OrderDetail converted, NeedsHook is a hook, JavaStep not converted (%s)" % st)
    open(os.path.join(pdir, "worker", "MyHooks.java"), "w", encoding="utf-8").write(HOOKS)
    r = base.run(["mvn", "-B", "-q", "verify"], cwd=proj)
    expect(r.returncode == 0, "maven verify: the generated workers, store and hooks wiring compile on Spring Boot 4 + the Camunda 8.9 starter")
    if r.returncode != 0:
        print(r.stdout[-3500:], r.stderr[-1500:])
        return 1
    with socket.socket() as sk:
        sk.bind(("127.0.0.1", 0))
        port = sk.getsockname()[1]
    env = dict(os.environ, PORT=str(port), PEGA_CAMUNDA_REQUEST_TIMEOUT="PT6S", CAMUNDA_REST_ADDRESS=a.c8run)
    log = open(os.path.join(work, "app.log"), "w")
    app = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-rest-0.1.0.jar")], env=env, stdout=log, stderr=subprocess.STDOUT)
    url = "http://127.0.0.1:%d/prweb/api/Shop/02" % port
    try:
        up = False
        for _ in range(90):
            if app.poll() is not None:
                break
            try:
                base.http("GET", url + "/nope", timeout=3)
                up = True
                break
            except OSError:
                time.sleep(1)
        expect(up, "app: started")
        if not up:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1
        st_, body, hdr, t = base.http("GET", url + "/orders/42?qty=7")
        got = json.loads(body) if st_ == 200 else body
        expect(st_ == 200 and got == {"label": "Order 42", "total": 14, "stamp": "T-42", "big": "yes"},
               "OrderDetail qty=7: path and query values, expressions, precondition (run), called activity (%s %.1fs)" % (body.strip()[:100], t))
        st_, body, hdr, t = base.http("GET", url + "/orders/5?qty=2")
        got = json.loads(body) if st_ == 200 else body
        expect(st_ == 200 and got == {"label": "Order 5", "total": 4, "stamp": "T-5", "big": None}, "OrderDetail qty=2: the precondition skipped the step ('big' stays unset: null in the response) (%s)" % body.strip()[:100])
        st_, body, hdr, t = base.http("GET", url + "/hook")
        expect(st_ == 200 and json.loads(body) == {"mailedTo": "sent to a@b.example"}, "NeedsHook: the user's PegaHooksCustomizer bean served the external activity (%s)" % body.strip()[:100])
        st_, body, hdr, t = base.http("GET", url + "/closed")
        expect(st_ == 504 and 5 <= t <= 14, "JavaStep: not converted -> the job fails, the caller gets 504 after the timeout (HTTP %s, %.1fs)" % (st_, t))
        applog = open(os.path.join(work, "app.log"), encoding="utf-8", errors="replace").read()
        expect("is not converted: Java step" in applog, "JavaStep: the worker log names the step and the reason")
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
