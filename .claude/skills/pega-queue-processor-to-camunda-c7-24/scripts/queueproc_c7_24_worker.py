#!/usr/bin/env python3
"""queueproc_c7_24_worker.py - the runtime half of a migrated Pega queue processor (Camunda 7.24, engine REST API).

queueproc_c7_24_map.py writes the process and worker-config.json; this worker does what Camunda does not do by itself for a Pega
queue processor:

  run            serve the enabled queues of the node type (--node-type) with the Pega settings:
                   threads            Number of threads per node (per queue; more only with auto optimize, up to --autoscale-max)
                   retry delays       Max attempts / Initial delay / Delay factor: a failed attempt is reported with
                                      retries = remaining attempts and retryTimeout = initial x factor^(attempt-1) (the engine never
                                      decrements external task retries); no attempt left -> incident (broken queue)
                   interrupt          Max time before interrupted: the worker stops waiting for the handler, fails the attempt and
                                      alerts (the handler thread cannot be killed in Python: it should honour the time itself)
                   alerts             long_running (an item ran, or a ready item waited, longer than the threshold),
                                      interrupted, backlog (more ready items than the maximum) -> stderr, --alert-file
  enqueue        queue an item: kafka entry = a record on the queue's topic (kafka_producer.py); message entry = POST /message
                 (Pega Queue-For-Processing); --process-at for a delayed queue
  requeue-broken give every broken item (incident, no retries left) its attempts again (PUT /external-task/{id}/retries)
  status         ready / broken counts per queue

Handlers: a Python file with HANDLERS = {"<queue>": fn(item_dict) -> dict|None} (handlers_stub.py is generated).
Usage:
  queueproc_c7_24_worker.py run --config worker-config.json --handlers handlers.py [--api http://localhost:8080/engine-rest] [--node-type T]
  queueproc_c7_24_worker.py enqueue --config worker-config.json --queue Name --item-id ID [--vars JSON] [--process-at ISO] [--dedupe]
  queueproc_c7_24_worker.py requeue-broken|status --config worker-config.json [--queue Name]
Exit codes: 0 ok | 2 bad input | 3 handler missing for an enabled queue
Standard library only. Python 3.9+. No secret is read: --basic user:password is optional and never printed.
"""
import argparse
import base64
import datetime as dt
import importlib.util
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

SPARE_TIMEOUT_MS = 5000  # the task is locked for the interrupt time plus this, so the worker's own interrupt always comes first
DEFAULT_LOCK_MS = 300000  # the lock when the rule sets no interrupt time (5 minutes)


class Api:
    def __init__(self, base="http://localhost:8080/engine-rest", basic=None):
        self.base = base.rstrip("/")
        self.auth = "Basic " + base64.b64encode(basic.encode()).decode() if basic else None

    def __call__(self, method, path, payload=None, timeout=60):
        data = json.dumps(payload).encode() if payload is not None else None
        h = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.auth:
            h["Authorization"] = self.auth
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                txt = r.read().decode()
                return r.status, (json.loads(txt) if txt else {})
        except urllib.error.HTTPError as e:
            return e.code, {"error": e.read().decode("utf-8", "replace")[:2000]}
        except (urllib.error.URLError, OSError) as e:
            return 0, {"error": str(e)}


def typed(v):
    """A Python value as a REST variable. A dict or a list is JSON text of type Json (the engine needs Camunda Spin for it)."""
    if v is None:
        return {"value": None, "type": "Null"}
    if isinstance(v, bool):
        return {"value": v, "type": "Boolean"}
    if isinstance(v, int):
        return {"value": v, "type": "Long"}
    if isinstance(v, float):
        return {"value": v, "type": "Double"}
    if isinstance(v, (dict, list)):
        return {"value": json.dumps(v, separators=(",", ":")), "type": "Json"}
    return {"value": str(v), "type": "String"}


def plain(variables):
    """REST variables -> Python values (a Json variable arrives as JSON text)."""
    out = {}
    for k, d in (variables or {}).items():
        v = d.get("value")
        if str(d.get("type")).lower() == "json" and isinstance(v, str):
            try:
                v = json.loads(v)
            except ValueError:
                pass
        out[k] = v
    return out


def backoff_ms(cfg, retries_before):
    """retryTimeout of the attempt that just failed. retries_before = the task's retries when it was fetched (cfg retries on the
    first attempt, when the engine reports none): attempt 1 waits the initial delay, attempt 2 factor times more, and so on."""
    attempt = cfg["retries"] - retries_before + 1
    return int(round(cfg["initial_delay_seconds"] * 1000 * (cfg["delay_factor"] ** max(attempt - 1, 0))))


