#!/usr/bin/env python3
"""queueproc_c8_9_map.py - Pega Queue Processor rules -> Camunda 8.9 (message start design), deterministic.

Reads integration-extract.json (parser_integration.py, category queue_processors) and writes, per Rule-Async-QueueProcessor,
a process, the worker settings and a field-by-field mapping. Every field of the rule form is mapped:

  Pega form field (stored property)                 Camunda 8.9
  Enable Queue Processor (pyIsEnabled)              the worker serves the queue only when enabled; items queued while it is off wait
                                                    as jobs (exactly Pega: they stay queued until it is enabled)
  Associated with node type (pyNodeTypes)           worker pool: queueproc_c8_9_worker.py --node-type serves only the queues listed
                                                    for that node type; header pegaNodeTypes
  When to process Immediate / Delayed               Immediate: no wait. Delayed: timer catch event until variable processAt
   (pyProcessingMode)                               (the date and time the producer gives, as in Queue-For-Processing)
  Auto optimize for concurrency                     worker --autoscale-max: threads grow with the backlog, never above the cap
  Number of threads per node (pyMaxThreads)         worker threads for this queue (one worker per node = Pega threads per node)
  Class + Activity (pyBaseClass, pyActivityName)    service task, job type pega.queue.<Name>, headers pegaActivity / pegaClass;
                                                    handlers_stub.py has one function to implement per activity
  Max attempts (pyMaxAttempts)                      task retries; no retries left -> incident = Pega broken queue
  Initial delay (minutes) (pyInitialInterval)       delay before the first retry (header retryBackoff, worker retryBackOff)
  Delay factor (pyIntervalFactor)                   each next retry waits factor times longer (worker computes retryBackOff)
  Long running threshold (ms) (pyLongRunning-       worker alert  PEGA0117-equivalent  when one item runs longer, or when a ready
   Threshold)                                       item has waited longer than that without being picked up
  Max time before interrupted (pyLongRunning-       job timeout (+5 s); the worker stops waiting, fails the attempt and raises an
   InterruptThreshold, ms)                          alert  PEGA0168-equivalent
  Max messages in ready-to-process (pyMaxReady-     worker backlog alert when more ready items wait
   ToProcessStateMessages)
Producers: every Queue-For-Processing step of an activity in the archive is wired to its queue (the parameter that names the
queue processor is found by value); the output says how to enqueue (message name, correlation key, variables, processAt).
What no converter can do: the activity's own steps are application logic, so handlers_stub.py holds a function to implement.

Defaults when a rule stores no value are the ones the Pega form states ("Default value is 3 / 1 minute / 2 / 1").
Usage: queueproc_c8_9_map.py EXTRACT.json --out-dir DIR [--camunda 8.9] [--strict]
Outputs: PegaQueue_<Name>.bpmn, queueprocessor-mapping.json, worker-config.json, handlers_stub.py; with --entry kafka (the default)
         also producers/<Name>.json (how to queue an item on the topic) and kafka_producer.py
Entry:   --entry kafka    one Kafka topic per queue processor, the Kafka Consumer connector on the message start event
                          (--kafka-bootstrap, --kafka-auth, --kafka-properties, --kafka-topic-prefix, --kafka-group-prefix,
                          --kafka-dedupe-ttl; see queueproc_c8_9_kafka.py)
         --entry message  the producer publishes the message through the Zeebe API (no Kafka)
Exit codes: 0 ok | 2 bad input | 4 --strict and an item is incomplete
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))  # tools/: activity_py, pega_runtime

from queueproc_c8_9_bpmn import build_process  # noqa: E402
import queueproc_c8_9_kafka as kf  # noqa: E402
import activity_py  # noqa: E402

SUPPORTED = ("8.9",)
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


def iso(seconds):
    s = float(seconds)
    if s == int(s) and int(s) % 60 == 0 and s > 0:
        return "PT%dM" % (int(s) // 60)
    return "PT%gS" % s if s != int(s) else "PT%dS" % int(s)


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
    P = item.get("properties") or {}
    name = rule_name(item)
    notes, unresolved, fields = [], [], []

    def field(pega, value, camunda, cvalue, rule, exact=True):
        fields.append({"pega": pega, "pega_value": value, "camunda": camunda, "camunda_value": cvalue, "rule": rule,
                       "exact": exact})

    activity, klass = s.get("activity"), s.get("class")
    if not activity:
        unresolved.append("activity (pyActivityName) is not in the rule")
    enabled = str(s.get("enabled", "true")).lower() != "false"
    field("pyIsEnabled", s.get("enabled"), "worker serves the queue", enabled,
          "the worker starts for this queue only when enabled; items queued meanwhile wait as jobs (Pega: they stay queued)")
    node_types = list(s.get("node_type_list") or []) or ([s["node_types"]] if s.get("node_types") else [])
    field("pyNodeTypes", node_types, "worker pool (--node-type) + header pegaNodeTypes", node_types,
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
          "Delayed: the item is processed from the date and time the producer gives (variable processAt)")
    if delayed:
        notes.append("Delayed processor: the producer must set processAt (ISO-8601 date-time) when it queues the item; "
                     "a missing value means process now.")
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
    field("pyMaxAttempts", s.get("max_attempts"), "retries", attempts,
          "attempts = retries; when none is left the job becomes an incident (Pega broken queue)")
    initial_min = num(s.get("initial_interval"))
    initial_min = PEGA_DEFAULTS["initial_interval"] if initial_min is None else initial_min
    field("pyInitialInterval (minutes)", s.get("initial_interval"), "retryBackoff (first retry)", iso(initial_min * 60),
          "minutes -> ISO-8601 duration")
    factor = num(s.get("interval_factor"))
    factor = PEGA_DEFAULTS["interval_factor"] if factor is None else factor
    field("pyIntervalFactor", s.get("interval_factor"), "retryBackOff of retry n", "initial x factor^(n-1)",
          "the worker computes it for every failed attempt (Camunda has no built-in growing backoff)")
    lr = num(s.get("long_running_threshold_ms"), int)
    field("pyLongRunningThreshold (ms)", s.get("long_running_threshold_ms"), "worker alert long_running", lr,
          "item running longer, or ready item waiting longer, than this raises the alert" if lr else "not set: alert off")
    it = num(s.get("interrupt_threshold_ms"), int)
    field("pyLongRunningInterruptThreshold (ms)", s.get("interrupt_threshold_ms"), "job timeout + interrupt alert", it,
          "the worker gives up on the attempt after this time (the job is activated with this timeout plus 5 s)"
          if it else "not set: no interrupt")
    mr = num(s.get("max_ready_messages"), int)
    field("pyMaxReadyToProcessStateMessages", s.get("max_ready_messages"), "worker alert backlog", mr,
          "more ready items than this raises the alert" if mr else "not set: alert off")
    field("pyActivityName / pyBaseClass", "%s on %s" % (activity, klass), "service task job type", "pega.queue." + ident(name),
          "the call is exact; the activity's steps are application logic: implement the handler in handlers_stub.py")

    job_type = "pega.queue." + ident(name)
    kafka = kf.consumer(name, kopts) if entry == "kafka" else None
    if kafka:
        field("Kafka stream of the queue", "queue processor " + name, "Kafka topic + Kafka Consumer connector (message start event)",
              kf.topic(name, kopts),
              "Pega keeps every queue in Kafka; one topic per queue processor, consumer group %s, one record = one queued item, "
              "message id = per-item id (a redelivered record is dropped by Zeebe within %s)" % (kf.group_id(name, kopts), kopts["dedupe_ttl"]))
    headers = {"pegaQueueProcessor": name, "pegaActivity": activity, "pegaClass": klass,
               "pegaNodeTypes": ",".join(node_types), "pegaProcessingMode": mode, "retryBackoff": iso(initial_min * 60),
               "pegaInitialDelaySeconds": "%g" % (initial_min * 60), "pegaDelayFactor": "%g" % factor,
               "pegaMaxThreads": threads, "pegaOptimizeConcurrency": str(conc).lower(),
               "pegaLongRunningThresholdMs": lr, "pegaInterruptThresholdMs": it, "pegaMaxReadyMessages": mr}
    pid = "PegaQueue_" + ident(name)
    if kafka:
        doc = ("Pega queue processor %s (%s, %s). Queue an item by producing a record on Kafka topic %s (key = item id, value = JSON "
               "with itemId, messageId%s and the item's data); the Kafka Consumer connector starts one instance per record. Failed attempts "
               "retry with a growing delay; with none left the job is an incident (Pega broken queue)." % (
                   name, mode, "enabled" if enabled else "disabled in Pega", kf.topic(name, kopts), ", processAt" if delayed else ""))
    else:
        doc = ("Pega queue processor %s (%s, %s). Queue an item by publishing message pega.queue.%s with a correlation key per queued item "
               "(queueproc_c8_9_worker.py enqueue does it) and the item's data as variables%s. Failed attempts retry with a growing delay; with none left the job is an "
               "incident (Pega broken queue)." % (name, mode, "enabled" if enabled else "disabled in Pega", ident(name),
                                                  " and processAt" if delayed else ""))
    bpmn = build_process(pid, "Pega queue processor " + name, doc, "pega.queue." + ident(name), delayed, job_type, attempts,
                         headers, version, kafka)
    cfg = {"name": name, "process_id": pid, "message_name": "pega.queue." + ident(name), "job_type": job_type, "enabled": enabled,
           "node_types": node_types, "delayed": delayed, "activity": activity, "class": klass, "retries": attempts,
           "initial_delay_seconds": initial_min * 60, "delay_factor": factor, "threads": threads, "autoscale": conc,
           "long_running_threshold_ms": lr, "interrupt_threshold_ms": it, "max_ready_messages": mr, "entry": entry}
    if kafka:
        cfg["kafka"] = kf.worker_entry(name, kopts)
    ps = prods.get(name.upper(), [])
    if not ps:
        notes.append("No Queue-For-Processing step for this processor is in the archive: producers outside it queue items with "
                     "'queueproc_c8_9_worker.py enqueue'.")
    for p in ps:
        if delayed and not p["process_at_parameter"]:
            notes.append("%s step %s queues to a delayed processor but names no date/time parameter: pass processAt." %
                         (p["activity"], p["step"]))
    return {"pega": {"class": item["class"], "name": item["name"], "key": item["key"], "ruleset": item.get("ruleset")},
            "queue_processor": name, "process_id": pid, "message_name": "pega.queue." + ident(name), "job_type": job_type,
            "enabled": enabled, "delayed": delayed, "fields": fields, "headers": {k: v for k, v in headers.items() if v not in (None, "")},
            "producers": ps, "notes": notes, "unresolved": unresolved, "complete": not unresolved,
            "entry": entry,
            "enqueue": ({"kafka_topic": kf.topic(name, kopts), "key": "itemId", "value": ["itemId", "messageId", "<the queued data>"] +
                         (["processAt"] if delayed else [])} if kafka else
                        {"message_name": "pega.queue." + ident(name), "correlation_key": "unique per queued item (itemId only with --dedupe)",
                         "variables": ["itemId", "<the queued data>"] + (["processAt"] if delayed else [])}),
            "worker_config": cfg}, bpmn


STUB = '''"""handlers for the migrated Pega queue processors (generated by queueproc_c8_9_map.py).

