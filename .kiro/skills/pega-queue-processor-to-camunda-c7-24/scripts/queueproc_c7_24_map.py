#!/usr/bin/env python3
"""queueproc_c7_24_map.py - Pega Queue Processor rules -> Camunda 7.24 (Kafka topic as the queue + external task worker), deterministic.

Reads integration-extract.json (parser_integration.py, category queue_processors) and writes, per Rule-Async-QueueProcessor, a process,
the worker settings and a field-by-field mapping. Every field of the rule form is mapped:

  Pega form field (stored property)                 Camunda 7.24
  Enable Queue Processor (pyIsEnabled)              the worker fetches the topic only when enabled; items queued while it is off wait
                                                    as external tasks (exactly Pega: they stay queued until it is enabled)
  Associated with node type (pyNodeTypes)           worker pool: queueproc_c7_24_worker.py --node-type serves only the queues listed
                                                    for that node type; property pegaNodeTypes
  When to process Immediate / Delayed               Immediate: no wait. Delayed: timer catch event until variable processAt (the date
   (pyProcessingMode)                               and time the producer gives, as in Queue-For-Processing); needs the job executor
  Auto optimize for concurrency                     worker --autoscale-max: threads grow with the backlog, never above the cap
  Number of threads per node (pyMaxThreads)         worker threads for this queue (one worker per node = Pega threads per node)
  Class + Activity (pyBaseClass, pyActivityName)    external service task, topic pega.queue.<Name>, properties pegaActivity /
                                                    pegaClass; handlers_stub.py has one function to implement per activity
  Max attempts (pyMaxAttempts)                      external task retries, kept by the worker (the engine never decrements them):
                                                    the first failure reports N-1 retries; no retries left = incident
                                                    failedExternalTask = Pega broken queue
  Initial delay (minutes) (pyInitialInterval)       retryTimeout of the first retry
  Delay factor (pyIntervalFactor)                   each next retry waits factor times longer (worker computes retryTimeout)
  Long running threshold (ms) (pyLongRunning-       worker alert  PEGA0117-equivalent  when one item runs longer, or when a ready
   Threshold)                                       item has waited longer than that without being picked up
  Max time before interrupted (pyLongRunning-       lock duration (+5 s); the worker stops waiting, fails the attempt and raises an
   InterruptThreshold, ms)                          alert  PEGA0168-equivalent
  Max messages in ready-to-process (pyMaxReady-     worker backlog alert when more ready items wait
   ToProcessStateMessages)
  The Kafka stream of the queue                     one topic per queue processor + the Spring Boot consumer (kafka-consumer/) that
                                                    starts the process by message (queueproc_c7_24_kafka.py)
Producers: every Queue-For-Processing step of an activity in the archive is wired to its queue (the parameter that names the queue
processor is found by value); the output says how to queue (Kafka record, or the message through the engine REST API).
What no converter can do: the activity's own steps are application logic; the converted steps are in activities.py (handlers.py).

Defaults when a rule stores no value are the ones the Pega form states ("Default value is 3 / 1 minute / 2 / 1").
Usage: queueproc_c7_24_map.py EXTRACT.json --out-dir DIR [--entry kafka|message] [--kafka-* ...] [--strict]
Outputs: PegaQueue_<Name>.bpmn, queueprocessor-mapping.json, worker-config.json, handlers_stub.py (+ handlers.py, activities.py,
         pega_runtime.py, activity-conversion.json when the extract holds the activities); with --entry kafka (the default)
         also kafka-consumer/ (Spring Boot), producers/<Name>.json and kafka_producer.py
Entry:   --entry kafka    one Kafka topic per queue processor + the generated consumer (--kafka-bootstrap, --kafka-properties,
                          --kafka-topic-prefix, --kafka-group-prefix, --kafka-dedupe-ttl, --engine-rest, --java-package)
         --entry message  the producer starts the item itself: POST /engine-rest/message (no Kafka)
Other:   --history-ttl P30D|none   camunda:historyTimeToLive of the processes (required by the engine since 7.20 unless it allows none)
Exit codes: 0 ok | 2 bad input | 4 --strict and an item is incomplete
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))  # tools/: activity_py, pega_runtime

from queueproc_c7_24_bpmn import build_process  # noqa: E402
import queueproc_c7_24_app as app  # noqa: E402
import queueproc_c7_24_kafka as kf  # noqa: E402
import activity_py  # noqa: E402
import activity_java  # noqa: E402

SUPPORTED = ("7.24",)
PEGA_DEFAULTS = {"max_attempts": 3, "initial_interval": 1.0, "interval_factor": 2.0, "max_threads": 1}  # shown on the rule form


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def rule_name(item):
    """The rule's name with its real case (the key is upper-case): pyRuleName, else the last part of the key."""
    p = item.get("properties") or {}
    return p.get("pyRuleName") or re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", item["name"]).split(" ")[-1]


