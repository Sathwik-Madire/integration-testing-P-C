#!/usr/bin/env python3
"""Live acceptance test (Camunda 8 Run 8.9): the Pega activity of a queue processor, converted by activity_py.py, runs as the
queue worker's handler.

  synthetic   a queue processor whose activity opens an instance by handle, sets a property (skipped by a precondition for
              closed items), saves, and calls another activity; a missing instance fails the attempt -> retries -> incident
  real        the HSBC archive's ReconProcessor -> ReconMatch activity (6 steps: Property-Set, Obj-Open-By-Handle, Obj-Browse,
              Obj-Save ...) processed through the engine, when the zip is next to the repository

Usage: c8run_activity_queue_test.py [--c8run-dir <c8run 8.9>] [--api http://localhost:8080]     Exit: 0 pass | 1 fail | 3 setup
"""
import argparse
import importlib
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import c8run_runtime_test as rt  # noqa: E402
import test_activity_py as T  # noqa: E402

CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = QUEUE_DIR
import queueproc_c8_9_map as qm  # noqa: E402
import queueproc_c8_9_worker as qw  # noqa: E402

FAILS = []


def expect(cond, msg):
    print(("ok    " if cond else "FAIL  ") + msg)
    if not cond:
        FAILS.append(msg)


def qp(name, activity, cls):
    s = {"activity": activity, "class": cls, "processing_mode": "Immediate", "max_attempts": "2", "initial_interval": "0.05",
         "interval_factor": "1.0", "max_threads": "1", "node_types": "BackgroundProcessing",
         "node_type_list": ["BackgroundProcessing"], "enabled": "true"}
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261201T000000.000 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": name, "ruleset": "App", "summary": s, "properties": {"pyRuleName": name}}


def logic(a):
    return {"key": "RULE-OBJ-ACTIVITY %s %s #20261201T000000.000 GMT" % (a["class"].upper(), a["name"].upper()), "class": "RULE-OBJ-ACTIVITY",
            "name": a["name"], "ruleset": "App", "summary": a}


def fresh_modules():
    for m in ("handlers", "activities", "pega_runtime", "user_hooks"):
        sys.modules.pop(m, None)


def load_generated(out):
    fresh_modules()
    sys.path.insert(0, out)
    try:
        return importlib.import_module("handlers")
    finally:
        sys.path.remove(out)