class Alerts:
    """Alerts are raised when a condition starts and again only after it has cleared."""

    def __init__(self, path=None, callback=None):
        self.path, self.callback, self.active, self.lock, self.log = path, callback, set(), threading.Lock(), []

    def raise_(self, kind, queue, **detail):
        a = {"time": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "alert": kind, "queue": queue, **detail}
        with self.lock:
            self.log.append(a)
            line = json.dumps(a)
            print("ALERT " + line, file=sys.stderr, flush=True)
            if self.path:
                with open(self.path, "a", encoding="utf-8") as f:
                    f.write(line + "\n")
        if self.callback:
            self.callback(a)

    def condition(self, kind, queue, on, **detail):
        key = (kind, queue)
        if on and key not in self.active:
            self.active.add(key)
            self.raise_(kind, queue, **detail)
        elif not on:
            self.active.discard(key)


def run_handler(handler, variables, interrupt_ms):
    """(result, error, interrupted) - the handler runs in its own thread so the worker can stop waiting for it."""
    box = {}

    def target():
        try:
            box["r"] = handler(variables)
        except BaseException as e:  # a handler may fail in any way
            box["e"] = e
    t = threading.Thread(target=target, daemon=True)
    t.start()
    t.join(interrupt_ms / 1000.0 if interrupt_ms else None)
    if t.is_alive():
        return None, None, True
    return box.get("r"), box.get("e"), False


def parse_time(text):
    """The engine's timestamps look like 2026-12-02T15:40:23.392+0530."""
    t = str(text)
    if len(t) > 5 and t[-5] in "+-" and t[-3] != ":":
        t = t[:-2] + ":" + t[-2:]
    return dt.datetime.fromisoformat(t.replace("Z", "+00:00"))


