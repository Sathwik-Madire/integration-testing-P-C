#!/usr/bin/env python3
"""Unit tests of the Kafka entry (design B) of the Pega queue processor -> Camunda 8.9 mapping: the Kafka Consumer connector on the
message start event, the producer side, the options and the CLI. Synthetic data only; no Kafka and no Camunda needed
(the live behaviour is tested by c8run_queueproc_kafka_test.py).

Usage: test_queueproc_kafka_c8_9.py          Exit codes: 0 pass | 1 failure
"""
import json
import os
import subprocess
import sys
import tempfile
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

import queueproc_c8_9_kafka as kf  # noqa: E402
import queueproc_c8_9_kafka_producer as kp  # noqa: E402
import queueproc_c8_9_map as qm  # noqa: E402
import queueproc_c8_9_worker as qw  # noqa: E402

BP = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
ZB = "{http://camunda.org/schema/zeebe/1.0}"

# The property names and dropdown values of element template io.camunda.connectors.inbound.KafkaMessageStart.v1 (version 7) as
# published in camunda/connectors tag 8.9.23 (connectors/kafka/element-templates/kafka-inbound-connector-start-message.json).
TEMPLATE_PROPERTIES = {
    "inbound.type", "authenticationType", "authentication.username", "authentication.password", "topic.bootstrapServers",
    "topic.topicName", "groupId", "additionalProperties", "offsets", "autoOffsetReset", "schemaStrategy.type", "schemaStrategy.schema",
    "schemaStrategy.schemaType", "schemaStrategy.schemaRegistryUrl", "activationCondition", "consumeUnmatchedEvents",
    "correlationRequired", "correlationKeyExpression", "messageIdExpression", "messageTtl", "deduplicationModeManualFlag",
    "deduplicationId", "deduplicationMode", "resultVariable", "resultExpression"}
TEMPLATE_CHOICES = {"authenticationType": {"credentials", "custom"}, "autoOffsetReset": {"none", "latest", "earliest"},
                    "schemaStrategy.type": {"noSchema", "inlineSchema", "schemaRegistry"}, "correlationRequired": {"notRequired", "required"},
                    "deduplicationMode": {"AUTO", "MANUAL"}}


def rule(name="Recon", **summary):
    s = {"activity": "ReconMatch", "class": "App-Work", "processing_mode": "Immediate", "max_attempts": "3", "initial_interval": "1",
         "interval_factor": "2.0", "max_threads": "2", "node_types": "BackgroundProcessing", "node_type_list": ["BackgroundProcessing"],
         "enabled": "true", "long_running_threshold_ms": "2000", "interrupt_threshold_ms": "900000", "max_ready_messages": "5000"}
    s.update(summary)
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261117T062404.385 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": "%s #20261117T062404.385 GMT" % name.upper(), "ruleset": "App", "summary": s, "properties": {"pyRuleName": name}}


def mapped_kafka(r, **opts):
    return qm.map_queue(r, {}, "8.9", "kafka", kf.options(**opts))


def start_props(bpmn):
    start = ET.fromstring(bpmn).find(BP + "process").find(BP + "startEvent")
    props = {p.get("name"): p.get("value") for p in start.find(BP + "extensionElements").find(ZB + "properties")}
    return start, props


def test_consumer_uses_only_properties_and_values_of_the_pinned_template():
    p = dict(kf.consumer("Recon", kf.options())["properties"])
    assert set(p) <= TEMPLATE_PROPERTIES, sorted(set(p) - TEMPLATE_PROPERTIES)
    for k, allowed in TEMPLATE_CHOICES.items():
        assert k not in p or p[k] in allowed, (k, p[k])
    assert p["inbound.type"] == "io.camunda:connector-kafka-inbound:1"
    assert kf.TEMPLATE_ID == "io.camunda.connectors.inbound.KafkaMessageStart.v1" and kf.TEMPLATE_VERSION == 7


def test_every_property_that_keeps_pegas_behaviour_is_set():
    p = dict(kf.consumer("Recon", kf.options(bootstrap="k:9092"))["properties"])
    assert p["topic.topicName"] == "pega.queue.Recon" and p["topic.bootstrapServers"] == "k:9092"
    assert p["groupId"] == "pega-qp-recon"  # explicit: an empty one is generated from a key that can change on upgrade
    assert p["autoOffsetReset"] == "earliest"  # a record produced before the connector first started is still processed
    assert p["consumeUnmatchedEvents"] == "true"  # a malformed record is committed and skipped, the subscription keeps running
    assert p["activationCondition"] == "=value instance of context and (value.itemId instance of string or value.itemId instance of number)"
    assert p["correlationRequired"] == "notRequired"  # a message START event: no correlation key
    assert p["messageIdExpression"] == "=if value.messageId instance of string then value.messageId else string(value.itemId)"
    assert p["messageTtl"] == "PT1H" and p["resultExpression"] == "=value" and p["schemaStrategy.type"] == "noSchema"
    assert p["authenticationType"] == "credentials" and p["authentication.username"] == "{{secrets.PEGA_KAFKA_USERNAME}}"
    assert "additionalProperties" not in p