def run_case(api_url, api, extract, out, label, queue, seed, items):
    json.dump(extract, open(os.path.join(out, "extract.json"), "w"))
    rc = qm.main([os.path.join(out, "extract.json"), "--out-dir", out])
    expect(rc == 0 and os.path.exists(os.path.join(out, "handlers.py")), "%s: queue mapper wrote handlers.py and activities.py" % label)
    cfgs = {q["name"]: q for q in json.load(open(os.path.join(out, "worker-config.json")))["queues"]}
    files = [(f, open(os.path.join(out, f), encoding="utf-8").read()) for f in sorted(os.listdir(out)) if f.endswith(".bpmn")]
    st, res = rt.deploy(api_url, files)
    expect(st == 200, "%s: process deployed" % label)
    mod = load_generated(out)
    seed(mod.STORE)
    w = qw.QueueWorker(api, list(cfgs.values()), mod.HANDLERS, qw.Alerts(), node_type="BackgroundProcessing", monitor_interval=1.0, poll_ms=500)
    w.start()
    try:
        for item_id, variables, _ in items:
            qw.enqueue(api, cfgs[queue], item_id, variables)

        def states():
            st, r = rt.api(api_url, "POST", "/v2/process-instances/search",
                           {"filter": {"processDefinitionId": cfgs[queue]["process_id"]}, "page": {"limit": 100}})
            return [i["state"] for i in r.get("items", [])] if st == 200 else []
        end = time.time() + 40
        want_done = sum(1 for _, _, ok in items if ok)
        while time.time() < end and states().count("COMPLETED") < want_done:
            time.sleep(0.4)
        expect(states().count("COMPLETED") == want_done, "%s: %d item(s) completed through the engine (%s)" % (label, want_done, states()))
        return cfgs, mod
    finally:
        w.stop()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run-dir")
    ap.add_argument("--api", default="http://localhost:8080")
    a = ap.parse_args(argv)
    if a.c8run_dir:
        rt.c8run(a.c8run_dir, "stop")
        rt.c8run(a.c8run_dir, "start", env=dict(os.environ))
    if not rt.wait_ready(a.api, timeout=600 if a.c8run_dir else 10):
        print("error: Camunda not ready at %s" % a.api, file=sys.stderr)
        return 3
    api = qw.Api(a.api)

    # ----------------------------------------------------------------------------------------- synthetic
    cls = "Ex-Work"
    helper = T.act("Stamp", [T.step("Property-Set", assign=[(".stamp", 'Param.p + .pyID')])], cls)
    main_act = T.act("Process", [
        T.step("Property-Set", assign=[("Param.h", '"EX-WORK " + .pyID')]),
        T.step("Obj-Open-By-Handle", call={"InstanceHandle": "Param.h"}),
        T.step("Property-Set", assign=[(".status", '"PROCESSED"')], when='.pyStatus == "Closed"', tw="3", tf="2"),
        T.step("Call Stamp", call={"p": "done-"}),
        T.step("Obj-Save", call={"WriteNow": "true"})], cls)
    extract = {"categories": {"queue_processors": [qp("QWork", "Process", cls)], "activity_logic": [logic(main_act), logic(helper)]}}
    out = tempfile.mkdtemp(prefix="act-queue-")

    def seed(store):
        store.save(cls, {"pyID": "A1", "pzInsKey": "EX-WORK A1", "pyStatus": "Open"})
        store.save(cls, {"pyID": "A2", "pzInsKey": "EX-WORK A2", "pyStatus": "Closed"})
    _, mod = run_case(a.api, api, extract, out, "synthetic", "QWork", seed,
                      [("A1", {"pyID": "A1", "pyStatus": "Open"}, True), ("A2", {"pyID": "A2", "pyStatus": "Closed"}, True)])
    rows = {r["pyID"]: r for r in mod.STORE.browse(cls)}
    expect(rows["A1"].get("status") == "PROCESSED" and rows["A1"].get("stamp") == "done-A1", "synthetic: the open item was updated and saved by the converted steps (%s)" % rows["A1"])
    expect("status" not in rows["A2"] and rows["A2"].get("stamp") == "done-A2", "synthetic: the precondition skipped the step for the closed item, the rest ran (%s)" % rows["A2"])
    cfg = json.load(open(os.path.join(out, "worker-config.json")))["queues"][0]
    qw.enqueue(api, cfg, "ghost", {"pyID": "ghost", "pyStatus": "Open"})
    w = qw.QueueWorker(api, [cfg], mod.HANDLERS, qw.Alerts(), node_type="BackgroundProcessing", monitor_interval=1.0, poll_ms=500)
    w.start()
    end = time.time() + 30
    while time.time() < end and len(qw.broken_items(api, cfg)) < 1:
        time.sleep(0.4)
    w.stop()
    expect(len(qw.broken_items(api, cfg)) == 1, "synthetic: an item whose instance does not exist fails its attempts and becomes an incident (broken queue)")

    # ----------------------------------------------------------------------------------------- real archive
    root = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
    zips = sorted(f for f in os.listdir(root) if f.startswith("HSBCPaym") and f.endswith(".zip"))
    if zips:
        d = tempfile.mkdtemp(prefix="act-real-")
        r = subprocess.run([sys.executable, "-I", os.path.join(SHARED_DIR, "parser_integration.py"), os.path.join(root, zips[-1]), "--out-dir", d],
                           capture_output=True, text=True)
        ex = json.load(open(os.path.join(d, "integration-extract.json"), encoding="utf-8"))
        for q in ex["categories"]["queue_processors"]:
            q["summary"]["enabled"] = "true"
            q["summary"].setdefault("node_type_list", ["BackgroundProcessing"])
            q["summary"]["node_type_list"] = ["BackgroundProcessing"]
            q["summary"]["node_types"] = "BackgroundProcessing"
        out2 = os.path.join(d, "q")
        os.makedirs(out2)
        pc = "Truv-HSBCPaym-Work-PaymentApplication"

        def seed2(store):
            store.save(pc, {"pyID": "PA-1", "pzInsKey": "TRUV-HSBCPAYM-WORK PA-1", "ReconStatus": "Matched", "ReconReasonCode": "R7"})
        name = ex["categories"]["queue_processors"][0]["key"].split(" ")[1].title()
        cfgs, mod2 = run_case(a.api, api, ex, out2, "real HSBC", "ReconProcessor", seed2,
                              [("PA-1", {"pyID": "PA-1", "ReconStatus": "Matched", "ReconReasonCode": "R7"}, True)])
        got = mod2.STORE.browse(pc)
        expect(len(got) == 1 and got[0].get("ReconStatus") == "Matched", "real HSBC: the ReconMatch activity's 6 converted steps ran against the stand-in store (%s)" % got)
    else:
        print("skip real archive (no HSBCPaym zip)")
    print("\n%s" % ("PASS" if not FAILS else "FAIL: %s" % FAILS))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
