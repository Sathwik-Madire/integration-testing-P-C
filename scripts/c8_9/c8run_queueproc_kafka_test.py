#!/usr/bin/env python3
"""Acceptance test of the Kafka entry (design B) of queueproc_c8_9_map.py on a real Camunda 8 Run 8.9 and a real Kafka broker
(synthetic data only).

The queue is a Kafka topic and the Kafka Consumer connector (element template io.camunda.connectors.inbound.KafkaMessageStart.v1,
run by the connector runtime of c8run) starts one process instance per record. Checked with real timing:
  durable queue         records produced BEFORE the process was deployed are processed (autoOffsetReset=earliest)
  malformed records     a record that is not JSON, or has no itemId, is skipped and the subscription keeps running
  item data             the queued fields reach the handler as the item (itemId + data)
  retry delays          attempts fail twice: waits >= initial delay, then >= initial x factor, then succeeds
  broken queue          all attempts fail: incident JOB_NO_RETRIES; requeue-broken restores and completes it
  delayed processor     an item with processAt is not processed before that time
  duplicates            the same record delivered twice = one item; two queue calls with the same item id = two items;
                        dedupe=True with the same item id = one item
  disabled processor    records start instances whose jobs wait; they are processed once a worker serves the queue
  down time             (with --c8run-dir) records produced while c8run is stopped are processed once, after it is started again,
                        and records already processed are not processed again

Needs a running Kafka broker (--kafka-bootstrap) and the Kafka client jars (--kafka-lib, a folder with kafka-clients and
kafka-tools: used to create the topics and to produce through ConsoleProducer, because the Python standard library has no Kafka client).
Usage: c8run_queueproc_kafka_test.py --kafka-bootstrap localhost:9092 --kafka-lib <folder with the jars> [--c8run-dir <c8run 8.9>] [--api http://localhost:8080]
(without --c8run-dir c8run must already be running)    Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import c8run_runtime_test as rt  # noqa: E402
from c8run_queueproc_test import qp  # noqa: E402

CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = QUEUE_DIR
sys.path.insert(0, TOOLS)
import queueproc_c8_9_kafka_producer as kp  # noqa: E402
import queueproc_c8_9_map as qm  # noqa: E402
import queueproc_c8_9_worker as qw  # noqa: E402

TAB = "\t"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run-dir")
    ap.add_argument("--api", default="http://localhost:8080")
    ap.add_argument("--kafka-bootstrap", default="localhost:9092")
    ap.add_argument("--kafka-lib", required=True)
    a = ap.parse_args(argv)
    suffix = uuid.uuid4().hex[:6]  # fresh topics and consumer groups for every run
    java = ["java", "-cp", os.path.join(a.kafka_lib, "*")]
    cmd = " ".join(["java", "-cp", '"%s"' % os.path.join(a.kafka_lib, "*"), "org.apache.kafka.tools.ConsoleProducer", "--bootstrap-server",
                    a.kafka_bootstrap, "--topic", "{topic}", "--property", "parse.key=true", "--property", "'key.separator=%s'" % TAB])
    os.environ["PEGA_KAFKA_PRODUCE_CMD"] = cmd

    def topic_create(t):
        r = subprocess.run(java + ["org.apache.kafka.tools.TopicCommand", "--bootstrap-server", a.kafka_bootstrap, "--create", "--topic", t,
                                   "--partitions", "3", "--if-not-exists"], capture_output=True, text=True)
        return r.returncode == 0

    def raw(topic, key, text):
        """Produce one record byte for byte (a malformed record, or the same record twice)."""
        r = subprocess.run(["java", "-cp", os.path.join(a.kafka_lib, "*"), "org.apache.kafka.tools.ConsoleProducer", "--bootstrap-server",
                            a.kafka_bootstrap, "--topic", topic, "--property", "parse.key=true", "--property", "key.separator=" + TAB],
                           input=("%s%s%s\n" % (key, TAB, text)).encode("utf-8"), capture_output=True, timeout=60)
        assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-300:]

    if a.c8run_dir:
        print("restarting c8run ...", file=sys.stderr)
        rt.c8run(a.c8run_dir, "stop")
        rt.c8run(a.c8run_dir, "start", env=dict(os.environ))
    if not rt.wait_ready(a.api, timeout=600 if a.c8run_dir else 10):
        print("error: Camunda not ready at %s" % a.api, file=sys.stderr)
        return 3
    if not topic_create("pega.probe.%s" % suffix):
        print("error: cannot reach Kafka at %s with the jars in %s" % (a.kafka_bootstrap, a.kafka_lib), file=sys.stderr)
        return 3

    queues = [qp("KPlain" + suffix, max_threads="2"), qp("KRetry" + suffix, initial_interval="0.02", max_attempts="3", interval_factor="2.0"),
              qp("KDelayed" + suffix, processing_mode="Delayed"), qp("KOff" + suffix, enabled="false")]
    work = tempfile.mkdtemp(prefix="queue-kafka-test-")
    ex = os.path.join(work, "extract.json")
    json.dump({"categories": {"queue_processors": queues, "integration_activities": []}}, open(ex, "w"))
    rc = qm.main([ex, "--out-dir", work, "--entry", "kafka", "--kafka-bootstrap", a.kafka_bootstrap, "--kafka-auth", "custom",
                  "--kafka-properties", '{"security.protocol": "PLAINTEXT"}', "--kafka-topic-prefix", "pega.%s." % suffix,
                  "--kafka-group-prefix", "pega-%s-" % suffix])
    assert rc == 0
    cfgs = {q["name"][:-len(suffix)]: q for q in json.load(open(os.path.join(work, "worker-config.json")))["queues"]}
    files = [(f, open(os.path.join(work, f), encoding="utf-8").read()) for f in sorted(os.listdir(work)) if f.endswith(".bpmn")]
    api = qw.Api(a.api)
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)

    def instances(name):
        st, r = rt.api(a.api, "POST", "/v2/process-instances/search",
                       {"filter": {"processDefinitionId": cfgs[name]["process_id"]}, "page": {"limit": 100}})
        return r.get("items", []) if st == 200 else []

    def wait(cond, timeout=60, step=0.5):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(step)
        return False

    def done(name, n):
        return lambda: sum(1 for i in instances(name) if i["state"] == "COMPLETED") >= n

    seen, state = {}, {"fixed": False}

    def log(name, item):
        seen.setdefault(name, []).append((time.time(), item))

    def ids(name):
        return [i["itemId"] for _, i in seen.get(name, [])]

    def h_plain(name):
        def f(item):
            log(name, item)
        return f

    def h_retry(item):
        log("KRetry", item)
        n = ids("KRetry").count(item["itemId"])
        if item["itemId"] == "retry" and n < 3:
            raise RuntimeError("temporary failure")
        if item["itemId"] == "broken" and not state["fixed"]:
            raise RuntimeError("always failing")
        return {}

    handlers = {"KPlain" + suffix: h_plain("KPlain"), "KRetry" + suffix: h_retry, "KDelayed" + suffix: h_plain("KDelayed"),
                "KOff" + suffix: h_plain("KOff")}
    for q in cfgs.values():
        topic_create(q["kafka"]["topic"])

    # ---------------------------------------------------------------- mapping facts
    k = cfgs["KPlain"]["kafka"]
    expect(k["topic"] == "pega.%s.KPlain%s" % (suffix, suffix) and k["group_id"] == "pega-%s-kplain%s" % (suffix, suffix), "mapping: one topic and one explicit consumer group per queue")
    expect(all(q["entry"] == "kafka" for q in cfgs.values()), "mapping: every queue uses the Kafka entry")

    # ---------------------------------------------------------------- produce BEFORE the process exists
    raw(k["topic"], "bad1", "this is not json")
    raw(k["topic"], "bad2", json.dumps({"no": "itemId"}))
    kp.send(k["topic"], "early-1", {"amount": 5})
    raw(k["topic"], "bad3", "[1, 2]")
    kp.send(k["topic"], "early-2", {"amount": 6})
    st, res = rt.deploy(a.api, files)
    if st != 200:
        print("error: deployment failed: %s" % json.dumps(res)[:2000], file=sys.stderr)
        return 1
    print("deployed %d queue processes (Kafka entry)" % len(files), file=sys.stderr)

    # a record for the disabled queue: the instance starts, its job waits (no worker serves the queue)
    t0 = time.time()
    kp.send(cfgs["KOff"]["kafka"]["topic"], "off-1")
    kp.send(cfgs["KOff"]["kafka"]["topic"], "off-2")
    expect(wait(lambda: len(instances("KOff")) >= 2, 90), "disabled: records started their instances (the connector reads the topic)")
    st, r = rt.api(a.api, "POST", "/v2/jobs/search", {"filter": {"type": cfgs["KOff"]["job_type"], "state": "CREATED"}})
    expect(st == 200 and r["page"]["totalItems"] == 2 and not seen.get("KOff"), "disabled: both items wait as ready jobs, nothing processes them")

    enabled = [q for q in cfgs.values() if q["enabled"]]
    w = qw.QueueWorker(api, enabled, handlers, qw.Alerts(), node_type="BackgroundProcessing", monitor_interval=1.0, poll_ms=800)
    w.start()

    expect(wait(lambda: sorted(ids("KPlain")) == ["early-1", "early-2"], 90),
           "durable queue: records produced before the deployment are processed (earliest offset), %s" % ids("KPlain"))
    expect(wait(done("KPlain", 2), 20), "durable queue: their process instances completed")
    amounts = {i["itemId"]: i.get("amount") for _, i in seen["KPlain"]}
    expect(amounts == {"early-1": 5, "early-2": 6}, "item data: the queued fields reached the handler (%s)" % amounts)
    expect(len(instances("KPlain")) == 2, "malformed records: not JSON, no itemId and a JSON array started nothing (instances: %d)" % len(instances("KPlain")))
    raw(k["topic"], "bad4", '"just a string"')
    raw(k["topic"], "bad5", json.dumps({"itemId": {"nested": 1}}))
    raw(k["topic"], "bad6", "null")
    for i in range(6):  # six keys: every partition of the topic is read past the malformed records
        kp.send(k["topic"], "after-bad-%d" % i, {"amount": 7})
    expect(wait(lambda: all("after-bad-%d" % i in ids("KPlain") for i in range(6)), 90),
           "malformed records: none blocks a partition (a string, a null, an object as itemId too): 6 valid records on different keys are processed")

    # ---------------------------------------------------------------- retry delays, broken queue, requeue
    kr = cfgs["KRetry"]
    kp.send(kr["kafka"]["topic"], "retry")
    expect(wait(lambda: ids("KRetry").count("retry") >= 3, 60), "retry: three attempts happen")
    c = [t for t, i in seen["KRetry"] if i["itemId"] == "retry"]
    if len(c) >= 3:
        g1, g2 = c[1] - c[0], c[2] - c[1]
        expect(g1 >= 1.1 and g2 >= 2.3 and g2 > g1 + 0.4,  # polling adds up to ~0.8 s to each wait
               "retry: delay before attempt 2 = %.1f s (initial 1.2), before attempt 3 = %.1f s (x factor 2 = 2.4)" % (g1, g2))
    kp.send(kr["kafka"]["topic"], "broken")
    inc = lambda: qw.broken_items(api, kr)
    expect(wait(lambda: len(inc()) == 1, 60), "broken: after the last attempt the item becomes an incident (broken queue)")
    expect(ids("KRetry").count("broken") == 3, "broken: exactly 3 attempts were made (%d)" % ids("KRetry").count("broken"))
    state["fixed"] = True
    expect(qw.requeue_broken(api, kr) == 1, "requeue-broken: 1 item re-queued")
    expect(wait(lambda: not inc() and sum(1 for i in instances("KRetry") if i["state"] == "COMPLETED") >= 2, 40),
           "requeue-broken: the item is processed and the incident is gone")

    # ---------------------------------------------------------------- delayed
    kd = cfgs["KDelayed"]
    at = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=14)
    kp.send(kd["kafka"]["topic"], "later", process_at=at.isoformat(timespec="seconds"))
    kp.send(kd["kafka"]["topic"], "now")
    expect(wait(lambda: "now" in ids("KDelayed"), 40), "delayed: a record without processAt is processed now")
    time.sleep(3)
    expect("later" not in ids("KDelayed"), "delayed: the record with processAt is not processed early")
    expect(wait(lambda: "later" in ids("KDelayed"), 60) and min(t for t, i in seen["KDelayed"] if i["itemId"] == "later") >= at.timestamp() - 1.5,
           "delayed: it is processed at processAt")

    # ---------------------------------------------------------------- duplicates
    n0 = len(instances("KPlain"))
    same = json.dumps({"itemId": "dup-redelivered", "messageId": "dup-redelivered:fixed", "amount": 1})
    raw(k["topic"], "dup-redelivered", same)
    raw(k["topic"], "dup-redelivered", same)  # the same record delivered twice (what a redelivery after a failed commit looks like)
    kp.send(k["topic"], "dup-twice", {"amount": 2})
    kp.send(k["topic"], "dup-twice", {"amount": 2})  # queued twice = two items (a fresh message id each), as in Pega
    kp.send(k["topic"], "dup-dedupe", {"amount": 3}, dedupe=True)
    kp.send(k["topic"], "dup-dedupe", {"amount": 3}, dedupe=True)
    wait(lambda: len(instances("KPlain")) >= n0 + 4, 60)
    time.sleep(6)
    got = {i: ids("KPlain").count(i) for i in ("dup-redelivered", "dup-twice", "dup-dedupe")}
    expect(got == {"dup-redelivered": 1, "dup-twice": 2, "dup-dedupe": 1},
           "duplicates: same record twice = 1 item, same id queued twice = 2 items, dedupe=True = 1 item (%s)" % got)

    # ---------------------------------------------------------------- disabled queue enabled
    on = dict(cfgs["KOff"], enabled=True)
    w2 = qw.QueueWorker(api, [on], {"KOff" + suffix: handlers["KOff" + suffix]}, qw.Alerts(), poll_ms=800)
    w2.start()
    expect(wait(lambda: sorted(ids("KOff")) == ["off-1", "off-2"], 40), "enabled later: the items queued while it was off are processed now")
    w2.stop()

    # ---------------------------------------------------------------- down time
    if a.c8run_dir:
        w.stop()
        before = list(ids("KPlain"))
        print("stopping c8run, producing 2 records while it is down ...", file=sys.stderr)
        rt.c8run(a.c8run_dir, "stop")
        kp.send(k["topic"], "down-1", {"amount": 8})
        kp.send(k["topic"], "down-2", {"amount": 9})
        rt.c8run(a.c8run_dir, "start", env=dict(os.environ))
        if not rt.wait_ready(a.api, timeout=600):
            expect(False, "down time: c8run did not come back")
        else:
            st, res = rt.deploy(a.api, files)
            w3 = qw.QueueWorker(api, enabled, handlers, qw.Alerts(), node_type="BackgroundProcessing", poll_ms=800)
            w3.start()
            expect(wait(lambda: {"down-1", "down-2"} <= set(ids("KPlain")), 120), "down time: records produced while Camunda was down are processed after the restart")
            time.sleep(8)
            again = [i for i in ids("KPlain")[len(before):] if i in before]
            expect(ids("KPlain").count("down-1") == 1 and ids("KPlain").count("down-2") == 1 and not again,
                   "down time: each processed once, and the records processed before the restart were not processed again (%s)" % again)
            w3.stop()
    else:
        w.stop()
        print("note: the down-time scenario needs --c8run-dir (it stops and starts c8run)", file=sys.stderr)

    st, r = rt.api(a.api, "POST", "/v2/incidents/search", {"filter": {"state": "ACTIVE"}})
    mine = [i for i in r.get("items", []) if i["processDefinitionId"].endswith(suffix)]
    expect(not mine, "no incident left by the test (%d)" % len(mine))
    print("finished in %d s" % (time.time() - t0))
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
