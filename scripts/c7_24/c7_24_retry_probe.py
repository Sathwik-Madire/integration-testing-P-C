#!/usr/bin/env python3
"""Measures how Camunda 7.24 retries a failing async job, on a real engine (Camunda Run 7.24): the facts the connector mapper relies on.

For each case a process with one async script task that always throws is started; the job log (history) gives the time and the
remaining retries of every failed attempt:
  default     no failedJobRetryTimeCycle       -> how many attempts, how far apart (the engine default)
  R3/PT5S     the example of the manual        -> are 5 seconds honoured (the job executor page also says "at least 5 minutes")
  R3/PT30S    what c7_24_map_connectors.py writes
  list        PT4S,PT8S                        -> a list of intervals
Prints one line per case and "RESULT: PASS" when every observed gap is at least the configured interval and no case retried more often
than configured. Exit codes: 0 pass | 1 fail | 3 no engine.

Usage: c7_24_retry_probe.py [--api http://localhost:8091/engine-rest] [--c7run-dir "C:/Program Files/camunda/camunda-bpm-run-7.24.0"]
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

CASES = [("default", None, None), ("R3/PT5S", "R3/PT5S", [5, 5]), ("R3/PT30S", "R3/PT30S", [30, 30]), ("list", "PT4S,PT8S", [4, 8])]


def call(base, method, path, body=None, raw=None, ctype=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": ctype or "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            t = r.read().decode()
            return r.status, (json.loads(t) if t else {})
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:500]}
    except Exception as e:  # engine not up
        return 0, {"error": str(e)}


def bpmn(key, cycle):
    ext = '<extensionElements><camunda:failedJobRetryTimeCycle>%s</camunda:failedJobRetryTimeCycle></extensionElements>' % cycle if cycle else ""
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" '
            'xmlns:camunda="http://camunda.org/schema/1.0/bpmn" targetNamespace="probe">\n'
            '<process id="%s" isExecutable="true" camunda:historyTimeToLive="P1D"><startEvent id="s"/>'
            '<sequenceFlow id="f1" sourceRef="s" targetRef="t"/>'
            '<scriptTask id="t" camunda:asyncBefore="true" scriptFormat="groovy">%s<script>throw new RuntimeException("probe")</script></scriptTask>'
            '<sequenceFlow id="f2" sourceRef="t" targetRef="e"/><endEvent id="e"/></process></definitions>' % (key, ext)).encode()


def deploy(base, key, xml):
    b = "----probe" + uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"deployment-name\"\r\n\r\n%s\r\n--%s\r\n"
             "Content-Disposition: form-data; name=\"data\"; filename=\"%s.bpmn\"\r\nContent-Type: text/xml\r\n\r\n" % (b, key, b, key)).encode()
            + xml + ("\r\n--%s--\r\n" % b).encode())
    return call(base, "POST", "/deployment/create", raw=body, ctype="multipart/form-data; boundary=" + b)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--api", default="http://localhost:8091/engine-rest")
    ap.add_argument("--c7run-dir")
    ap.add_argument("--timeout", type=int, default=240, help="seconds to wait for the attempts of every case")
    a = ap.parse_args(argv)
    base = a.api.rstrip("/")
    proc = None
    if a.c7run_dir:
        port = urllib.parse.urlparse(base).port or 8080
        proc = subprocess.Popen(["cmd", "/c", os.path.join(a.c7run_dir, "start.bat"), "--rest"], cwd=a.c7run_dir,
                                env=dict(os.environ, SERVER_PORT=str(port)), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        end = time.time() + 180
        while time.time() < end and call(base, "GET", "/version")[0] != 200:
            time.sleep(1)
        st, v = call(base, "GET", "/version")
        if st != 200:
            print("error: no Camunda 7 engine at %s" % a.api, file=sys.stderr)
            return 3
        print("engine %s" % v.get("version"))
        suffix = uuid.uuid4().hex[:6]
        started = {}
        for name, cycle, _ in CASES:
            key = "Probe_%s_%s" % (name.replace("/", "").replace(",", ""), suffix)
            st, r = deploy(base, key, bpmn(key, cycle))
            if st != 200:
                print("error: deployment failed: %s" % r, file=sys.stderr)
                return 3
            st, r = call(base, "POST", "/process-definition/key/%s/start" % key, {})
            started[name] = (key, time.time())
        fails, lines = [], []
        deadline = time.time() + a.timeout
        results = {}
        while time.time() < deadline:
            done = True
            for name, cycle, want in CASES:
                key = started[name][0]
                st, logs = call(base, "GET", "/history/job-log?processDefinitionKey=%s&failureLog=true&sortBy=timestamp&sortOrder=asc" % key)
                results[name] = logs if st == 200 else []
                st, inc = call(base, "GET", "/incident?processDefinitionKeyIn=%s" % key)
                if not (st == 200 and inc):
                    done = False
            if done:
                break
            time.sleep(3)
        for name, cycle, want in CASES:
            logs = results.get(name, [])
            from datetime import datetime
            ts = [datetime.strptime(l["timestamp"][:23], "%Y-%m-%dT%H:%M:%S.%f").timestamp() for l in logs]
            retries = [l.get("jobRetries") for l in logs]
            gaps = [round(b - a_, 1) for a_, b in zip(ts, ts[1:])]
            lines.append((name, len(logs), retries, gaps))
            print("%-9s attempts=%d retries_left_after_each=%s gaps_s=%s" % (name, len(logs), retries, gaps))
            if want is not None:
                if len(logs) != len(want) + 1:
                    fails.append("%s: %d attempts, expected %d" % (name, len(logs), len(want) + 1))
                for g, w in zip(gaps, want):
                    if g < w - 0.5:
                        fails.append("%s: gap %.1f s is shorter than the configured %d s" % (name, g, w))
        for f in fails:
            print("FAIL " + f)
        print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
        return 0 if not fails else 1
    finally:
        if proc:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)


if __name__ == "__main__":
    sys.exit(main())