class QueueWorker:
    def __init__(self, api, queues, handlers, alerts=None, node_type=None, autoscale_max=8, monitor_interval=5.0,
                 poll_ms=1500, worker_name=None):
        self.api, self.handlers, self.alerts = api, handlers, alerts or Alerts()
        self.queues = [q for q in queues if q["enabled"] and (node_type is None or node_type in (q["node_types"] or [node_type]))]
        self.autoscale_max, self.monitor_interval, self.poll_ms = autoscale_max, monitor_interval, poll_ms
        self.name = worker_name or "pega-queue-%s" % uuid.uuid4().hex[:6]
        self.stop_ev, self.threads, self.stats = threading.Event(), [], {}
        self.lock = threading.Lock()
        for q in self.queues:
            self.stats[q["name"]] = {"completed": 0, "failed": 0, "interrupted": 0, "running": 0, "threads": 0, "max_running": 0}

    # ------------------------------------------------------------------------------------ lifecycle
    def start(self):
        for q in self.queues:
            for _ in range(q["threads"]):
                self._spawn(q, permanent=True)
        t = threading.Thread(target=self._monitor, daemon=True)
        t.start()
        self.threads.append(t)

    def stop(self, wait=10):
        self.stop_ev.set()
        for t in self.threads:
            t.join(wait)

    def _spawn(self, q, permanent):
        t = threading.Thread(target=self._loop, args=(q, permanent), daemon=True)
        with self.lock:
            self.stats[q["name"]]["threads"] += 1
        t.start()
        self.threads.append(t)

    # ------------------------------------------------------------------------------------ one worker thread
    def _loop(self, q, permanent):
        idle = 0
        lock_ms = (q["interrupt_threshold_ms"] + SPARE_TIMEOUT_MS) if q.get("interrupt_threshold_ms") else DEFAULT_LOCK_MS
        while not self.stop_ev.is_set():
            st, r = self.api("POST", "/external-task/fetchAndLock", {
                "workerId": self.name, "maxTasks": 1, "usePriority": False, "asyncResponseTimeout": self.poll_ms,
                "topics": [{"topicName": q["topic"], "lockDuration": lock_ms}]}, timeout=self.poll_ms / 1000.0 + 30)
            tasks = r if st == 200 and isinstance(r, list) else []
            if st != 200:
                time.sleep(1)
            if not tasks:
                idle += 1
                if not permanent and idle >= 3:  # an extra thread added by auto optimize leaves when the backlog is gone
                    break
                continue
            idle = 0
            for task in tasks:
                self._process(q, task)
        with self.lock:
            self.stats[q["name"]]["threads"] -= 1

    def _process(self, q, task):
        name, s = q["name"], self.stats[q["name"]]
        handler = self.handlers[name]
        variables = plain(task.get("variables"))
        with self.lock:
            s["running"] += 1
            s["max_running"] = max(s["max_running"], s["running"])
        started = time.time()
        res, err, interrupted = run_handler(handler, variables, q.get("interrupt_threshold_ms"))
        took_ms = (time.time() - started) * 1000
        lr = q.get("long_running_threshold_ms")
        if lr and (took_ms > lr or interrupted):
            self.alerts.raise_("long_running", name, task=task["id"], item=variables.get("itemId"), took_ms=int(took_ms), threshold_ms=lr)
        with self.lock:
            s["running"] -= 1
        if err is None and not interrupted:
            out = {k: typed(v) for k, v in res.items()} if isinstance(res, dict) else {}
            st, r = self.api("POST", "/external-task/%s/complete" % task["id"], {"workerId": self.name, "variables": out})
            if st not in (200, 204):  # a lost lock (the task was fetched by another worker): nothing is completed twice
                self.alerts.raise_("complete_failed", name, task=task["id"], status=st, error=str(r)[:200])
                return
            with self.lock:
                s["completed"] += 1
            return
        msg = ("interrupted after %d ms (limit %d ms)" % (took_ms, q["interrupt_threshold_ms"])) if interrupted else \
            "%s: %s" % (type(err).__name__, err)
        before = task["retries"] if task.get("retries") is not None else q["retries"]  # the engine reports none before the first failure
        left = before - 1
        if interrupted:
            self.alerts.raise_("interrupted", name, task=task["id"], limit_ms=q["interrupt_threshold_ms"])
        self.api("POST", "/external-task/%s/failure" % task["id"], {
            "workerId": self.name, "errorMessage": msg[:600], "errorDetails": msg,
            "retries": max(left, 0), "retryTimeout": backoff_ms(q, before) if left > 0 else 0})
        with self.lock:
            s["failed"] += 1
            s["interrupted"] += 1 if interrupted else 0
        if left <= 0:
            self.alerts.raise_("broken", name, task=task["id"], message=msg[:200])

    # ------------------------------------------------------------------------------------ monitor and autoscale
    def ready(self, q):
        """(number of ready tasks, creation time of the oldest): not locked (a task waiting out its retryTimeout is locked), retries left."""
        qs = urllib.parse.urlencode({"topicName": q["topic"], "notLocked": "true", "withRetriesLeft": "true"})
        st, r = self.api("GET", "/external-task/count?" + qs)
        if st != 200:
            return None, None
        total = r.get("count", 0)
        oldest = None
        if total:
            st, r = self.api("GET", "/external-task?" + qs + "&sortBy=createTime&sortOrder=asc&maxResults=1")
            if st == 200 and r:
                oldest = r[0].get("createTime")
        return total, oldest

    def _monitor(self):
        while not self.stop_ev.wait(self.monitor_interval):
            for q in self.queues:
                total, oldest = self.ready(q)
                if total is None:
                    continue
                if q.get("max_ready_messages"):
                    self.alerts.condition("backlog", q["name"], total > q["max_ready_messages"], ready=total,
                                          maximum=q["max_ready_messages"])
                lr = q.get("long_running_threshold_ms")
                if lr:
                    age = 0
                    if oldest:
                        age = (dt.datetime.now(dt.timezone.utc) - parse_time(oldest)).total_seconds() * 1000
                    self.alerts.condition("ready_waiting", q["name"], age > lr, oldest_wait_ms=int(age), threshold_ms=lr)
                if q.get("autoscale"):
                    with self.lock:
                        have = self.stats[q["name"]]["threads"]
                    want = min(self.autoscale_max, max(q["threads"], total))
                    for _ in range(max(0, want - have)):
                        self._spawn(q, permanent=False)


# ------------------------------------------------------------------------------------------ producers and operations
def iso_check(v):
    try:
        dt.datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("--process-at must be an ISO-8601 date-time, e.g. 2026-12-01T10:00:00Z (got %r)" % v)
    return str(v)


def enqueue(api, q, item_id, variables=None, process_at=None, dedupe=False):
    """Queue one item (Pega Queue-For-Processing). Each call is a new item, as in Pega, unless dedupe=True: then the item id is the
    business key and the same id is ignored while an instance with it exists or is still in history. Kafka entry: one record on the queue's topic."""
    if process_at is not None and not q["delayed"]:
        raise ValueError("queue processor %s is not delayed: it has no date and time for processing" % q["name"])
    if q.get("entry") == "kafka":  # the queue is a Kafka topic (design B): one record per item, the consumer starts the instance
        try:
            import kafka_producer as kp
        except ImportError:
            import queueproc_c7_24_kafka_producer as kp
        return kp.send(q["kafka"]["topic"], item_id, variables, process_at, dedupe)
    v = dict(variables or {})
    v["itemId"] = str(item_id)
    if process_at is not None:
        v["processAt"] = iso_check(process_at)
    key = str(item_id) if dedupe else "%s:%s" % (item_id, uuid.uuid4().hex)
    if dedupe:
        for path, bk in (("/process-instance/count?", "businessKey"), ("/history/process-instance/count?", "processInstanceBusinessKey")):
            qs = urllib.parse.urlencode({"processDefinitionKey": q["process_id"], bk: key})  # running, or already finished (still in history)
            st, r = api("GET", path + qs)
            if st == 200 and r.get("count", 0) > 0:
                return key
    st, r = api("POST", "/message", {"messageName": q["message_name"], "businessKey": key,
                                     "processVariables": {k: typed(x) for k, x in v.items()}, "resultEnabled": False})
    if st not in (200, 204):
        raise RuntimeError("message failed (%s): %s" % (st, r))
    return key


