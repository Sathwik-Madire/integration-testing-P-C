#!/usr/bin/env python3
"""Acceptance test of queueproc_c7_24_map.py + queueproc_c7_24_worker.py + the generated Kafka consumer on a real Camunda 7.24 engine
(Camunda Run 7.24) and a real Kafka broker (synthetic data only).

The queue is a Kafka topic; the generated Spring Boot consumer (kafka-consumer/) starts one process instance per record through
POST /engine-rest/message; the Python worker runs the external tasks. Checked with real timing:
  durable queue         records produced BEFORE the consumer ran are processed (auto.offset.reset=earliest)
  malformed records     not JSON / no itemId / an array / a string: sent to <topic>.DLT, no partition is blocked
  item data             queued fields (numbers, text, boolean, nested object) reach the handler as the item
  retry delays          attempts fail twice: waits >= initial delay, then >= initial x factor, then succeeds
  broken queue          all attempts fail: incident failedExternalTask; requeue-broken restores and completes it
  delayed processor     an item with processAt is not processed before that time (timer + job executor)
  duplicates            the same record twice = one item; two queue calls with the same item id = two items; dedupe=True = one item
  disabled processor    records start instances whose tasks wait; processed once a worker serves the queue
  engine down           (with --restart-engine) records produced while the engine is down are processed once it is back, each once
  --entry message       the producer posts the message itself: same retry / broken / delay behaviour, no Kafka

Needs: a Kafka broker (--kafka-bootstrap), the Kafka client jars (--kafka-lib: folder with kafka-clients and kafka-tools, used to create
topics and produce through ConsoleProducer), Maven (builds the consumer; its tests run) and a Camunda Run 7.24 REST API
(--api; with --c7run-dir, the Camunda Run 7.24 folder, the test starts and restarts it itself).
Usage: c7_24_queueproc_test.py --kafka-lib <folder> [--kafka-bootstrap localhost:9092] [--api URL] [--c7run-dir DIR]
Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-queue-processor-to-camunda-c7-24", "scripts"))
sys.path.insert(0, TOOLS)
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts")))
import activity_steps  # noqa: E402
import queueproc_c7_24_kafka_producer as kp  # noqa: E402
import queueproc_c7_24_map as qm  # noqa: E402
import queueproc_c7_24_worker as qw  # noqa: E402

TAB = "\t"


def qp(name, **kw):
    s = {"activity": "Act" + name, "class": "App-Work", "processing_mode": "Immediate", "max_attempts": "3",
         "initial_interval": "1", "interval_factor": "2.0", "max_threads": "1", "node_types": "BackgroundProcessing",
         "node_type_list": ["BackgroundProcessing"], "enabled": "true"}
    s.update(kw)
    return {"key": "RULE-ASYNC-QUEUEPROCESSOR %s #20261201T000000.000 GMT" % name.upper(), "class": "RULE-ASYNC-QUEUEPROCESSOR",
            "name": "%s #20261201T000000.000 GMT" % name.upper(), "ruleset": "App", "summary": s, "properties": {"pyRuleName": name}}


def deploy(base, name, xml):
    """POST /deployment/create (multipart) -> (status, json)."""
    b = "----pega" + uuid.uuid4().hex
    body = ("--%s\r\nContent-Disposition: form-data; name=\"deployment-name\"\r\n\r\n%s\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"enable-duplicate-filtering\"\r\n\r\nfalse\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"data\"; filename=\"%s\"\r\nContent-Type: text/xml\r\n\r\n%s\r\n--%s--\r\n"
            % (b, name, b, b, name, xml, b)).encode("utf-8")
    req = urllib.request.Request(base + "/deployment/create", data=body, method="POST",
                                 headers={"Content-Type": "multipart/form-data; boundary=" + b})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:1500]}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--api", default="http://localhost:8091/engine-rest")
    ap.add_argument("--kafka-bootstrap", default="localhost:9092")
    ap.add_argument("--kafka-lib", required=True)
    ap.add_argument("--c7run-dir", help="Camunda Run 7.24 folder (start.bat): the test starts it on the port of --api and restarts it for the "
                                        "engine-down scenario; without it an engine already running at --api is used")
    ap.add_argument("--keep", action="store_true", help="keep the generated files")
    a = ap.parse_args(argv)
    suffix = uuid.uuid4().hex[:6]
    base = a.api.rstrip("/")
    api = qw.Api(base)
    java = ["java", "-cp", os.path.join(a.kafka_lib, "*")]
    os.environ["PEGA_KAFKA_PRODUCE_CMD"] = " ".join(
        ["java", "-cp", '"%s"' % os.path.join(a.kafka_lib, "*"), "org.apache.kafka.tools.ConsoleProducer", "--bootstrap-server",
         a.kafka_bootstrap, "--topic", "{topic}", "--property", "parse.key=true", "--property", "'key.separator=%s'" % TAB])
    procs = []

    def topic_create(t):
        r = subprocess.run(java + ["org.apache.kafka.tools.TopicCommand", "--bootstrap-server", a.kafka_bootstrap, "--create", "--topic", t,
                                   "--partitions", "3", "--if-not-exists"], capture_output=True, text=True)
        return r.returncode == 0

    def raw(topic, key, text):
        r = subprocess.run(java + ["org.apache.kafka.tools.ConsoleProducer", "--bootstrap-server", a.kafka_bootstrap, "--topic", topic,
                                   "--property", "parse.key=true", "--property", "key.separator=" + TAB],
                           input=("%s%s%s\n" % (key, TAB, text)).encode("utf-8"), capture_output=True, timeout=60)
        assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-300:]

    def engine_up(timeout=120):
        end = time.time() + timeout
        while time.time() < end:
            st, _ = api("GET", "/version")
            if st == 200:
                return True
            time.sleep(1)
        return False

    engine = {"p": None}

    def start_engine():
        port = urllib.parse.urlparse(base).port or 8080
        env = dict(os.environ, SERVER_PORT=str(port))
        engine["p"] = subprocess.Popen(["cmd", "/c", os.path.join(a.c7run_dir, "start.bat"), "--rest"], cwd=a.c7run_dir, env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop_engine():
        if engine["p"]:
            subprocess.run(["taskkill", "/PID", str(engine["p"].pid), "/T", "/F"], capture_output=True)
            engine["p"].wait(60)
            engine["p"] = None
            time.sleep(3)

    if a.c7run_dir:
        start_engine()
    if not engine_up(180):
        print("error: no Camunda 7 engine REST API at %s" % a.api, file=sys.stderr)
        return 3
    if not topic_create("pega.probe.%s" % suffix):
        print("error: cannot reach Kafka at %s with the jars in %s" % (a.kafka_bootstrap, a.kafka_lib), file=sys.stderr)
        return 3

    queues = [qp("CPlain" + suffix, max_threads="2"), qp("CRetry" + suffix, initial_interval="0.02", max_attempts="3", interval_factor="2.0"),
              qp("CDelayed" + suffix, processing_mode="Delayed"), qp("COff" + suffix, enabled="false"),
              qp("CJava" + suffix, activity="SetStatus")]
    work = tempfile.mkdtemp(prefix="c7-queue-test-")
    ex = os.path.join(work, "extract.json")
    set_status = activity_steps.normalize({"pyClassName": "App-Work", "pyActivityName": "SetStatus", "pySteps": [{
        "pyStepsActivityName": "Property-Set", "pyPassCurrentParameterPage": "false",
        "pyStepsPreCondParams": [{"pyStepsPreCondParamsWhenTrue": "2", "pyStepsPreCondParamsWhenFalse": "2"}], "pyStepsCallParams": {},
        "pyParamArray": [{"PropertiesName": ".status", "PropertiesValue": '"done"'}, {"PropertiesName": ".label", "PropertiesValue": '"item " + .itemId'}]}]},
        "SetStatus")
    json.dump({"categories": {"queue_processors": queues, "integration_activities": [],
                              "activity_logic": [{"name": "APP-WORK SETSTATUS", "summary": set_status}]}}, open(ex, "w"))
    out = os.path.join(work, "out")
    rc = qm.main([ex, "--out-dir", out, "--entry", "kafka", "--kafka-bootstrap", a.kafka_bootstrap, "--engine-rest", a.api,
                  "--kafka-topic-prefix", "pega.%s." % suffix, "--kafka-group-prefix", "pega-%s-" % suffix])
    assert rc == 0
    cfgs = {q["name"][:-len(suffix)]: q for q in json.load(open(os.path.join(out, "worker-config.json")))["queues"]}
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg, flush=True)
        if not cond:
            fails.append(msg)

    def instances(name, state=None):
        qs = "processDefinitionKey=%s" % cfgs[name]["process_id"]
        st, r = api("GET", "/history/process-instance?" + qs + ("&" + state if state else "") + "&maxResults=200")
        return r if st == 200 else []

    def wait(cond, timeout=60, step=0.5):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(step)
        return False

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
        log("CRetry", item)
        n = ids("CRetry").count(item["itemId"])
        if item["itemId"] == "retry" and n < 3:
            raise RuntimeError("temporary failure")
        if item["itemId"] == "broken" and not state["fixed"]:
            raise RuntimeError("always failing")
        return {}

    handlers = {"CPlain" + suffix: h_plain("CPlain"), "CRetry" + suffix: h_retry, "CDelayed" + suffix: h_plain("CDelayed"),
                "COff" + suffix: h_plain("COff")}
    for q in cfgs.values():
        topic_create(q["kafka"]["topic"])

    # ------------------------------------------------------------------ mapping facts and generated artifacts
    k = cfgs["CPlain"]["kafka"]
    expect(k["topic"] == "pega.%s.CPlain%s" % (suffix, suffix) and k["group_id"] == "pega-%s-cplain%s" % (suffix, suffix),
           "mapping: one topic and one explicit consumer group per queue")
    expect(os.path.isfile(os.path.join(out, "kafka-consumer", "pom.xml")) and os.path.isfile(os.path.join(out, "kafka_producer.py")),
           "generated: kafka-consumer/ and kafka_producer.py")

    # ------------------------------------------------------------------ deploy, build the consumer (its unit tests run)
    for f in sorted(os.listdir(out)):
        if f.endswith(".bpmn"):
            st, res = deploy(base, f, open(os.path.join(out, f), encoding="utf-8").read())
            if st != 200:
                print("error: deployment of %s failed: %s" % (f, json.dumps(res)[:1500]), file=sys.stderr)
                return 1
    print("deployed 4 queue processes", file=sys.stderr)
    cons = os.path.join(out, "kafka-consumer")
    b = subprocess.run(["mvn", "-q", "-B", "package"], cwd=cons, capture_output=True, text=True, shell=os.name == "nt")
    expect(b.returncode == 0, "consumer: mvn package (compiles, 5 unit tests pass)" + ("" if b.returncode == 0 else "\n" + b.stdout[-1500:]))
    if b.returncode != 0:
        return 1
    jar = [os.path.join(cons, "target", f) for f in os.listdir(os.path.join(cons, "target")) if f.endswith(".jar") and "original" not in f][0]

    # ------------------------------------------------------------------ produce BEFORE the consumer runs
    raw(k["topic"], "bad1", "this is not json")
    raw(k["topic"], "bad2", json.dumps({"no": "itemId"}))
    kp.send(k["topic"], "early-1", {"amount": 5, "label": "x", "flag": True, "nested": {"a": 1}})
    raw(k["topic"], "bad3", "[1, 2]")
    kp.send(k["topic"], "early-2", {"amount": 6})
    raw(k["topic"], "bad4", '"just a string"')
    raw(k["topic"], "bad5", "null")
    kp.send(cfgs["COff"]["kafka"]["topic"], "off-1")
    kp.send(cfgs["COff"]["kafka"]["topic"], "off-2")

    env = dict(os.environ, KAFKA_BOOTSTRAP_SERVERS=a.kafka_bootstrap, ENGINE_REST_URL=a.api)
    consumer = {"p": None}

    def start_consumer():
        consumer["p"] = subprocess.Popen(["java", "-jar", jar], env=env, stdout=open(os.path.join(work, "consumer.log"), "a"),
                                         stderr=subprocess.STDOUT)

    start_consumer()
    t0 = time.time()
    expect(wait(lambda: len(instances("COff")) >= 2, 120), "disabled: records started their instances (the consumer reads the topic)")
    st, r = api("GET", "/external-task/count?topicName=%s&notLocked=true" % cfgs["COff"]["topic"])
    expect(st == 200 and r.get("count") == 2 and not seen.get("COff"), "disabled: both items wait as external tasks, nothing processes them")

    enabled = [q for q in cfgs.values() if q["enabled"] and q["name"] != "CJava" + suffix]  # CJava is served by the Java worker in the consumer
    w = qw.QueueWorker(api, enabled, handlers, qw.Alerts(), node_type="BackgroundProcessing", monitor_interval=1.0, poll_ms=800)
    w.start()
    expect(wait(lambda: sorted(ids("CPlain")) == ["early-1", "early-2"], 60),
           "durable queue: records produced before the consumer ran are processed, %s" % ids("CPlain"))
    expect(wait(lambda: len(instances("CPlain", "finished=true")) >= 2, 20), "durable queue: their process instances completed")
    first = {i["itemId"]: i for _, i in seen["CPlain"]}.get("early-1", {})
    expect(first.get("amount") == 5 and first.get("label") == "x" and first.get("flag") is True and first.get("nested") == {"a": 1},
           "item data: number, text, boolean and nested object reached the handler (%s)" % {x: first.get(x) for x in ("amount", "label", "flag", "nested")})
    expect(len(instances("CPlain")) == 2, "malformed records: nothing started for not JSON, no itemId, an array, a string, null (instances: %d)" % len(instances("CPlain")))
    for i in range(6):
        kp.send(k["topic"], "after-bad-%d" % i, {"amount": 7})
    expect(wait(lambda: all("after-bad-%d" % i in ids("CPlain") for i in range(6)), 60),
           "malformed records: none blocks a partition, 6 valid records on different keys are processed")
    dlt = subprocess.run(java + ["org.apache.kafka.tools.consumer.ConsoleConsumer", "--bootstrap-server", a.kafka_bootstrap, "--topic", k["topic"] + ".DLT",
                                 "--from-beginning", "--timeout-ms", "8000"], capture_output=True, text=True)
    n_dlt = len([x for x in dlt.stdout.splitlines() if x.strip()])
    expect(n_dlt == 5, "malformed records: all 5 are on %s.DLT, none is lost (%d)" % (k["topic"], n_dlt))

    # ------------------------------------------------------------------ the converted activity runs in the consumer's Java worker
    kj = cfgs["CJava"]
    expect(os.path.isfile(os.path.join(cons, "src", "main", "java", "com", "example", "pega", "queue", "ActivityHandlers.java")),
           "external task handler (worker): ActivityHandlers generated in the consumer next to the converted activities")
    kp.send(kj["kafka"]["topic"], "j-1", {"amount": 4})
    expect(wait(lambda: len(instances("CJava", "finished=true")) >= 1, 60), "external task handler (Java): the item is processed by the Java external task worker")
    st, r = api("GET", "/history/variable-instance?processDefinitionKey=%s" % kj["process_id"])
    got = {v["name"]: v["value"] for v in (r if st == 200 else [])}
    expect(got.get("status") == "done" and got.get("label") == "item j-1" and got.get("amount") == 4,
           "external task handler (Java): the converted activity's output reached the process (%s)" % {k: got.get(k) for k in ("status", "label", "amount")})

    # ------------------------------------------------------------------ retry delays, broken queue, requeue
    kr = cfgs["CRetry"]
    kp.send(kr["kafka"]["topic"], "retry")
    expect(wait(lambda: ids("CRetry").count("retry") >= 3, 60), "retry: three attempts happen")
    c = [t for t, i in seen["CRetry"] if i["itemId"] == "retry"]
    if len(c) >= 3:
        g1, g2 = c[1] - c[0], c[2] - c[1]
        expect(g1 >= 1.1 and g2 >= 2.3 and g2 > g1 + 0.4,
               "retry: delay before attempt 2 = %.1f s (initial 1.2), before attempt 3 = %.1f s (x factor 2 = 2.4)" % (g1, g2))
    kp.send(kr["kafka"]["topic"], "broken")
    inc = lambda: qw.broken_items(api, kr)
    expect(wait(lambda: len(inc()) == 1, 60), "broken: after the last attempt the item becomes an incident (failedExternalTask)")
    expect(ids("CRetry").count("broken") == 3, "broken: exactly 3 attempts were made (%d)" % ids("CRetry").count("broken"))
    state["fixed"] = True
    expect(qw.requeue_broken(api, kr) == 1, "requeue-broken: 1 item re-queued")
    expect(wait(lambda: not inc() and len(instances("CRetry", "finished=true")) >= 2, 40), "requeue-broken: the item is processed and the incident is gone")

    # ------------------------------------------------------------------ delayed
    kd = cfgs["CDelayed"]
    at = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=16)
    kp.send(kd["kafka"]["topic"], "later", process_at=at.isoformat(timespec="seconds"))
    kp.send(kd["kafka"]["topic"], "now")
    expect(wait(lambda: "now" in ids("CDelayed"), 40), "delayed: a record without processAt is processed now")
    time.sleep(3)
    expect("later" not in ids("CDelayed"), "delayed: the record with processAt is not processed early")
    expect(wait(lambda: "later" in ids("CDelayed"), 90) and min(t for t, i in seen["CDelayed"] if i["itemId"] == "later") >= at.timestamp() - 1.5,
           "delayed: it is processed at processAt")

    # ------------------------------------------------------------------ duplicates
    same = json.dumps({"itemId": "dup-redelivered", "messageId": "dup-redelivered:fixed", "amount": 1})
    raw(k["topic"], "dup-redelivered", same)
    raw(k["topic"], "dup-redelivered", same)
    kp.send(k["topic"], "dup-twice", {"amount": 2})
    kp.send(k["topic"], "dup-twice", {"amount": 2})
    kp.send(k["topic"], "dup-dedupe", {"amount": 3}, dedupe=True)
    kp.send(k["topic"], "dup-dedupe", {"amount": 3}, dedupe=True)
    wait(lambda: ids("CPlain").count("dup-twice") >= 2 and "dup-redelivered" in ids("CPlain") and "dup-dedupe" in ids("CPlain"), 60)
    time.sleep(6)
    got = {i: ids("CPlain").count(i) for i in ("dup-redelivered", "dup-twice", "dup-dedupe")}
    expect(got == {"dup-redelivered": 1, "dup-twice": 2, "dup-dedupe": 1},
           "duplicates: same record twice = 1 item, same id queued twice = 2 items, dedupe=True = 1 item (%s)" % got)

    # ------------------------------------------------------------------ disabled queue enabled
    on = dict(cfgs["COff"], enabled=True)
    w2 = qw.QueueWorker(api, [on], {"COff" + suffix: handlers["COff" + suffix]}, qw.Alerts(), poll_ms=800)
    w2.start()
    expect(wait(lambda: sorted(ids("COff")) == ["off-1", "off-2"], 40), "enabled later: the items queued while it was off are processed now")
    w2.stop()

    # ------------------------------------------------------------------ engine down
    if a.c7run_dir:
        before = list(ids("CPlain"))
        print("stopping the engine, producing 2 records while it is down ...", file=sys.stderr)
        stop_engine()
        kp.send(k["topic"], "down-1", {"amount": 8})
        kp.send(k["topic"], "down-2", {"amount": 9})
        time.sleep(8)  # the consumer keeps retrying: the offset is not committed while the engine cannot take the item
        start_engine()
        if not engine_up(180):
            expect(False, "engine down: the engine did not come back")
        else:
            # the in-memory engine lost its deployments with its database: deploy again, then the consumer's retry succeeds
            for f in sorted(os.listdir(out)):
                if f.endswith(".bpmn"):
                    deploy(base, f, open(os.path.join(out, f), encoding="utf-8").read())
            expect(wait(lambda: {"down-1", "down-2"} <= set(ids("CPlain")), 120),
                   "engine down: records produced while the engine was down are processed once it is back")
            time.sleep(8)
            expect(ids("CPlain").count("down-1") == 1 and ids("CPlain").count("down-2") == 1 and
                   not [i for i in ids("CPlain")[len(before):] if i in before],
                   "engine down: each processed once, earlier records were not processed again")
    w.stop()
    if consumer["p"]:
        consumer["p"].terminate()
        consumer["p"].wait(30)

    # ------------------------------------------------------------------ --entry message (no Kafka)
    mq = [qp("MPlain" + suffix, initial_interval="0.02", max_attempts="2"), qp("MDelayed" + suffix, processing_mode="Delayed")]
    ex2 = os.path.join(work, "extract2.json")
    json.dump({"categories": {"queue_processors": mq, "integration_activities": []}}, open(ex2, "w"))
    out2 = os.path.join(work, "out-message")
    rc = qm.main([ex2, "--out-dir", out2, "--entry", "message"])
    expect(rc == 0 and not os.path.exists(os.path.join(out2, "kafka-consumer")) and not os.path.exists(os.path.join(out2, "producers")),
           "message entry: no consumer and no producers are generated")
    cfg2 = {q["name"][:-len(suffix)]: q for q in json.load(open(os.path.join(out2, "worker-config.json")))["queues"]}
    for f in sorted(os.listdir(out2)):
        if f.endswith(".bpmn"):
            deploy(base, f, open(os.path.join(out2, f), encoding="utf-8").read())

    def h_m(item):
        log("MPlain", item)
        if item["itemId"] == "m-retry" and ids("MPlain").count("m-retry") < 2:
            raise RuntimeError("once")
        return {"seen": True}

    w3 = qw.QueueWorker(api, list(cfg2.values()), {"MPlain" + suffix: h_m, "MDelayed" + suffix: h_plain("MDelayed")}, qw.Alerts(), poll_ms=800)
    w3.start()
    qw.enqueue(api, cfg2["MPlain"], "m-1", {"amount": 1})
    expect(wait(lambda: "m-1" in ids("MPlain"), 30), "message entry: an item posted through /message is processed")
    qw.enqueue(api, cfg2["MPlain"], "m-retry")
    expect(wait(lambda: ids("MPlain").count("m-retry") >= 2, 30), "message entry: a failed attempt is retried")
    qw.enqueue(api, cfg2["MPlain"], "m-dedupe", dedupe=True)
    qw.enqueue(api, cfg2["MPlain"], "m-dedupe", dedupe=True)
    time.sleep(4)
    expect(ids("MPlain").count("m-dedupe") == 1, "message entry: dedupe=True ignores the same id while an instance with it exists")
    at2 = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=10)
    qw.enqueue(api, cfg2["MDelayed"], "m-later", process_at=at2.isoformat(timespec="seconds"))
    time.sleep(3)
    expect("m-later" not in ids("MDelayed"), "message entry: not processed before processAt")
    expect(wait(lambda: "m-later" in ids("MDelayed"), 90), "message entry: processed at processAt")
    w3.stop()

    st, r = api("GET", "/incident?incidentType=failedExternalTask")
    mine = [i for i in (r if st == 200 else []) if i.get("processDefinitionId", "").count("PegaQueue_") and suffix in i["processDefinitionId"]]
    expect(not mine, "no incident left by the test (%d)" % len(mine))
    print("finished in %d s" % (time.time() - t0))
    stop_engine()
    if not a.keep:
        shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
