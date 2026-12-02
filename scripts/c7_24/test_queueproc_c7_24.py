#!/usr/bin/env python3
"""Unit tests of the Pega queue processor -> Camunda 7.24 converter: BPMN, mapping, worker helpers, producer, options and CLI.
Synthetic data only; no Kafka and no engine needed (the live behaviour is tested by c7_24_queueproc_test.py).

Usage: test_queueproc_c7_24.py          Exit codes: 0 pass | 1 failure
"""
import json
import os
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-queue-processor-to-camunda-c7-24", "scripts"))
sys.path.insert(0, TOOLS)
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts")))
import queueproc_c7_24_app as qa  # noqa: E402
import queueproc_c7_24_bpmn as qb  # noqa: E402
import queueproc_c7_24_kafka as kf  # noqa: E402
import queueproc_c7_24_kafka_producer as kp  # noqa: E402
import queueproc_c7_24_map as qm  # noqa: E402
import queueproc_c7_24_worker as qw  # noqa: E402

BP = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
CAM = "{http://camunda.org/schema/1.0/bpmn}"
fails = []


def check(cond, msg):
    print(("ok    " if cond else "FAIL  ") + msg)
    if not cond:
        fails.append(msg)


def qp(name, **kw):
    s = {"activity": "Act" + name, "class": "App-Work", "processing_mode": "Immediate", "max_attempts": "3", "initial_interval": "1",
         "interval_factor": "2.0", "max_threads": "1", "node_types": "BackgroundProcessing", "node_type_list": ["BackgroundProcessing"],
         "enabled": "true"}
    s.update(kw)
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261201T000000.000 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": "%s #20261201T000000.000 GMT" % name.upper(), "ruleset": "App", "summary": s, "properties": {"pyRuleName": name}}


def bpmn(delayed):
    xml = qb.build_process("PegaQueue_X", "X", "doc", "pega.queue.X", delayed, "pega.queue.X", {"pegaActivity": "ActX", "maxAttempts": 3})
    return ET.fromstring(xml.encode("utf-8"))