The worker calls HANDLERS[<queue processor name>](item) for every queued item. `item` is the dict of process variables
(itemId, the data the producer queued). Return a dict to add to the process variables, or None. Raise an exception to fail the
attempt: the worker retries with the Pega delays and, with no attempts left, the job becomes an incident (Pega broken queue).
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

HANDLERS_PY = '''"""Generated by queueproc_c8_9_map.py: runs the converted Pega activity of every queue processor.
Use:  python queueproc_c8_9_worker.py run --config worker-config.json --handlers handlers.py
Bind what the converter cannot know in user_hooks.py (optional):  def register(hooks): hooks.whens["Valid"] = lambda clip: ...
Environment: PEGA_STORE_DB (SQLite file standing in for the Pega database, default in memory), CAMUNDA_REST (default http://localhost:8080).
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
    import queueproc_c8_9_worker as w
    names = {q["name"].lower(): q for q in CONFIG}
    hit = next((v for v in params.values() if isinstance(v, str) and v.lower() in names), None)
    if hit is None:
        raise RuntimeError("Queue-For-Processing names none of the queue processors %s" % sorted(names))
    q = names[hit.lower()]
    page = clip.pages["Primary"]
    item_id = page.get("pzInsKey") or page.get("pyID") or page.get("itemId")
    if q.get("entry") == "kafka":  # the queue is a Kafka topic: one record per queued item (kafka_producer.py)
        import kafka_producer
        data = {k: v for k, v in page.items() if k not in ("itemId", "messageId", "processAt")}
        kafka_producer.send(q["kafka"]["topic"], item_id, data, page.get("processAt") if q["delayed"] else None)
        return
    w.enqueue(w.Api(os.environ.get("CAMUNDA_REST", "http://localhost:8080"), None), q, item_id, page,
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
    ap.add_argument("--camunda", default="8.9")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--entry", choices=("kafka", "message"), default="kafka",
                    help="how an item reaches the process: kafka (default: a topic per queue processor + Kafka Consumer connector "
                         "on a message start event) or message (the producer publishes the message through the Zeebe API)")
    ap.add_argument("--kafka-bootstrap", help="bootstrap servers (default: secret PEGA_KAFKA_BOOTSTRAP_SERVERS)")
    ap.add_argument("--kafka-auth", choices=("credentials", "custom"), help="credentials = SASL_SSL/PLAIN with the secrets "
                    "PEGA_KAFKA_USERNAME / PEGA_KAFKA_PASSWORD (default); custom = your own consumer properties")
    ap.add_argument("--kafka-properties", help="consumer properties as a JSON object (required with --kafka-auth custom)")
    ap.add_argument("--kafka-topic-prefix", help="default pega.queue.")
    ap.add_argument("--kafka-group-prefix", help="consumer group id prefix, default pega-qp-")
    ap.add_argument("--kafka-dedupe-ttl", help="ISO-8601 window in which a redelivered record is dropped, default PT1H")
    a = ap.parse_args(argv)
    if a.camunda not in SUPPORTED:
        print("error: Camunda %s is not supported (only %s)" % (a.camunda, ", ".join(SUPPORTED)), file=sys.stderr)
        return 2
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    kopts = None
    if a.entry == "kafka":
        try:
            kopts = kf.options(bootstrap=a.kafka_bootstrap, auth=a.kafka_auth, properties=a.kafka_properties,
                               topic_prefix=a.kafka_topic_prefix, group_prefix=a.kafka_group_prefix, dedupe_ttl=a.kafka_dedupe_ttl)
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
        import shutil as _sh
        _sh.copy(os.path.join(HERE, "queueproc_c8_9_kafka_producer.py"), os.path.join(a.out_dir, "kafka_producer.py"))
    out = {"schema": "pega-c8-queueprocessor-mapping/1", "camunda_version": a.camunda, "entry": a.entry,
           "summary": {"queue_processors": len(items), "complete": sum(1 for i in items if i["complete"]),
                       "enabled": sum(1 for i in items if i["enabled"]), "delayed": sum(1 for i in items if i["delayed"]),
                       "producer_steps": sum(len(i["producers"]) for i in items)},
           "queue_calls_without_a_queue_processor_in_the_archive": orphan, "items": items}
    json.dump(out, open(os.path.join(a.out_dir, "queueprocessor-mapping.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    json.dump({"camunda": a.camunda, "queues": cfgs}, open(os.path.join(a.out_dir, "worker-config.json"), "w", encoding="utf-8"),
              indent=2)
    open(os.path.join(a.out_dir, "handlers_stub.py"), "w", encoding="utf-8").write(stub)
    logic = activity_py.load({"categories": cats})
    conv = None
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
            open(os.path.join(a.out_dir, fn), "w", encoding="utf-8").write(body)
        import shutil
        rt_src = next((p for p in (os.path.join(HERE, "pega_runtime.py"), os.path.join(os.path.dirname(HERE), "pega_runtime.py")) if os.path.exists(p)), None)
        if not rt_src:
            raise SystemExit("error: pega_runtime.py not found next to queueproc_c8_9_map.py")
        shutil.copy(rt_src, os.path.join(a.out_dir, "pega_runtime.py"))
        json.dump(report, open(os.path.join(a.out_dir, "activity-conversion.json"), "w", encoding="utf-8"), indent=2)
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