def num(v, kind=float):
    try:
        x = kind(str(v).strip())
        return x if x >= 0 else None
    except (TypeError, ValueError):
        return None


def unq(v):
    s = str(v).strip()
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] == '"' else s


def producers(cats, names):
    """Queue-For-Processing steps per queue processor name (upper case) and the steps that name none."""
    found, orphan = {}, []
    for a in cats.get("integration_activities", []):
        for c in a["summary"].get("calls", []):
            if c.get("kind") != "queue":
                continue
            hit = next(((k, v) for k, v in sorted(c["params"].items()) if unq(v).upper() in names), None)
            if not hit:
                orphan.append({"activity": a["name"], "step": c["step"], "params": c["params"]})
                continue
            date_param = next((k for k in sorted(c["params"]) if re.search(r"date|time", k, re.I)), None)
            found.setdefault(unq(hit[1]).upper(), []).append(
                {"activity": a["name"], "step": c["step"], "queue_parameter": hit[0],
                 "process_at_parameter": date_param, "process_at_value": c["params"].get(date_param) if date_param else None})
    return found, orphan


def map_queue(item, prods, version, entry="message", kopts=None):
    s = item["summary"]
    name = rule_name(item)
    notes, unresolved, fields = [], [], []

    def field(pega, value, camunda, cvalue, rule, exact=True):
        fields.append({"pega": pega, "pega_value": value, "camunda": camunda, "camunda_value": cvalue, "rule": rule, "exact": exact})

    activity, klass = s.get("activity"), s.get("class")
    if not activity:
        unresolved.append("activity (pyActivityName) is not in the rule")
    enabled = str(s.get("enabled", "true")).lower() != "false"
    field("pyIsEnabled", s.get("enabled"), "worker fetches the topic", enabled,
          "the worker starts for this queue only when enabled; items queued meanwhile wait as external tasks (Pega: they stay queued)")
    node_types = list(s.get("node_type_list") or []) or ([s["node_types"]] if s.get("node_types") else [])
    field("pyNodeTypes", node_types, "worker pool (--node-type) + property pegaNodeTypes", node_types,
          "only workers started for one of these node types serve this queue (Pega runs it on those node types)")
    mode = str(s.get("processing_mode") or "Immediate")
    delayed = mode.lower() == "delayed"
    qtype = s.get("queue_type") or "dedicated"
    field("Queue type (standard / dedicated)", qtype, "one queue topic + process", qtype,
          "derived from the rule name (Pega's standard processors are pzStandardProcessor, pyProcessNotification, pyFTSIncrementalIndexer; "
          "immediate only); every other queue processor is dedicated")
    if qtype == "standard" and str(s.get("processing_mode") or "Immediate").lower() == "delayed":
        notes.append("A standard queue processor cannot be delayed in Pega: check the rule.")
    field("pyProcessingMode", mode, "timer catch event" if delayed else "no wait", "wait until processAt" if delayed else "none",
          "Delayed: the item is processed from the date and time the producer gives (variable processAt); the job executor must run")
    if delayed:
        notes.append("Delayed processor: the producer must set processAt (ISO-8601 date-time with Z or an offset: without one the "
                     "engine reads the JVM time zone) when it queues the item; a missing value means process now. Timers fire only "
                     "while the job executor is active (an embedded engine needs jobExecutorActivate=true).")
    if str(s.get("delayed_property")).lower() == "true":
        notes.append("pyIsDelayedProperty is true: the producer takes the date and time from a property; pass it as processAt.")
    threads = num(s.get("max_threads"), int) or PEGA_DEFAULTS["max_threads"]
    field("pyMaxThreads", s.get("max_threads"), "worker threads (queue)", threads,
          "threads per node = threads of one worker per node" + ("" if s.get("max_threads") else " (Pega form default 1)"))
    conc = str(s.get("optimize_concurrency")).lower() == "true"
    field(s.get("optimize_concurrency_property") or "(auto optimize for concurrency)", s.get("optimize_concurrency"),
          "worker autoscale", conc, "ticked: threads grow with the backlog up to --autoscale-max; not ticked: fixed threads")
    attempts = num(s.get("max_attempts"), int)
    if attempts is None or attempts < 1:
        attempts = PEGA_DEFAULTS["max_attempts"]
    field("pyMaxAttempts", s.get("max_attempts"), "external task retries (kept by the worker)", attempts,
          "attempts = retries: the first failure reports N-1 retries, the engine never decrements them; with none left the task becomes "
          "an incident failedExternalTask (Pega broken queue)")
    initial_min = num(s.get("initial_interval"))
    initial_min = PEGA_DEFAULTS["initial_interval"] if initial_min is None else initial_min
    field("pyInitialInterval (minutes)", s.get("initial_interval"), "retryTimeout (first retry, ms)", int(round(initial_min * 60000)),
          "minutes -> milliseconds")
    factor = num(s.get("interval_factor"))
    factor = PEGA_DEFAULTS["interval_factor"] if factor is None else factor
    field("pyIntervalFactor", s.get("interval_factor"), "retryTimeout of retry n", "initial x factor^(n-1)",
          "the worker computes it for every failed attempt (the engine has no growing backoff for external tasks)")
    lr = num(s.get("long_running_threshold_ms"), int)
    field("pyLongRunningThreshold (ms)", s.get("long_running_threshold_ms"), "worker alert long_running", lr,
          "item running longer, or ready item waiting longer, than this raises the alert" if lr else "not set: alert off")
    it = num(s.get("interrupt_threshold_ms"), int)
    field("pyLongRunningInterruptThreshold (ms)", s.get("interrupt_threshold_ms"), "lock duration + interrupt alert", it,
          "the worker gives up on the attempt after this time (the task is locked for this time plus 5 s)"
          if it else "not set: no interrupt")
    mr = num(s.get("max_ready_messages"), int)
    field("pyMaxReadyToProcessStateMessages", s.get("max_ready_messages"), "worker alert backlog", mr,
          "more ready items than this raises the alert" if mr else "not set: alert off")
    field("pyActivityName / pyBaseClass", "%s on %s" % (activity, klass), "external task topic", "pega.queue." + ident(name),
          "the call is exact; the activity's steps are application logic: see activities.py / handlers_stub.py")
    topic = "pega.queue." + ident(name)
    if entry == "kafka":
        field("Kafka stream of the queue", "queue processor " + name, "Kafka topic + Spring Boot consumer (message start event)",
              kf.topic(name, kopts),
              "Pega keeps every queue in Kafka; one topic per queue processor, consumer group %s, one record = one queued item, business "
              "key = per-item message id (a record read again finds its instance, window %s)" % (kf.group_id(name, kopts), kopts["dedupe_ttl"]))
    props = {"pegaQueueProcessor": name, "pegaActivity": activity, "pegaClass": klass, "pegaNodeTypes": ",".join(node_types),
             "pegaProcessingMode": mode, "pegaMaxAttempts": attempts, "pegaInitialDelaySeconds": "%g" % (initial_min * 60),
             "pegaDelayFactor": "%g" % factor, "pegaMaxThreads": threads, "pegaOptimizeConcurrency": str(conc).lower(),
             "pegaLongRunningThresholdMs": lr, "pegaInterruptThresholdMs": it, "pegaMaxReadyMessages": mr}
    pid = "PegaQueue_" + ident(name)
    start = ("producing a record on Kafka topic %s (key = item id, value = JSON with itemId, messageId%s and the item's data; the "
             "consumer in kafka-consumer/ starts one instance per record)" % (kf.topic(name, kopts), ", processAt" if delayed else "")
             if entry == "kafka" else "POST /engine-rest/message with messageName pega.queue.%s, a unique businessKey and the item's "
             "data as processVariables%s" % (ident(name), " (and processAt)" if delayed else ""))
    doc = ("Pega queue processor %s (%s, %s). Queue an item by %s. Failed attempts retry with a growing delay; with none left the "
           "external task is an incident (Pega broken queue)." % (name, mode, "enabled" if enabled else "disabled in Pega", start))
    history = (kopts or {}).get("history_ttl", kf.DEFAULTS["history_ttl"]) if kopts else kf.DEFAULTS["history_ttl"]
    bpmn = build_process(pid, "Pega queue processor " + name, doc, "pega.queue." + ident(name), delayed, topic, props,
                         None if history == "none" else history, version)
    cfg = {"name": name, "process_id": pid, "message_name": "pega.queue." + ident(name), "topic": topic, "enabled": enabled,
           "node_types": node_types, "delayed": delayed, "activity": activity, "class": klass, "retries": attempts,
           "initial_delay_seconds": initial_min * 60, "delay_factor": factor, "threads": threads, "autoscale": conc,
           "long_running_threshold_ms": lr, "interrupt_threshold_ms": it, "max_ready_messages": mr, "entry": entry}
    if entry == "kafka":
        cfg["kafka"] = kf.worker_entry(name, kopts)
    ps = prods.get(name.upper(), [])
    if not ps:
        notes.append("No Queue-For-Processing step for this processor is in the archive: producers outside it queue items %s." % (
            "with kafka_producer.py or any Kafka producer (see producers/%s.json)" % ident(name) if entry == "kafka" else
            "through POST /engine-rest/message ('queueproc_c7_24_worker.py enqueue' does it)"))
    for p in ps:
        if delayed and not p["process_at_parameter"]:
            notes.append("%s step %s queues to a delayed processor but names no date/time parameter: pass processAt." %
                         (p["activity"], p["step"]))
    return {"pega": {"class": item["class"], "name": item["name"], "key": item["key"], "ruleset": item.get("ruleset")},
            "queue_processor": name, "process_id": pid, "message_name": "pega.queue." + ident(name), "topic": topic,
            "enabled": enabled, "delayed": delayed, "fields": fields, "properties": {k: v for k, v in props.items() if v not in (None, "")},
            "producers": ps, "notes": notes, "unresolved": unresolved, "complete": not unresolved, "entry": entry,
            "enqueue": ({"kafka_topic": kf.topic(name, kopts), "key": "itemId", "value": ["itemId", "messageId", "<the queued data>"] +
                         (["processAt"] if delayed else [])} if entry == "kafka" else
                        {"rest": "POST /engine-rest/message", "messageName": "pega.queue." + ident(name),
                         "businessKey": "unique per queued item", "processVariables": ["itemId", "<the queued data>"] +
                         (["processAt"] if delayed else [])}),
            "worker_config": cfg}, bpmn