def main():
    # ---- BPMN
    root = bpmn(False)
    proc = root.find(BP + "process")
    check(proc.get(CAM + "historyTimeToLive") == "P30D", "bpmn: historyTimeToLive is set (required by the engine since 7.20)")
    start = proc.find(BP + "startEvent")
    check(start.find(BP + "messageEventDefinition") is not None and root.find(BP + "message").get("name") == "pega.queue.X",
          "bpmn: message start event with the queue's message name")
    task = proc.find(BP + "serviceTask")
    check(task.get(CAM + "type") == "external" and task.get(CAM + "topic") == "pega.queue.X", "bpmn: external task on the queue's topic")
    check(proc.find(BP + "intermediateCatchEvent") is None, "bpmn: an immediate processor has no timer")
    names = [e.get("name") for e in task.iter(CAM + "property")]
    check(names == ["pegaActivity", "maxAttempts"], "bpmn: the Pega settings are kept as extension properties (%s)" % names)
    d = bpmn(True).find(BP + "process")
    t = d.find(BP + "intermediateCatchEvent")
    check(t is not None and "processAt" in t.find(BP + "timerEventDefinition").find(BP + "timeDate").text, "bpmn: a delayed processor waits for processAt")
    flows = {f.get("sourceRef"): f.get("targetRef") for f in d.findall(BP + "sequenceFlow")}
    check(flows == {"Start_Item": "Timer_Delay", "Timer_Delay": "Task_Process", "Task_Process": "End_Item"}, "bpmn: start -> timer -> task -> end")
    no_ttl = ET.fromstring(qb.build_process("P", "P", "d", "m", False, "t", {}, history_ttl=None).encode()).find(BP + "process")
    check(no_ttl.get(CAM + "historyTimeToLive") is None, "bpmn: history_ttl=None leaves the attribute out")

    # ---- worker helpers
    check(qw.typed({"a": 1})["type"] == "Json" and qw.typed(True)["type"] == "Boolean" and qw.typed(3)["type"] == "Long"
          and qw.typed(1.5)["type"] == "Double" and qw.typed(None)["type"] == "Null" and qw.typed("x")["type"] == "String",
          "worker: variables are typed (Json for dict/list)")
    cfg = {"retries": 3, "initial_delay_seconds": 1.0, "delay_factor": 2.0}
    check([qw.backoff_ms(cfg, r) for r in (3, 2, 1)] == [1000, 2000, 4000], "worker: retry timeout = initial delay x factor^(attempt-1)")
    check(qw.iso_check("2026-12-01T10:00:00+00:00") and _raises(lambda: qw.iso_check("tomorrow")), "worker: processAt must be ISO-8601")

    # ---- enqueue (message entry) against a fake engine
    calls = []

    def api(method, path, body=None):
        calls.append((method, path, body))
        if "count" in path:
            return 200, {"count": 0}
        return 200, {}

    q = {"name": "X", "process_id": "PegaQueue_X", "message_name": "pega.queue.X", "delayed": False}
    k = qw.enqueue(api, q, "i1", {"n": 1})
    post = [c for c in calls if c[0] == "POST"][0]
    check(post[1] == "/message" and post[2]["messageName"] == "pega.queue.X" and post[2]["businessKey"].startswith("i1:")
          and post[2]["processVariables"]["itemId"]["value"] == "i1", "enqueue: POST /message, unique business key, itemId variable")
    check(_raises(lambda: qw.enqueue(api, q, "i2", process_at="2026-12-01T10:00:00+00:00")), "enqueue: processAt on an immediate queue is refused")
    calls.clear()
    qw.enqueue(api, dict(q, delayed=True), "i3", process_at="2026-12-01T10:00:00+00:00")
    check([c for c in calls if c[0] == "POST"][0][2]["processVariables"]["processAt"]["value"].startswith("2026-12-01"), "enqueue: processAt is a variable")
    calls.clear()

    def api_dup(method, path, body=None):
        calls.append((method, path, body))
        return 200, {"count": 1 if "history" in path else 0}

    check(qw.enqueue(api_dup, q, "i4", dedupe=True) == "i4" and not [c for c in calls if c[0] == "POST"]
          and any("processInstanceBusinessKey=i4" in c[1] for c in calls), "enqueue: dedupe checks running and history instances, posts nothing")

    # ---- Kafka entry
    check(kp.record("a", {"x": 1}, None, False)[0] == "a" and json.loads(kp.record("a", {"x": 1}, None, False)[1])["messageId"].startswith("a:")
          and json.loads(kp.record("a", {}, None, True)[1])["messageId"] == "a", "producer: key = item id, unique messageId unless dedupe")
    o = kf.options(history_ttl="P7D", java_package="com.acme.q", engine_rest="http://e/engine-rest")
    check(o["history_ttl"] == "P7D" and o["java_package"] == "com.acme.q", "options: given values are kept")

    # ---- generated consumer: official external task client starter
    q1 = {"name": "Recon", "topic": "pega.queue.Recon", "class": "Org-Work", "retries": 3, "initial_delay_seconds": 2.0, "delay_factor": 2.0,
          "max_threads": 2, "message_name": "pega.queue.Recon", "process_id": "PegaQueue_Recon",
          "kafka": {"topic": "pega.queue.Recon", "group_id": "g", "dedupe_window_seconds": 60}}
    ko = kf.options()
    gen = qa.generate([q1], ko, {"files": {}, "functions": {"Recon": "reconcile"}})
    pom_x, yml_x = gen["pom.xml"], gen["src/main/resources/application.yml"]
    hj = [t for n, t in gen.items() if n.endswith("ActivityHandlers.java")]
    check("camunda-bpm-spring-boot-starter-external-task-client</artifactId><version>7.24.0" in pom_x and "<version>3.5.5</version>" in pom_x
          and "camunda-external-task-client</artifactId>" not in pom_x and "jaxb-runtime" in pom_x, "app: pom has the official starter 7.24.0 on Spring Boot 3.5.5")
    check("camunda.bpm.client:" in yml_x and "lock-duration: 60000" in yml_x and "max-tasks: 2" in yml_x and "async-response-timeout" in yml_x
          and "basic-auth:" in yml_x and '"[pega.queue.Recon]":' in yml_x, "app: camunda.bpm.client.* settings (base-url, lock-duration, max-tasks, long polling, basic-auth, subscription)")
    check(len(hj) == 1 and '@ExternalTaskSubscription("pega.queue.Recon")' in hj[0] and "ExternalTaskHandler handleRecon()" in hj[0]
          and "Activities::reconcile" in hj[0] and "service.handleFailure(task," in hj[0] and "before - 1, wait" in hj[0]
          and "ExternalTaskClient" not in hj[0] and "@JobWorker" not in hj[0], "app: @ExternalTaskSubscription handler bean runs the activity and reports retries-1")
    check(not [n for n in gen if n.endswith("ActivityWorkers.java")] and "camunda.bpm.client" not in qa.generate([q1], ko)["src/main/resources/application.yml"]
          and "starter-external-task-client" not in qa.generate([q1], ko)["pom.xml"], "app: no handler config or dependency without activities")

    # ---- mapper + CLI
    with tempfile.TemporaryDirectory() as tmp:
        ex = os.path.join(tmp, "e.json")
        json.dump({"categories": {"queue_processors": [qp("Plain"), qp("Late", processing_mode="Delayed"), qp("Off", enabled="false")],
                                  "integration_activities": []}}, open(ex, "w"))
        out = os.path.join(tmp, "out")
        check(qm.main([ex, "--out-dir", out, "--entry", "kafka"]) == 0, "cli: kafka entry maps 3 queues")
        files = set(os.listdir(out))
        check({"queueprocessor-mapping.json", "worker-config.json", "kafka-consumer", "producers", "kafka_producer.py"} <= files
              and len([f for f in files if f.endswith(".bpmn")]) == 3, "cli: BPMNs, mapping, worker config, consumer, producers (%s)" % sorted(files))
        m = json.load(open(os.path.join(out, "queueprocessor-mapping.json")))
        check(m.get("schema") == "pega-c7-queueprocessor-mapping/1" and m.get("entry") == "kafka", "cli: mapping schema and entry")
        cfg = json.load(open(os.path.join(out, "worker-config.json")))["queues"]
        check({c["name"]: c["enabled"] for c in cfg} == {"Plain": True, "Late": True, "Off": False} and [c for c in cfg if c["delayed"]][0]["name"] == "Late",
              "cli: enabled and delayed flags")
        check(all(c["kafka"]["topic"].startswith("pega.queue.") and c["kafka"]["group_id"].startswith("pega-qp-") for c in cfg),
              "cli: one topic and explicit group id per queue")
        out2 = os.path.join(tmp, "out2")
        check(qm.main([ex, "--out-dir", out2, "--entry", "message"]) == 0 and not os.path.exists(os.path.join(out2, "kafka-consumer")),
              "cli: message entry generates no consumer")
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


def _raises(fn):
    try:
        fn()
    except Exception:
        return True
    return False


if __name__ == "__main__":
    sys.exit(main())