def test_options_are_validated_and_overridable():
    for bad in ({"auth": "custom"}, {"auth": "oauth"}, {"dedupe_ttl": "1 hour"}, {"properties": "[1]"}, {"properties": "{nope"}):
        try:
            kf.options(**bad)
            assert False, bad
        except ValueError:
            pass
    o = kf.options(auth="custom", properties='{"security.protocol": "PLAINTEXT"}', topic_prefix="qp.", group_prefix="g-", dedupe_ttl="P1D")
    p = dict(kf.consumer("Daily Recon", o)["properties"])
    assert p["authenticationType"] == "custom" and "authentication.username" not in p
    assert json.loads(p["additionalProperties"][1:]) == {"security.protocol": "PLAINTEXT"} and p["additionalProperties"].startswith("=")
    assert p["topic.topicName"] == "qp.Daily_Recon" and p["groupId"] == "g-daily_recon" and p["messageTtl"] == "P1D"


def test_bpmn_has_the_connector_on_the_message_start_event_and_the_timer_only_when_delayed():
    for delayed in (False, True):
        it, bpmn = mapped_kafka(rule(processing_mode="Delayed" if delayed else "Immediate"), bootstrap="k:9092")
        root = ET.fromstring(bpmn)
        proc = root.find(BP + "process")
        start, props = start_props(bpmn)
        assert start.get(ZB + "modelerTemplate") == kf.TEMPLATE_ID and start.get(ZB + "modelerTemplateVersion") == "7"
        assert start.find(BP + "messageEventDefinition") is not None and root.find(BP + "message").get("name") == "pega.queue.Recon"
        kids = [c.tag for c in start]
        assert kids.index(BP + "extensionElements") < kids.index(BP + "outgoing") < kids.index(BP + "messageEventDefinition"), kids
        assert props["topic.topicName"] == "pega.queue.Recon" and props["groupId"] == "pega-qp-recon"
        assert bool(proc.findall(BP + "intermediateCatchEvent")) == delayed
        task = proc.find(BP + "serviceTask")
        assert task.find(BP + "extensionElements").find(ZB + "taskDefinition").get("type") == "pega.queue.Recon"
        assert it["entry"] == "kafka" and it["enqueue"]["kafka_topic"] == "pega.queue.Recon" and it["enqueue"]["key"] == "itemId"
        assert ("processAt" in it["enqueue"]["value"]) == delayed
        assert it["worker_config"]["entry"] == "kafka" and it["worker_config"]["kafka"]["topic"] == "pega.queue.Recon"
        assert any(f["pega"] == "Kafka stream of the queue" for f in it["fields"]) and len(it["fields"]) == 14


def test_message_entry_is_unchanged():
    it, bpmn = qm.map_queue(rule(), {}, "8.9")
    start = ET.fromstring(bpmn).find(BP + "process").find(BP + "startEvent")
    assert start.find(BP + "extensionElements") is None and start.get(ZB + "modelerTemplate") is None
    assert it["entry"] == "message" and "kafka" not in it["worker_config"] and len(it["fields"]) == 13


def test_producer_record_has_a_fresh_message_id_per_item_unless_dedupe():
    k1, v1 = kp.record("A1", {"amount": 5})
    k2, v2 = kp.record("A1", {"amount": 5})
    a, b = json.loads(v1), json.loads(v2)
    assert k1 == k2 == "A1" and a["itemId"] == "A1" and a["amount"] == 5 and "processAt" not in a
    assert a["messageId"] != b["messageId"] and a["messageId"].startswith("A1:")  # two queued items are two items, as in Pega
    assert json.loads(kp.record("A1", dedupe=True)[1])["messageId"] == "A1"
    assert json.loads(kp.record("A1", process_at="2026-12-01T10:00:00Z")[1])["processAt"] == "2026-12-01T10:00:00Z"
    try:
        kp.record("A1", process_at="tomorrow")
        assert False
    except ValueError:
        pass