def broken_items(api, q):
    """The incidents of the queue's external tasks that have no retries left: {"id": incident id, "task": external task id}."""
    qs = urllib.parse.urlencode({"processDefinitionKeyIn": q["process_id"], "incidentType": "failedExternalTask"})
    st, r = api("GET", "/incident?" + qs)
    if st != 200:
        raise RuntimeError("incident query failed (%s): %s" % (st, r))
    return [{"id": i["id"], "task": i["configuration"]} for i in r]


def requeue_broken(api, q):
    """Pega: re-queue a broken item. Here: its attempts are restored; the engine resolves the incident with them."""
    n = 0
    for inc in broken_items(api, q):
        st, r = api("PUT", "/external-task/%s/retries" % inc["task"], {"retries": q["retries"]})
        if st not in (200, 204):
            raise RuntimeError("could not restore the attempts of task %s (%s): %s" % (inc["task"], st, r))
        n += 1
    return n


def load_handlers(path):
    spec = importlib.util.spec_from_file_location("pega_queue_handlers", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return dict(getattr(mod, "HANDLERS", {}))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=("run", "enqueue", "requeue-broken", "status"))
    ap.add_argument("--config", required=True)
    ap.add_argument("--api", default="http://localhost:8080/engine-rest")
    ap.add_argument("--basic", help="user:password (optional)")
    ap.add_argument("--queue")
    ap.add_argument("--handlers")
    ap.add_argument("--node-type")
    ap.add_argument("--autoscale-max", type=int, default=8)
    ap.add_argument("--monitor-interval", type=float, default=5.0)
    ap.add_argument("--alert-file")
    ap.add_argument("--stop-after", type=float, help="run for this many seconds, then stop")
    ap.add_argument("--item-id")
    ap.add_argument("--vars", default="{}")
    ap.add_argument("--process-at")
    ap.add_argument("--dedupe", action="store_true")
    a = ap.parse_args(argv)
    try:
        queues = json.load(open(a.config, encoding="utf-8"))["queues"]
    except (OSError, ValueError, KeyError) as e:
        print("error: cannot read %s: %s" % (a.config, e), file=sys.stderr)
        return 2
    api = Api(a.api, a.basic)
    sel = [q for q in queues if not a.queue or q["name"].lower() == a.queue.lower()]
    if a.queue and not sel:
        print("error: no queue processor %r in %s" % (a.queue, a.config), file=sys.stderr)
        return 2
    try:
        if a.cmd == "enqueue":
            if len(sel) != 1 or not a.item_id:
                print("error: enqueue needs --queue and --item-id", file=sys.stderr)
                return 2
            print(enqueue(api, sel[0], a.item_id, json.loads(a.vars), a.process_at, a.dedupe))
        elif a.cmd == "requeue-broken":
            for q in sel:
                print("%s: %d broken item(s) re-queued" % (q["name"], requeue_broken(api, q)))
        elif a.cmd == "status":
            w = QueueWorker(api, sel, {})
            for q in sel:
                total, oldest = w.ready(q)
                print("%s: enabled=%s ready=%s oldest_ready=%s broken=%d" % (q["name"], q["enabled"], total, oldest, len(broken_items(api, q))))
        else:
            handlers = load_handlers(a.handlers) if a.handlers else {}
            w = QueueWorker(api, sel, handlers, Alerts(a.alert_file), a.node_type, a.autoscale_max, a.monitor_interval)
            missing = [q["name"] for q in w.queues if q["name"] not in handlers]
            if missing:
                print("error: no handler for %s: implement it in the handlers file (see handlers_stub.py)" % ", ".join(missing),
                      file=sys.stderr)
                return 3
            print("serving: %s" % (", ".join(q["name"] for q in w.queues) or "(no enabled queue for this node type)"), file=sys.stderr)
            w.start()
            try:
                time.sleep(a.stop_after) if a.stop_after else threading.Event().wait()
            except KeyboardInterrupt:
                pass
            w.stop()
    except (ValueError, RuntimeError) as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