STUB = '''"""handlers for the migrated Pega queue processors (generated by queueproc_c7_24_map.py).

The worker calls HANDLERS[<queue processor name>](item) for every queued item. `item` is the dict of process variables
(itemId, the data the producer queued). Return a dict to add to the process variables, or None. Raise an exception to fail the
attempt: the worker retries with the Pega delays and, with no attempts left, the task becomes an incident (Pega broken queue).
"""
HANDLERS = {}


def handler(queue):
    def register(fn):
        HANDLERS[queue] = fn
        return fn
    return register
'''
STUB_FN = '''

@handler(%(name)r)
def handle_%(ident)s(item):
    """Pega activity %(activity)s on class %(klass)s: implement what its steps do."""
    raise NotImplementedError("implement the Pega activity %(activity)s")
'''

HANDLERS_PY = '''"""Generated by queueproc_c7_24_map.py: runs the converted Pega activity of every queue processor.
Use:  python queueproc_c7_24_worker.py run --config worker-config.json --handlers handlers.py
Bind what the converter cannot know in user_hooks.py (optional):  def register(hooks): hooks.whens["Valid"] = lambda clip: ...
Environment: PEGA_STORE_DB (SQLite file standing in for the Pega database, default in memory), ENGINE_REST_URL
(default http://localhost:8080/engine-rest), PEGA_KAFKA_PRODUCE_CMD / PEGA_KAFKA_BOOTSTRAP (see kafka_producer.py).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import activities  # noqa: E402
from pega_runtime import Clipboard, Hooks, Store, run  # noqa: E402

CONFIG = json.load(open(os.path.join(HERE, "worker-config.json"), encoding="utf-8"))["queues"]
STORE = Store(os.environ.get("PEGA_STORE_DB", ":memory:"))
HOOKS = Hooks()


def _enqueue(params, clip):
    """Queue-For-Processing: the parameter that names a queue processor of this archive picks the queue; the queued item is the
    primary page (item id = its pzInsKey, else pyID). A delayed queue takes its date and time from the page's processAt (the
    variable the generated BPMN timer reads); Pega names that property in the rule, which no archive exposes, so this is a choice."""
    import queueproc_c7_24_worker as w
    names = {q["name"].lower(): q for q in CONFIG}
    hit = next((v for v in params.values() if isinstance(v, str) and v.lower() in names), None)
    if hit is None:
        raise RuntimeError("Queue-For-Processing names none of the queue processors %s" % sorted(names))
    q = names[hit.lower()]
    page = clip.pages["Primary"]
    item_id = page.get("pzInsKey") or page.get("pyID") or page.get("itemId")
    w.enqueue(w.Api(os.environ.get("ENGINE_REST_URL", "http://localhost:8080/engine-rest"), None), q, item_id, page,
              page.get("processAt") if q["delayed"] else None)


HOOKS.queue = _enqueue
try:
    import user_hooks
    user_hooks.register(HOOKS)
except ImportError:
    pass

HANDLERS = {}


def _make(fn, klass):
    def handle(item):
        clip = Clipboard(primary=dict(item), primary_class=klass, store=STORE, hooks=HOOKS)
        run(fn, clip)
        return clip.pages["Primary"]
    return handle
'''
HANDLER_FN = "HANDLERS[%(name)r] = _make(activities.%(fn)s, %(klass)r)\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--camunda", default="7.24")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--entry", choices=("kafka", "message"), default="kafka")
    ap.add_argument("--kafka-bootstrap", help="bootstrap servers (default ${KAFKA_BOOTSTRAP_SERVERS:localhost:9092})")
    ap.add_argument("--kafka-properties", help="consumer properties as a JSON object (security.protocol, sasl.*, ...)")
    ap.add_argument("--kafka-topic-prefix", help="default pega.queue.")
    ap.add_argument("--kafka-group-prefix", help="consumer group id prefix, default pega-qp-")
    ap.add_argument("--kafka-dedupe-ttl", help="ISO-8601 window of the consumer's own duplicate memory, default PT1H")
    ap.add_argument("--engine-rest", help="engine REST URL (default ${ENGINE_REST_URL:http://localhost:8080/engine-rest})")
    ap.add_argument("--java-package", help="package of the generated consumer, default com.example.pega.queue")
    ap.add_argument("--history-ttl", help="camunda:historyTimeToLive of the processes: P<days>D or none (default P30D)")
    a = ap.parse_args(argv)
    if a.camunda not in SUPPORTED:
        print("error: Camunda %s is not supported (only %s)" % (a.camunda, ", ".join(SUPPORTED)), file=sys.stderr)
        return 2
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    try:
        kopts = kf.options(bootstrap=a.kafka_bootstrap, properties=a.kafka_properties, topic_prefix=a.kafka_topic_prefix,
                           group_prefix=a.kafka_group_prefix, dedupe_ttl=a.kafka_dedupe_ttl, engine_rest=a.engine_rest,
                           java_package=a.java_package, history_ttl=a.history_ttl)
    except ValueError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    queues = sorted(cats.get("queue_processors", []), key=lambda x: x["key"])
    names = {rule_name(q).upper() for q in queues}
    prods, orphan = producers(cats, names)
    os.makedirs(a.out_dir, exist_ok=True)
    items, stub, cfgs = [], STUB, []
    for q in queues:
        it, bpmn = map_queue(q, prods, a.camunda, a.entry, kopts)
        items.append(it)
        cfgs.append(it["worker_config"])
        with open(os.path.join(a.out_dir, it["process_id"] + ".bpmn"), "w", encoding="utf-8") as f:
            f.write(bpmn)
        c = it["worker_config"]
        stub += STUB_FN % {"name": c["name"], "ident": ident(c["name"]), "activity": c["activity"], "klass": c["class"]}
    if a.entry == "kafka":
        os.makedirs(os.path.join(a.out_dir, "producers"), exist_ok=True)
        for it in items:
            with open(os.path.join(a.out_dir, "producers", ident(it["queue_processor"]) + ".json"), "w", encoding="utf-8") as f:
                json.dump(kf.producer_doc(it["queue_processor"], it["delayed"], kopts), f, indent=2, ensure_ascii=False)
        shutil.copy(os.path.join(HERE, "queueproc_c7_24_kafka_producer.py"), os.path.join(a.out_dir, "kafka_producer.py"))
    out = {"schema": "pega-c7-queueprocessor-mapping/1", "camunda_version": a.camunda, "entry": a.entry,
           "summary": {"queue_processors": len(items), "complete": sum(1 for i in items if i["complete"]),
                       "enabled": sum(1 for i in items if i["enabled"]), "delayed": sum(1 for i in items if i["delayed"]),
                       "producer_steps": sum(len(i["producers"]) for i in items)},
           "queue_calls_without_a_queue_processor_in_the_archive": orphan, "items": items}
    with open(os.path.join(a.out_dir, "queueprocessor-mapping.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    with open(os.path.join(a.out_dir, "worker-config.json"), "w", encoding="utf-8") as f:
        json.dump({"camunda": a.camunda, "queues": cfgs}, f, indent=2)
    with open(os.path.join(a.out_dir, "handlers_stub.py"), "w", encoding="utf-8") as f:
        f.write(stub)
    logic = activity_py.load({"categories": cats})
    java = None
    if logic:
        jroots = sorted({c["activity"] for c in cfgs if c.get("activity")})
        jacts = activity_java.closure(logic, jroots)
        if jacts:
            jfiles, jreport, jg = activity_java.generate(jacts, kopts["java_package"])
            fns = {}
            for c in cfgs:
                root = jg.resolve(c["activity"] or "", c["class"])
                if root:
                    fns[c["name"]] = jg.fn[id(root)]
            java = {"files": jfiles, "functions": fns}
    if a.entry == "kafka":
        for rel, text in app.generate(cfgs, kopts, java).items():
            path = os.path.join(a.out_dir, "kafka-consumer", *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
    if logic:
        roots = {(c["activity"], c["class"]) for c in cfgs if c.get("activity")}
        acts = activity_py.closure(logic, [r[0] for r in roots])
        src, report, g = activity_py.generate(acts)
        h = HANDLERS_PY
        for c in cfgs:
            root = g.resolve(c["activity"] or "", c["class"])
            if root:
                h += HANDLER_FN % {"name": c["name"], "fn": g.fn[id(root)], "klass": c["class"]}
            else:
                h += "# %s: the activity %s is not in the archive (nothing to convert); write HANDLERS[%r] yourself\n" % (
                    c["name"], c["activity"], c["name"])
        for fn, body in (("activities.py", src), ("handlers.py", h)):
            with open(os.path.join(a.out_dir, fn), "w", encoding="utf-8") as f:
                f.write(body)
        rt_src = next((p for p in (os.path.join(HERE, "pega_runtime.py"), os.path.join(os.path.dirname(HERE), "pega_runtime.py")) if os.path.exists(p)), None)
        if not rt_src:
            raise SystemExit("error: pega_runtime.py not found next to queueproc_c7_24_map.py")
        shutil.copy(rt_src, os.path.join(a.out_dir, "pega_runtime.py"))
        with open(os.path.join(a.out_dir, "activity-conversion.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)
        conv = {"activities": len(report), "steps": sum(len(r["steps"]) for r in report),
                "converted": sum(1 for r in report for x in r["steps"] if x["status"] == "converted"),
                "need_a_hook": sum(1 for r in report for x in r["steps"] if x["status"] == "hook"),
                "not_converted": sum(1 for r in report for x in r["steps"] if x["status"] == "not_converted")}
        print("activity logic: %(activities)d activities, %(steps)d steps: %(converted)d converted, %(need_a_hook)d need a hook, "
              "%(not_converted)d not converted (see activity-conversion.json)" % conv, file=sys.stderr)
    print("mapped %d queue processor(s) for Camunda %s: complete %d/%d, enabled %d, delayed %d, producer steps %d" % (
        len(items), a.camunda, out["summary"]["complete"], len(items), out["summary"]["enabled"], out["summary"]["delayed"],
        out["summary"]["producer_steps"]), file=sys.stderr)
    for it in items:
        for u in it["unresolved"]:
            print("unresolved: %s: %s" % (it["queue_processor"], u), file=sys.stderr)
    for o in orphan:
        print("missing: %s step %s queues to a processor that is not in the archive (params %s)" % (
            o["activity"], o["step"], o["params"]), file=sys.stderr)
    return 4 if a.strict and (out["summary"]["complete"] < len(items) or orphan) else 0


if __name__ == "__main__":
    sys.exit(main())