def test_producer_sends_through_a_command_and_the_worker_enqueue_uses_it():
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "got.txt")
        stub = os.path.join(d, "stub.py")
        open(stub, "w").write("import sys\nopen(sys.argv[2], 'a', encoding='utf-8').write(sys.argv[1] + '|' + sys.stdin.read())\n")
        os.environ["PEGA_KAFKA_PRODUCE_CMD"] = '"%s" "%s" {topic} "%s"' % (sys.executable, stub, out)
        try:
            assert kp.send("pega.queue.Recon", "X1", {"n": 1}) == "X1"
            q = qm.map_queue(rule(), {}, "8.9", "kafka", kf.options())[0]["worker_config"]
            qw.enqueue(None, q, "X2", {"n": 2}, None, True)  # the worker's enqueue writes to the topic, no Camunda API involved
            lines = open(out, encoding="utf-8").read().splitlines()
            assert len(lines) == 2 and lines[0].startswith("pega.queue.Recon|X1\t") and lines[1].startswith("pega.queue.Recon|X2\t")
            assert json.loads(lines[1].split("\t", 1)[1])["messageId"] == "X2"
            os.environ["PEGA_KAFKA_PRODUCE_CMD"] = '"%s" -c "import sys; sys.exit(3)"' % sys.executable
            try:
                kp.send("t", "X3")
                assert False
            except RuntimeError as e:
                assert "failed (3)" in str(e)
        finally:
            del os.environ["PEGA_KAFKA_PRODUCE_CMD"]


def test_delayed_queue_rejects_nothing_but_an_undelayed_queue_rejects_process_at():
    q = qm.map_queue(rule(), {}, "8.9", "kafka", kf.options())[0]["worker_config"]
    try:
        qw.enqueue(None, q, "X", {}, "2026-12-01T10:00:00Z")
        assert False
    except ValueError as e:
        assert "not delayed" in str(e)


def test_producer_task_xml_is_well_formed_and_uses_the_pinned_outbound_template():
    o = kf.options(bootstrap="k:9092")
    x = kf.producer_task_xml("Recon", o)
    root = ET.fromstring('<d xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0">%s</d>' % x)
    t = root.find(BP + "serviceTask")
    assert t.get(ZB + "modelerTemplate") == "io.camunda.connectors.KAFKA.v1" and t.get(ZB + "modelerTemplateVersion") == "6"
    ext = t.find(BP + "extensionElements")
    assert ext.find(ZB + "taskDefinition").get("type") == "io.camunda:connector-kafka:1"
    targets = {i.get("target"): i.get("source") for i in ext.find(ZB + "ioMapping")}
    assert targets["topic.topicName"] == "pega.queue.Recon" and targets["message.key"] == "=itemId" and "messageId" in targets["message.value"]
    assert set(targets) <= {"authentication.username", "authentication.password", "topic.bootstrapServers", "topic.topicName",
                            "additionalProperties", "schemaStrategy.type", "message.key", "message.value", "headers"}


def test_cli_kafka_entry_writes_every_artifact_and_message_entry_writes_none_of_them():
    ex = {"categories": {"queue_processors": [rule("Recon"), rule("Late", processing_mode="Delayed", enabled="false")],
                         "integration_activities": []}}
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "e.json")
        json.dump(ex, open(p, "w"))
        cli = [sys.executable, "-I", os.path.join(TOOLS, "queueproc_c8_9_map.py"), p]
        out = os.path.join(d, "k")
        r = subprocess.run(cli + ["--out-dir", out, "--strict", "--kafka-bootstrap", "broker:9092"], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        assert sorted(os.listdir(out)) == ["PegaQueue_Late.bpmn", "PegaQueue_Recon.bpmn", "handlers_stub.py", "kafka_producer.py", "producers",
                                           "queueprocessor-mapping.json", "worker-config.json"]
        assert sorted(os.listdir(os.path.join(out, "producers"))) == ["Late.json", "Recon.json"]
        late = json.load(open(os.path.join(out, "producers", "Late.json")))
        assert late["topic"] == "pega.queue.Late" and "processAt" in late["value"] and "bpmn_service_task" in late
        cfg = json.load(open(os.path.join(out, "worker-config.json")))["queues"]
        assert [q["entry"] for q in cfg] == ["kafka", "kafka"] and cfg[0]["kafka"]["bootstrap"] == "broker:9092"
        assert json.load(open(os.path.join(out, "queueprocessor-mapping.json")))["entry"] == "kafka"
        _, props = start_props(open(os.path.join(out, "PegaQueue_Recon.bpmn"), encoding="utf-8").read())
        assert props["topic.bootstrapServers"] == "broker:9092"
        # a bad option exits 2; --entry message writes neither producers nor kafka_producer.py
        r = subprocess.run(cli + ["--out-dir", out, "--kafka-auth", "custom"], capture_output=True, text=True)
        assert r.returncode == 2 and "--kafka-properties" in r.stderr
        out2 = os.path.join(d, "m")
        r = subprocess.run(cli + ["--out-dir", out2, "--entry", "message"], capture_output=True, text=True)
        assert r.returncode == 0 and "producers" not in os.listdir(out2) and "kafka_producer.py" not in os.listdir(out2)
        assert json.load(open(os.path.join(out2, "queueprocessor-mapping.json")))["entry"] == "message"


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("queue processor Kafka entry (Camunda 8.9) tests passed")
