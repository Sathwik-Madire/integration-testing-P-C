#!/usr/bin/env python3
"""Unit tests of the Pega queue processor -> Camunda 8.9 mapping (queueproc_c8_9_map / _bpmn / _worker, parser capture).
Synthetic data only, no Camunda needed (the live behaviour is tested by c8run_queueproc_test.py).

Usage: test_queueproc_c8_9.py          Exit codes: 0 pass | 1 failure
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = QUEUE_DIR
sys.path.insert(0, TOOLS)

import parser_integration as pi  # noqa: E402
import queueproc_c8_9_bpmn as qb  # noqa: E402
import queueproc_c8_9_map as qm  # noqa: E402
import queueproc_c8_9_worker as qw  # noqa: E402

BP = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
ZB = "{http://camunda.org/schema/zeebe/1.0}"


def rule(name="Recon", **summary):
    s = {"activity": "ReconMatch", "class": "App-Work", "processing_mode": "Immediate", "max_attempts": "3", "initial_interval": "1",
         "interval_factor": "2.0", "max_threads": "1", "node_types": "BackgroundProcessing", "node_type_list": ["BackgroundProcessing"],
         "enabled": "true", "long_running_threshold_ms": "2000", "interrupt_threshold_ms": "900000", "max_ready_messages": "5000"}
    s.update(summary)
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261117T062404.385 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": "%s #20261117T062404.385 GMT" % name.upper(), "ruleset": "App", "summary": s, "properties": {"pyRuleName": name}}


def mapped(r, prods=None):
    return qm.map_queue(r, prods or {}, "8.9")


def test_every_field_is_mapped_with_units():
    it, bpmn = mapped(rule())
    f = {x["pega"]: x for x in it["fields"]}
    assert f["pyInitialInterval (minutes)"]["camunda_value"] == "PT1M"  # minutes -> ISO duration
    assert f["pyMaxAttempts"]["camunda_value"] == 3 and f["pyMaxThreads"]["camunda_value"] == 1
    assert f["pyLongRunningInterruptThreshold (ms)"]["camunda_value"] == 900000
    assert f["pyIsEnabled"]["camunda_value"] is True and it["complete"] and it["unresolved"] == []
    assert len(it["fields"]) == 13  # every form field, none skipped
    cfg = it["worker_config"]
    assert cfg["initial_delay_seconds"] == 60 and cfg["delay_factor"] == 2.0 and cfg["job_type"] == "pega.queue.Recon"
    assert cfg["message_name"] == "pega.queue.Recon" and cfg["process_id"] == "PegaQueue_Recon" and cfg["node_types"] == ["BackgroundProcessing"]
    # the name keeps its case (pyRuleName), the key is upper case
    assert it["queue_processor"] == "Recon"


def test_form_defaults_when_the_rule_stores_nothing():
    it, _ = mapped(rule(max_attempts=None, initial_interval=None, interval_factor=None, max_threads=None,
                        long_running_threshold_ms=None, interrupt_threshold_ms=None, max_ready_messages=None))
    c = it["worker_config"]
    assert (c["retries"], c["initial_delay_seconds"], c["delay_factor"], c["threads"]) == (3, 60, 2.0, 1)  # the form's stated defaults
    assert c["long_running_threshold_ms"] is None and c["interrupt_threshold_ms"] is None and c["max_ready_messages"] is None
    assert any("alert off" in x["rule"] for x in it["fields"])


def test_bpmn_message_start_timer_only_when_delayed():
    for delayed in (False, True):
        it, bpmn = mapped(rule(processing_mode="Delayed" if delayed else "Immediate"))
        root = ET.fromstring(bpmn)
        proc = root.find(BP + "process")
        start = proc.find(BP + "startEvent")
        assert start.find(BP + "messageEventDefinition") is not None
        assert root.find(BP + "message").get("name") == "pega.queue.Recon"
        timers = proc.findall(BP + "intermediateCatchEvent")
        assert len(timers) == (1 if delayed else 0)
        if delayed:
            assert timers[0].find(BP + "timerEventDefinition/" + BP + "timeDate").text == qb.DELAY_EXPRESSION
        task = proc.find(BP + "serviceTask")
        td = task.find(BP + "extensionElements/" + ZB + "taskDefinition")
        assert td.get("type") == "pega.queue.Recon" and td.get("retries") == "3"
        hd = {h.get("key"): h.get("value") for h in task.iter(ZB + "header")}
        assert hd["retryBackoff"] == "PT1M" and hd["pegaDelayFactor"] == "2" and hd["pegaActivity"] == "ReconMatch"
        flows = proc.findall(BP + "sequenceFlow")
        assert len(flows) == (3 if delayed else 2)
        ids = {e.get("id") for e in proc if e.get("id")}
        assert all(f.get("sourceRef") in ids and f.get("targetRef") in ids for f in flows)  # every flow connects real elements
        assert it["delayed"] is delayed


def test_disabled_and_node_types_and_concurrency():
    it, _ = mapped(rule(enabled="false", node_type_list=["A", "B"], optimize_concurrency="true",
                        optimize_concurrency_property="pyOptimizeForConcurrency", max_threads="4"))
    c = it["worker_config"]
    assert c["enabled"] is False and c["node_types"] == ["A", "B"] and c["autoscale"] is True and c["threads"] == 4
    assert it["headers"]["pegaNodeTypes"] == "A,B"
    it2, _ = mapped(rule(initial_interval="0.5", interval_factor="3"))
    assert it2["worker_config"]["initial_delay_seconds"] == 30 and it2["worker_config"]["delay_factor"] == 3.0
    assert it2["headers"]["retryBackoff"] == "PT30S"


def test_missing_activity_is_unresolved():
    it, _ = mapped(rule(activity=None))
    assert not it["complete"] and any("pyActivityName" in u for u in it["unresolved"])


def test_parser_captures_every_field_and_queue_steps():
    P = {"pyActivityName": "A", "pyBaseClass": "C", "pyProcessingMode": "Delayed", "pyMaxAttempts": "5", "pyInitialInterval": "2",
         "pyIntervalFactor": "1.5", "pyMaxThreads": "2", "pyNodeTypesText": "Batch", "pyIsEnabled": "true",
         "pyNodeTypes": {"Batch": {}, "BIX": {}}, "pyLongRunningThreshold": "1000", "pyLongRunningInterruptThreshold": "60000",
         "pyMaxReadyToProcessStateMessages": "10", "pyIsDelayedProperty": "true", "pyOptimizeForConcurrency": "true",
         "pyOptimizeForConcurrencyLabel": "x", "pyPurpose": "Q"}
    s = pi.summarize("queue_processors", "RULE-ASYNC-QUEUEPROCESSOR", P)
    assert s["enabled"] == "true" and s["node_type_list"] == ["BIX", "Batch"] and s["long_running_threshold_ms"] == "1000"
    assert s["interrupt_threshold_ms"] == "60000" and s["max_ready_messages"] == "10" and s["optimize_concurrency"] == "true"
    assert s["optimize_concurrency_property"] == "pyOptimizeForConcurrency"  # the label property is not taken
    calls = pi._integration_calls({"pySteps": [{"pyStepsActivityName": "Queue-For-Processing",
                                                "pyStepsCallParams": {"QueueProcessor": "\"Q\"", "DateTimeForProcessing": ".At"}}]})
    assert calls == [{"step": 1, "kind": "queue", "method": "Queue-For-Processing",
                      "params": {"QueueProcessor": "\"Q\"", "DateTimeForProcessing": ".At"},
                      "raw_step_fields": {"pyStepsActivityName": "Queue-For-Processing"}}], calls
    # parameter names with a px/py/pz prefix are kept exactly as stored (the explicit-parameter filter drops them for other steps)
    c2 = pi._integration_calls({"pySteps": [{"pyStepsActivityName": "Queue-For-Processing", "pyStepsQueueName": "Q",
                                             "pyStepsCallParams": {"pyQueueProcessor": "\"Q\"", "pyDateTime": ".At"}}]})[0]
    assert c2["params"] == {"pyQueueProcessor": "\"Q\"", "pyDateTime": ".At"} and c2["raw_step_fields"]["pyStepsQueueName"] == "Q", c2
    # standard (the three processors Pega ships) or dedicated
    assert s["queue_type"] == "dedicated"
    std = pi.summarize("queue_processors", "RULE-ASYNC-QUEUEPROCESSOR", {"pyRuleName": "pzStandardProcessor", "pyActivityName": "A"})
    assert std["queue_type"] == "standard"


def test_producers_are_found_by_value():
    act = {"name": "APP-WORK PRODUCER", "summary": {"calls": [
        {"step": 2, "kind": "queue", "method": "Queue-For-Processing", "params": {"Anything": "\"recon\"", "DateTimeForProcessing": ".When"}},
        {"step": 3, "kind": "queue", "method": "Queue-For-Processing", "params": {"X": "Other"}},
        {"step": 4, "kind": "email", "activity": "SendSimpleEmail", "params": {}}]}}
    found, orphan = qm.producers({"integration_activities": [act]}, {"RECON"})
    assert found["RECON"][0]["queue_parameter"] == "Anything" and found["RECON"][0]["process_at_parameter"] == "DateTimeForProcessing"
    assert len(orphan) == 1 and orphan[0]["step"] == 3


def test_backoff_grows_by_the_factor():
    cfg = {"retries": 3, "initial_delay_seconds": 60, "delay_factor": 2.0}
    assert [qw.backoff_ms(cfg, r) for r in (3, 2, 1)] == [60000, 120000, 240000]
    assert qw.backoff_ms({"retries": 5, "initial_delay_seconds": 1.2, "delay_factor": 1.0}, 4) == 1200


class FakeApi:
    """Records calls; serves the given jobs once."""

    def __init__(self, jobs):
        self.jobs, self.calls, self.lock = list(jobs), [], threading.Lock()

    def __call__(self, method, path, payload=None, timeout=0):
        with self.lock:
            self.calls.append((method, path, payload))
            if path == "/v2/jobs/activation":
                if self.jobs:
                    return 200, {"jobs": [self.jobs.pop(0)]}
                time.sleep(0.05)
                return 200, {"jobs": []}
            if path == "/v2/messages/publication":
                return 200, {"messageKey": "1"}  # the real endpoint answers 200 with the message key
        return 204, {}


def cfg(**kw):
    c = {"name": "Q", "job_type": "pega.queue.Q", "enabled": True, "node_types": ["N"], "retries": 3, "initial_delay_seconds": 0.5,
         "delay_factor": 2.0, "threads": 1, "autoscale": False, "long_running_threshold_ms": None, "interrupt_threshold_ms": None,
         "max_ready_messages": None, "delayed": False, "message_name": "pega.queue.Q", "process_id": "PegaQueue_Q"}
    c.update(kw)
    return c


def drive(api, c, handler, wait=0.6, **kw):
    alerts = []
    w = qw.QueueWorker(api, [c], {"Q": handler}, qw.Alerts(callback=alerts.append), node_type="N", monitor_interval=60, poll_ms=50, **kw)
    w.start()
    time.sleep(wait)
    w.stop(2)
    return w, alerts


def test_worker_completes_fails_and_interrupts():
    job = lambda k, r: {"jobKey": k, "retries": r, "variables": {"itemId": "i%d" % k}}
    api = FakeApi([job(1, 3), job(2, 3), job(3, 1)])

    def handler(item):
        if item["itemId"] == "i2":
            raise ValueError("bad")
        if item["itemId"] == "i3":
            raise ValueError("last")
        return {"ok": 1}
    w, alerts = drive(api, cfg(), handler)
    posts = {p: pl for m, p, pl in api.calls if "/jobs/" in p}
    assert posts["/v2/jobs/1/completion"] == {"variables": {"ok": 1}}
    f2 = posts["/v2/jobs/2/failure"]
    assert f2["retries"] == 2 and f2["retryBackOff"] == 500 and "ValueError: bad" in f2["errorMessage"]
    f3 = posts["/v2/jobs/3/failure"]
    assert f3["retries"] == 0 and f3["retryBackOff"] == 0  # no attempt left: incident, no backoff
    assert [a["alert"] for a in alerts] == ["broken"] and w.stats["Q"]["completed"] == 1 and w.stats["Q"]["failed"] == 2
    # interrupt
    api = FakeApi([job(7, 2)])
    w, alerts = drive(api, cfg(interrupt_threshold_ms=100, long_running_threshold_ms=50), lambda item: time.sleep(1), wait=0.8)
    fail = [pl for m, p, pl in api.calls if p == "/v2/jobs/7/failure"][0]
    assert "interrupted after" in fail["errorMessage"] and fail["retries"] == 1
    assert {a["alert"] for a in alerts} == {"interrupted", "long_running"}
    act = [pl for m, p, pl in api.calls if p == "/v2/jobs/activation"][0]
    assert act["timeout"] == 100 + qw.SPARE_TIMEOUT_MS and act["type"] == "pega.queue.Q"


def test_worker_serves_only_enabled_queues_of_its_node_type():
    qs = [cfg(name="A", node_types=["N"]), cfg(name="B", enabled=False), cfg(name="C", node_types=["M"])]
    w = qw.QueueWorker(FakeApi([]), qs, {}, node_type="N")
    assert [q["name"] for q in w.queues] == ["A"]


def test_enqueue_rules():
    api = FakeApi([])
    qw.enqueue(api, cfg(), "item", {"a": 1})
    m, p, pl = api.calls[-1]
    assert p == "/v2/messages/publication" and pl["name"] == "pega.queue.Q" and pl["variables"] == {"a": 1, "itemId": "item"}
    assert pl["correlationKey"].startswith("item:") and pl["messageId"] == pl["correlationKey"]
    qw.enqueue(api, cfg(), "item", dedupe=True)
    assert api.calls[-1][2]["correlationKey"] == "item"
    qw.enqueue(api, cfg(delayed=True), "item", process_at="2026-12-01T10:00:00Z")
    assert api.calls[-1][2]["variables"]["processAt"] == "2026-12-01T10:00:00Z"
    for bad in (dict(process_at="2026-12-01T10:00:00Z"), ):  # not a delayed queue
        try:
            qw.enqueue(api, cfg(), "x", **bad)
            assert False
        except ValueError:
            pass
    try:
        qw.enqueue(api, cfg(delayed=True), "x", process_at="tomorrow")
        assert False
    except ValueError:
        pass


def test_cli_outputs_and_exit_codes():
    ex = {"categories": {"queue_processors": [rule("Recon"), rule("Off", enabled="false")], "integration_activities": []}}
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "e.json")
        json.dump(ex, open(p, "w"))
        out = os.path.join(d, "o")
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_map.py"), p, "--out-dir", out, "--strict",
                            "--entry", "message"], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        assert sorted(os.listdir(out)) == ["PegaQueue_Off.bpmn", "PegaQueue_Recon.bpmn", "handlers_stub.py", "queueprocessor-mapping.json",
                                            "worker-config.json"]
        for f in os.listdir(out):
            if f.endswith(".bpmn"):
                ET.parse(os.path.join(out, f))
        stub = open(os.path.join(out, "handlers_stub.py")).read()
        ns = {}
        exec(compile(stub, "stub", "exec"), ns)
        assert sorted(ns["HANDLERS"]) == ["Off", "Recon"]
        try:
            ns["HANDLERS"]["Recon"]({})
            assert False
        except NotImplementedError:
            pass
        # a worker with an enabled queue and no handler exits 3; bad input exits 2
        cfgp = os.path.join(out, "worker-config.json")
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_worker.py"), "run", "--config", cfgp,
                            "--api", "http://127.0.0.1:9"], capture_output=True, text=True)
        assert r.returncode == 3 and "no handler for Recon" in r.stderr, (r.returncode, r.stderr)
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_worker.py"), "enqueue", "--config", cfgp,
                            "--queue", "Nope", "--item-id", "1"], capture_output=True, text=True)
        assert r.returncode == 2
        json.dump({"categories": {}}, open(p, "w"))
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_map.py"), p, "--out-dir", out, "--camunda", "8.10"],
                           capture_output=True, text=True)
        assert r.returncode == 2
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_map.py"), os.path.join(d, "none.json"), "--out-dir", out],
                           capture_output=True, text=True)
        assert r.returncode == 2
        a = rule("A", activity=None)
        json.dump({"categories": {"queue_processors": [a]}}, open(p, "w"))
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_map.py"), p, "--out-dir", out, "--strict"],
                           capture_output=True, text=True)
        assert r.returncode == 4


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("queue processor (Camunda 8.9) tests passed")
