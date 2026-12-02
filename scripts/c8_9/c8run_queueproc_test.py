#!/usr/bin/env python3
"""Acceptance test of queueproc_c8_9_map.py + queueproc_c8_9_worker.py on a real Camunda 8 Run 8.9 (synthetic data only).

Generates the processes and worker config from a synthetic parser extract, deploys them and checks every Pega queue-processor
behaviour with real timing:
  success                    an item is processed and its process instance completes
  retry delays               attempts fail twice: waits >= initial delay, then >= initial x factor, then succeeds
  broken queue               all attempts fail: incident JOB_NO_RETRIES + broken alert; requeue-broken restores and completes it
  delayed processor          an item with processAt is not processed before that time; processAt on an immediate queue is refused
  disabled processor         items queued while it is off wait, and are processed once it is enabled
  node types                 a worker of another node type does not serve the queue
  threads per node           1 thread processes one item at a time, 3 threads three
  auto optimize concurrency  threads grow with the backlog, never above the cap
  interrupt + alerts         a slow attempt is interrupted (alert), long_running and backlog / ready_waiting alerts fire
  duplicates                 each queue call is a new item; with --dedupe the same item id is ignored while active
  producers                  a Queue-For-Processing step in an activity is wired to its queue

Usage: c8run_queueproc_test.py [--c8run-dir <c8run 8.9>] [--api http://localhost:8080]
(without --c8run-dir c8run must already be running)    Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import datetime as dt
import json
import os
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import c8run_runtime_test as rt  # noqa: E402

CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = QUEUE_DIR
sys.path.insert(0, TOOLS)
import queueproc_c8_9_map as qm  # noqa: E402
import queueproc_c8_9_worker as qw  # noqa: E402


def qp(name, **kw):
    s = {"activity": "Act" + name, "class": "App-Work", "processing_mode": "Immediate", "max_attempts": "3",
         "initial_interval": "1", "interval_factor": "2.0", "max_threads": "1", "node_types": "BackgroundProcessing",
         "node_type_list": ["BackgroundProcessing"], "enabled": "true"}
    s.update(kw)
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261201T000000.000 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": "%s #20261201T000000.000 GMT" % name.upper(), "ruleset": "App", "summary": s,
            "properties": {"pyRuleName": name}}


def extract():
    qs = [
        qp("QRetry", initial_interval="0.02", max_attempts="3", interval_factor="2.0",
           long_running_threshold_ms="300", max_ready_messages="3"),
        qp("QDelayed", processing_mode="Delayed"),
        qp("QOff", enabled="false"),
        qp("QSerial", max_threads="1"), qp("QPar", max_threads="3"),
        qp("QAuto", max_threads="1", optimize_concurrency="true", optimize_concurrency_property="pyOptimizeForConcurrency"),
        qp("QSlow", max_attempts="2", initial_interval="0.01", interrupt_threshold_ms="1500", long_running_threshold_ms="500"),
        qp("QOther", node_types="Batch", node_type_list=["Batch"]),
    ]
    act = {"key": "RULE-OBJ-ACTIVITY APP-WORK PRODUCER #20261201T000000.000 GMT", "class": "RULE-OBJ-ACTIVITY", "name": "APP-WORK PRODUCER",
           "ruleset": "App", "properties": {}, "summary": {"class": "App-Work", "calls": [
               {"step": 3, "kind": "queue", "method": "Queue-For-Processing", "params": {"QueueProcessor": "\"QDelayed\"", "DateTimeForProcessing": ".RunAfter"}},
               {"step": 4, "kind": "queue", "method": "Queue-For-Processing", "params": {"QueueProcessor": "NotInArchive"}}]}}
    return {"categories": {"queue_processors": qs, "integration_activities": [act]}}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run-dir")
    ap.add_argument("--api", default="http://localhost:8080")
    a = ap.parse_args(argv)
    if a.c8run_dir:
        print("restarting c8run ...", file=sys.stderr)
        rt.c8run(a.c8run_dir, "stop")
        rt.c8run(a.c8run_dir, "start", env=dict(os.environ))
    if not rt.wait_ready(a.api, timeout=600 if a.c8run_dir else 10):
        print("error: Camunda not ready at %s" % a.api, file=sys.stderr)
        return 3
    api = qw.Api(a.api)
    work = tempfile.mkdtemp(prefix="queue-test-")
    ex = os.path.join(work, "extract.json")
    json.dump(extract(), open(ex, "w"))
    rc = qm.main([ex, "--out-dir", work])
    mapping = json.load(open(os.path.join(work, "queueprocessor-mapping.json")))
    cfgs = {q["name"]: q for q in json.load(open(os.path.join(work, "worker-config.json")))["queues"]}
    files = [(f, open(os.path.join(work, f), encoding="utf-8").read()) for f in sorted(os.listdir(work)) if f.endswith(".bpmn")]
    st, res = rt.deploy(a.api, files)
    if st != 200:
        print("error: deployment failed: %s" % json.dumps(res)[:2000], file=sys.stderr)
        return 1
    print("deployed %d queue processes" % len(files), file=sys.stderr)

    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)

    def instances(name):
        st, r = rt.api(a.api, "POST", "/v2/process-instances/search",
                       {"filter": {"processDefinitionId": cfgs[name]["process_id"]}, "page": {"limit": 100}})
        return r.get("items", []) if st == 200 else []

    def wait(cond, timeout=40, step=0.25):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(step)
        return False

    def done(name, n):
        return lambda: sum(1 for i in instances(name) if i["state"] == "COMPLETED") >= n

    calls, alerts = {}, []
    state = {"fail_until": {}, "gate": threading.Event(), "slow_first": True, "off_ok": True}

    def log(name):
        calls.setdefault(name, []).append(time.time())

    def h_retry(item):
        log("QRetry")
        item_id = item["itemId"]
        if item_id == "ok":
            return {"done": True}
        if item_id == "retry" and state["fail_until"].get("retry", 0) < 2:
            state["fail_until"]["retry"] = state["fail_until"].get("retry", 0) + 1
            raise RuntimeError("temporary failure")
        if item_id == "broken" and not state.get("fixed"):
            raise RuntimeError("always failing")
        if item_id.startswith("bl"):
            state["gate"].wait(30)
        return {"done": True}

    def h_sleep(sec):
        def f(item):
            log("sleep")
            time.sleep(sec)
        return f

    def h_slow(item):
        log("QSlow")
        if state["slow_first"]:
            state["slow_first"] = False
            time.sleep(3.5)  # longer than the 1.5 s interrupt time
        return {}

    def h_plain(name):
        def f(item):
            log(name)
        return f

    handlers = {"QRetry": h_retry, "QDelayed": h_plain("QDelayed"), "QOff": h_plain("QOff"), "QSerial": h_sleep(0.8),
                "QPar": h_sleep(0.8), "QAuto": h_sleep(1.0), "QSlow": h_slow, "QOther": h_plain("QOther")}

    # ------------------------------------------------------------------ mapping facts
    q = cfgs["QRetry"]
    expect(q["retries"] == 3 and abs(q["initial_delay_seconds"] - 1.2) < 1e-9 and q["delay_factor"] == 2.0, "mapping: attempts 3, initial delay 1.2 s, factor 2")
    expect(cfgs["QDelayed"]["delayed"] and not cfgs["QSerial"]["delayed"], "mapping: Delayed vs Immediate")
    expect(not cfgs["QOff"]["enabled"], "mapping: disabled rule")
    expect(cfgs["QAuto"]["autoscale"] and not cfgs["QPar"]["autoscale"] and cfgs["QPar"]["threads"] == 3, "mapping: threads and auto optimize")
    prods = {i["queue_processor"]: i["producers"] for i in mapping["items"]}
    expect(len(prods["QDelayed"]) == 1 and prods["QDelayed"][0]["process_at_parameter"] == "DateTimeForProcessing",
           "producers: Queue-For-Processing step wired to QDelayed with its date/time parameter")
    expect(len(mapping["queue_calls_without_a_queue_processor_in_the_archive"]) == 1, "producers: a step naming no queue processor of the archive is reported")

    # ------------------------------------------------------------------ node types (no run needed)
    w_other = qw.QueueWorker(api, list(cfgs.values()), handlers, qw.Alerts(), node_type="Batch")
    w_bg = qw.QueueWorker(api, list(cfgs.values()), handlers, qw.Alerts(), node_type="BackgroundProcessing")
    expect([x["name"] for x in w_other.queues] == ["QOther"], "node types: a Batch worker serves only the queue of node type Batch")
    expect("QOther" not in [x["name"] for x in w_bg.queues] and "QOff" not in [x["name"] for x in w_bg.queues],
           "node types + enabled: a BackgroundProcessing worker skips other node types and the disabled queue")

    # ------------------------------------------------------------------ disabled queue: items wait
    qw.enqueue(api, cfgs["QOff"], "off-1")
    time.sleep(1.5)
    st, r = rt.api(a.api, "POST", "/v2/jobs/search", {"filter": {"type": cfgs["QOff"]["job_type"], "state": "CREATED"}})
    expect(st == 200 and r["page"]["totalItems"] == 1 and not calls.get("QOff"), "disabled: the item waits as a ready job, nothing processes it")

    # ------------------------------------------------------------------ serve everything enabled
    w = qw.QueueWorker(api, list(cfgs.values()), handlers, qw.Alerts(callback=alerts.append), node_type="BackgroundProcessing",
                       autoscale_max=4, monitor_interval=1.0, poll_ms=800)
    w.start()
    t0 = time.time()
    qw.enqueue(api, cfgs["QRetry"], "ok")
    expect(wait(done("QRetry", 1), 20), "success: item processed and its process instance completed")

    # retry delays
    calls["QRetry"] = []
    qw.enqueue(api, cfgs["QRetry"], "retry")
    expect(wait(lambda: len(calls["QRetry"]) >= 3, 30), "retry: three attempts happen")
    c = calls["QRetry"]
    if len(c) >= 3:
        g1, g2 = c[1] - c[0], c[2] - c[1]
        expect(1.1 <= g1 <= 2.6 and 2.3 <= g2 <= 4.2 and g2 > g1 * 1.7,
               "retry: delay before attempt 2 = %.1f s (initial 1.2), before attempt 3 = %.1f s (x factor 2 = 2.4)" % (g1, g2))
    expect(wait(done("QRetry", 2), 15), "retry: the item succeeded on its third attempt and completed")

    # broken queue and re-queue
    calls["QRetry"] = []
    qw.enqueue(api, cfgs["QRetry"], "broken")
    inc = lambda: qw.broken_items(api, cfgs["QRetry"])
    expect(wait(lambda: len(inc()) == 1, 40), "broken: after the last attempt the item becomes an incident (broken queue)")
    expect(len(calls["QRetry"]) == 3, "broken: exactly 3 attempts were made (%d)" % len(calls["QRetry"]))
    expect(any(x["alert"] == "broken" for x in alerts), "broken: alert raised")
    state["fixed"] = True
    expect(qw.requeue_broken(api, cfgs["QRetry"]) == 1, "requeue-broken: 1 item re-queued")
    expect(wait(done("QRetry", 3), 15) and not inc(), "requeue-broken: the item is processed and the incident is gone")

    # delayed
    try:
        qw.enqueue(api, cfgs["QSerial"], "x", process_at="2026-12-01T10:00:00Z")
        expect(False, "delayed: processAt on an immediate queue is refused")
    except ValueError:
        expect(True, "delayed: processAt on an immediate queue is refused")
    at = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=9)
    t1 = time.time()
    qw.enqueue(api, cfgs["QDelayed"], "later", process_at=at.isoformat(timespec="seconds"))
    qw.enqueue(api, cfgs["QDelayed"], "now")
    expect(wait(lambda: len(calls.get("QDelayed", [])) >= 1, 10), "delayed: an item without processAt is processed now")
    time.sleep(3)
    expect(len(calls["QDelayed"]) == 1, "delayed: the item with processAt is not processed early")
    expect(wait(lambda: len(calls["QDelayed"]) == 2, 20) and calls["QDelayed"][1] >= at.timestamp() - 1.5,
           "delayed: it is processed at processAt")

    # threads per node
    for name, n in (("QSerial", 3), ("QPar", 3)):
        for i in range(n):
            qw.enqueue(api, cfgs[name], "%s-%d" % (name, i))
    expect(wait(done("QSerial", 3), 30) and wait(done("QPar", 3), 30), "threads: all items processed")
    expect(w.stats["QSerial"]["max_running"] == 1 and w.stats["QPar"]["max_running"] == 3,
           "threads: 1 thread ran %d item(s) at a time, 3 threads ran %d" % (w.stats["QSerial"]["max_running"], w.stats["QPar"]["max_running"]))

    # auto optimize
    for i in range(8):
        qw.enqueue(api, cfgs["QAuto"], "a-%d" % i)
    expect(wait(done("QAuto", 8), 45), "auto optimize: all items processed")
    mr = w.stats["QAuto"]["max_running"]
    expect(1 < mr <= 4, "auto optimize: threads grew with the backlog to %d, never above the cap of 4" % mr)

    # interrupt + long running
    qw.enqueue(api, cfgs["QSlow"], "slow")
    expect(wait(lambda: any(x["alert"] == "interrupted" and x["queue"] == "QSlow" for x in alerts), 15), "interrupt: a slow attempt is interrupted (alert)")
    expect(any(x["alert"] == "long_running" and x["queue"] == "QSlow" for x in alerts), "long running: alert raised")
    expect(wait(done("QSlow", 1), 20), "interrupt: the next attempt succeeded and the item completed")

    # backlog + ready waiting
    qw.enqueue(api, cfgs["QRetry"], "bl-0")
    time.sleep(0.5)
    for i in range(1, 6):
        qw.enqueue(api, cfgs["QRetry"], "bl-%d" % i)
    expect(wait(lambda: any(x["alert"] == "backlog" for x in alerts), 15), "backlog: more ready items than the maximum (3) raises the alert")
    expect(wait(lambda: any(x["alert"] == "ready_waiting" for x in alerts), 15), "ready waiting: an item waiting longer than the threshold raises the alert")
    state["gate"].set()
    expect(wait(done("QRetry", 3 + 6), 40), "backlog: the queue drains once the handler is free")

    # duplicates
    n0 = len(instances("QPar"))
    qw.enqueue(api, cfgs["QPar"], "dup")
    qw.enqueue(api, cfgs["QPar"], "dup")
    wait(lambda: len(instances("QPar")) >= n0 + 2, 10)
    expect(len(instances("QPar")) == n0 + 2, "duplicates: queueing the same item twice makes two items (as in Pega)")
    n1 = len(instances("QOff"))
    # dedupe is checked on the disabled queue: its instance stays active (no worker), so the second message is ignored
    qw.enqueue(api, cfgs["QOff"], "same", dedupe=True)
    qw.enqueue(api, cfgs["QOff"], "same", dedupe=True)
    time.sleep(2)
    expect(len(instances("QOff")) == n1 + 1, "duplicates: with dedupe the same item id is ignored while its item is still active")

    # disabled queue enabled
    w.stop()
    on = dict(cfgs["QOff"], enabled=True)
    w2 = qw.QueueWorker(api, [on], {"QOff": handlers["QOff"]}, qw.Alerts(), poll_ms=800)
    w2.start()
    expect(wait(lambda: len(calls.get("QOff", [])) >= 2, 20), "enabled later: the items queued while it was off are processed now")
    w2.stop()

    st, r = rt.api(a.api, "POST", "/v2/incidents/search", {"filter": {"state": "ACTIVE"}})
    mine = [i for i in r.get("items", []) if i["processDefinitionId"].startswith("PegaQueue_")]
    expect(not mine, "no incident left by the test (%d)" % len(mine))
    print("finished in %d s; alerts raised: %s" % (time.time() - t0, sorted({x["alert"] for x in alerts})))
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
