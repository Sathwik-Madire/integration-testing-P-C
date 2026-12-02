#!/usr/bin/env python3
"""Run map_connectors.py output on a real Camunda 8 Run (c8run) and report what every connector task did.

Camunda 8 only. For one or more connector-mapping.json files (from any RAP):
  1. builds one small process per mapped task (start -> task -> end) from the item's BPMN fragment, with the
     test redirection below, and deploys them through the Orchestration Cluster REST API (POST /v2/deployments);
  2. starts a local HTTP stub and SMTP stub. Redirection: absolute http(s) URLs in a task's `url` input point at
     the HTTP stub under /t<n>/ (so requests are attributed to their task); e-mail tasks use the SMTP stub
     (host 127.0.0.1, its port, no TLS); every connector secret the mappings list is set as an environment
     variable of the connectors runtime (as NAME and as SECRET_NAME: c8run 8.9 configures the secret prefix
     SECRET_, so a connector secret X is read from the environment variable SECRET_X): endpoints / base URLs ->
     the stub, everything else -> "test-<name>";
  3. (re)starts c8run with those environment variables (--c8run-dir), starts one instance per task with
     sample variables generated from the item's "variables" (e-mail values are unique per task), waits until
     each instance completes or raises an incident, and collects HTTP requests, SMTP messages and variables.
Judgement: a task whose mapping item is complete must COMPLETE; incomplete items are reported, not judged.
HTTP(S) stub: 200 + JSON echo (an HTTPS stub with a self-signed certificate, trusted by c8run's JVMs through
JAVA_TOOL_OPTIONS, serves *_ENDPOINT secrets: some clients refuse API keys over plain HTTP); .../chat/completions -> OpenAI-style answer with one "sample-<field>" per field of the
request's JSON schema (works for the AI Agent's Azure OpenAI / OpenAI providers).

Usage:
  c8run_runtime_test.py --mapping DIR1/connector-mapping.json [--mapping ...] --c8run-dir PATH
                        [--api http://localhost:8080] [--report report.json] [--keep-running] [--timeout 180]

Needs: c8run on this machine (Java 21+). Standard library only. Python 3.9+.
Exit codes: 0 every complete item completed | 1 a complete item failed | 2 bad arguments | 3 c8run did not start
"""
import argparse
import email
import json
import os
import re
import socket
import shutil
import socketserver
import ssl
import tempfile
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HTTP_LOG, SMTP_LOG = [], []
LOCK = threading.Lock()


# ------------------------------------------------------------------------------------------- stubs
class HttpStub(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _handle(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n).decode("utf-8", "replace") if n else ""
        rec = {"method": self.command, "path": self.path, "body": body,
               "headers": {k.lower(): v for k, v in self.headers.items()
                           if k.lower() not in ("host", "connection", "content-length", "user-agent", "accept-encoding")}}
        with LOCK:
            HTTP_LOG.append(rec)
        if self.path.split("?")[0].endswith("/chat/completions"):
            out = chat_answer(body)
        else:
            out = json.dumps({"ok": True, "echo": self.path.split("?")[0]})
        data = out.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle


def chat_answer(body):
    fields = {}
    try:
        req = json.loads(body)
        rf = req.get("response_format") or {}
        schema = (rf.get("json_schema") or {}).get("schema") or {}
        for f in (schema.get("properties") or {}):
            fields[f] = "sample-" + f
    except ValueError:
        pass
    content = json.dumps(fields) if fields else "sample answer"
    return json.dumps({"id": "stub-1", "object": "chat.completion", "created": int(time.time()), "model": "stub",
                       "choices": [{"index": 0, "message": {"role": "assistant", "content": content},
                                    "finish_reason": "stop"}],
                       "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}})


class SmtpStub(socketserver.StreamRequestHandler):
    def say(self, s):
        self.wfile.write((s + "\r\n").encode())

    def handle(self):
        rec, rcpt = {}, []
        self.say("220 stub ESMTP")
        while True:
            line = self.rfile.readline().decode("utf-8", "replace").rstrip("\r\n")
            if not line:
                break
            u = line.upper()
            if u.startswith("EHLO"):
                self.wfile.write(b"250-stub\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n")
            elif u.startswith("HELO"):
                self.say("250 stub")
            elif u.startswith("AUTH LOGIN"):
                self.say("334 VXNlcm5hbWU6")
                self.rfile.readline()
                self.say("334 UGFzc3dvcmQ6")
                self.rfile.readline()
                self.say("235 ok")
            elif u.startswith("AUTH"):
                if len(line.split()) < 3:
                    self.say("334 ")
                    self.rfile.readline()
                self.say("235 ok")
            elif u.startswith("MAIL FROM"):
                rec["from"] = line[10:].strip()
                self.say("250 OK")
            elif u.startswith("RCPT TO"):
                rcpt.append(line[8:].strip().strip("<>"))
                self.say("250 OK")
            elif u == "DATA":
                self.say("354 end with .")
                data = []
                while True:
                    ln = self.rfile.readline().decode("utf-8", "replace").rstrip("\r\n")
                    if ln == ".":
                        break
                    data.append(ln[1:] if ln.startswith("..") else ln)
                msg = email.message_from_string("\n".join(data))
                parts = [p.get_payload(decode=True).decode("utf-8", "replace") for p in msg.walk()
                         if not p.is_multipart() and p.get_payload(decode=True)]
                with LOCK:
                    SMTP_LOG.append({"from": rec.get("from"), "to": list(rcpt), "subject": msg.get("Subject"),
                                     "content_types": [p.get_content_type() for p in msg.walk() if not p.is_multipart()],
                                     "body": "\n".join(parts)[:4000]})
                rcpt = []
                self.say("250 OK queued")
            elif u == "QUIT":
                self.say("221 bye")
                break
            else:
                self.say("250 OK")


class ThreadingTCP(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


def https_material(work):
    """Self-signed certificate for 127.0.0.1/localhost (openssl) and a copy of the JDK trust store that trusts it
    (keytool). Returns (cert, key, truststore) or None when a tool is missing."""
    openssl, keytool = shutil.which("openssl"), shutil.which("keytool")
    java_home = os.environ.get("JAVA_HOME", "")
    cacerts = os.path.join(java_home, "lib", "security", "cacerts")
    if not (openssl and keytool and os.path.isfile(cacerts)):
        return None
    cert, key, trust = (os.path.join(work, n) for n in ("stub-cert.pem", "stub-key.pem", "truststore.p12"))
    subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
                    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert],
                   check=True, capture_output=True)
    shutil.copy(cacerts, trust)
    subprocess.run([keytool, "-importcert", "-noprompt", "-alias", "pega-c8-stub", "-file", cert, "-keystore", trust,
                    "-storepass", "changeit"], check=True, capture_output=True)
    return cert, key, trust


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ------------------------------------------------------------------------------------------- REST API
def api(base, method, path, payload=None, timeout=60):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            txt = r.read().decode()
            return r.status, (json.loads(txt) if txt else {})
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:2000]}


def deploy(base, files):
    """POST /v2/deployments with every BPMN file (multipart)."""
    boundary = uuid.uuid4().hex
    body = b""
    for name, content in files:
        body += (("--%s\r\nContent-Disposition: form-data; name=\"resources\"; filename=\"%s\"\r\n"
                  "Content-Type: application/xml\r\n\r\n") % (boundary, name)).encode() + content.encode("utf-8") + b"\r\n"
    body += ("--%s--\r\n" % boundary).encode()
    req = urllib.request.Request(base + "/v2/deployments", data=body, method="POST",
                                 headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:3000]}


# ------------------------------------------------------------------------------------------- test processes
BPMN = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  xmlns:modeler="http://camunda.org/schema/modeler/1.0" id="D_{pid}" targetNamespace="http://bpmn.io/schema/bpmn"
  modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="{ver}">
  <bpmn:process id="{pid}" name="{name}" isExecutable="true">
    <bpmn:startEvent id="S"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>
    {task}
    <bpmn:endEvent id="E"><bpmn:incoming>F2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="F1" sourceRef="S" targetRef="{tid}"/>
    <bpmn:sequenceFlow id="F2" sourceRef="{tid}" targetRef="E"/>
  </bpmn:process>
</bpmn:definitions>
"""


def redirect(fragment, tag, http_base, smtp_port):
    """Point the task at the stubs (test only): url inputs, SMTP host/port/TLS."""
    def url_sub(m):
        src = re.sub(r"https?://[^/\s\"'&]+", http_base + "/" + tag, m.group(1))
        return 'source="%s" target="url"' % src
    frag = re.sub(r'source="([^"]*)" target="url"', url_sub, fragment)
    frag = re.sub(r'source="[^"]*" target="data.smtpConfig.smtpHost"', 'source="127.0.0.1" target="data.smtpConfig.smtpHost"', frag)
    frag = re.sub(r'source="[^"]*" target="data.smtpConfig.smtpPort"', 'source="=%d" target="data.smtpConfig.smtpPort"' % smtp_port, frag)
    frag = re.sub(r'source="[^"]*" target="data.smtpConfig.smtpCryptographicProtocol"',
                  'source="NONE" target="data.smtpConfig.smtpCryptographicProtocol"', frag)
    return frag


def with_flows(fragment):
    """Add incoming/outgoing to the service task element."""
    return re.sub(r"(</bpmn:extensionElements>)", r"\1\n      <bpmn:incoming>F1</bpmn:incoming>\n      <bpmn:outgoing>F2</bpmn:outgoing>",
                  fragment, count=1)


def sample_vars(item, tag):
    out = {}
    for v in item.get("variables", []):
        parts = v["name"].split(".")
        val = {"email": "%s@example.com" % tag, "json": {"sample": True, "task": tag}}.get(v.get("kind"), "sample-%s-%s" % (tag, v["name"]))
        d = out
        for p in parts[:-1]:
            d = d.setdefault(p, {}) if isinstance(d.get(p), dict) or p not in d else d
        d.setdefault(parts[-1], val)
    return out


# ------------------------------------------------------------------------------------------- c8run
def c8run(cdir, cmd, env=None, timeout=600):
    """`c8run stop` (waits) or `c8run start` (detached: it may stay in the foreground; output -> c8run-start.log)."""
    exe = os.path.join(cdir, "c8run.exe" if os.name == "nt" else "c8run")
    if cmd == "start":
        log = open(os.path.join(cdir, "log", "c8run-start.log"), "w", encoding="utf-8")
        flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
        subprocess.Popen([exe, cmd], cwd=cdir, env=env, stdout=log, stderr=subprocess.STDOUT, creationflags=flags)
        return subprocess.CompletedProcess([exe, cmd], 0, "", "see log/c8run-start.log")
    return subprocess.run([exe, cmd], cwd=cdir, env=env, capture_output=True, text=True, timeout=timeout)


def wait_ready(base, connectors="http://localhost:8086", timeout=600):
    end = time.time() + timeout
    while time.time() < end:
        try:
            st, topo = api(base, "GET", "/v2/topology", timeout=5)
            st2, health = api(connectors, "GET", "/actuator/health", timeout=5)
            if st == 200 and topo.get("brokers") and st2 == 200 and health.get("status") == "UP":
                return True
        except (urllib.error.URLError, OSError, ValueError):
            pass
        time.sleep(5)
    return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mapping", action="append", required=True, help="connector-mapping.json (repeatable)")
    ap.add_argument("--c8run-dir", help="c8run folder: stop/start it with the test secrets (else it must be running with them)")
    ap.add_argument("--api", default="http://localhost:8080")
    ap.add_argument("--report", help="write the JSON report here")
    ap.add_argument("--keep-running", action="store_true", help="leave c8run running afterwards")
    ap.add_argument("--timeout", type=int, default=180, help="seconds to wait per instance (retries take ~60 s)")
    ap.add_argument("--secret-prefix", default="SECRET_",
                    help="environment prefix of the connectors runtime's secret provider (c8run 8.9: SECRET_)")
    a = ap.parse_args(argv)
    mappings = []
    for m in a.mapping:
        if not os.path.isfile(m):
            print("error: not a file: %s" % m, file=sys.stderr)
            return 2
        d = os.path.dirname(os.path.abspath(m))  # label: the folder, or its parent for generic output folder names
        generic = os.path.basename(d).lower().startswith(("c8-", "mapped", "out", "map"))
        name = os.path.basename(os.path.dirname(d)) if generic else os.path.basename(d)
        mappings.append((name, json.load(open(m, encoding="utf-8"))))

    http_port, smtp_port = free_port(), free_port()
    http_base = "http://127.0.0.1:%d" % http_port
    threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", http_port), HttpStub).serve_forever, daemon=True).start()
    threading.Thread(target=ThreadingTCP(("127.0.0.1", smtp_port), SmtpStub).serve_forever, daemon=True).start()

    work = tempfile.mkdtemp(prefix="c8run-test-")
    https_base, java_opts = None, None
    mat = https_material(work)
    if mat:  # some clients (AI Agent / Azure OpenAI) refuse API keys over plain HTTP
        https_port = free_port()
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(mat[0], mat[1])
        srv = ThreadingHTTPServer(("127.0.0.1", https_port), HttpStub)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        https_base = "https://127.0.0.1:%d" % https_port
        java_opts = "-Djavax.net.ssl.trustStore=%s -Djavax.net.ssl.trustStorePassword=changeit" % mat[2].replace("\\", "/")
    secrets = sorted({s.split(" ")[0] for _, m in mappings for s in m["summary"].get("secrets", []) if not s.endswith("*)")})
    env = dict(os.environ)
    for s in secrets:
        if s.endswith("_ENDPOINT") and https_base:
            value = https_base
        elif s.endswith("_ENDPOINT") or s.startswith("PEGA_SETTING_") or s.endswith("_URL"):
            value = http_base
        else:
            value = "test-" + s.lower()
        env[s] = value
        env[a.secret_prefix + s] = value  # c8run 8.9 only exposes variables with the configured prefix (SECRET_)
    if java_opts:
        env["JAVA_TOOL_OPTIONS"] = (env.get("JAVA_TOOL_OPTIONS", "") + " " + java_opts).strip()
    if a.c8run_dir:
        print("restarting c8run with %d test secret(s)%s ..." % (len(secrets), ", HTTPS stub trusted" if java_opts else ""),
              file=sys.stderr)
        c8run(a.c8run_dir, "stop")
        r = c8run(a.c8run_dir, "start", env=env)
        if not wait_ready(a.api):
            print("error: c8run did not become ready:\n" + (r.stdout + r.stderr)[-2000:], file=sys.stderr)
            return 3
    elif not wait_ready(a.api, timeout=10):
        print("error: no Camunda at %s (pass --c8run-dir to start it)" % a.api, file=sys.stderr)
        return 3

    cases, files = [], []
    for rap, m in mappings:
        ver = m.get("camunda_version", "8.9")
        for i, it in enumerate(m["items"], 1):
            tag = "t%d%s" % (len(cases) + 1, re.sub(r"[^a-z0-9]", "", rap.lower())[:12])
            pid = "Test_%s_%d_%s" % (re.sub(r"[^A-Za-z0-9]", "", rap)[:20], i, it["element_id"])[:200]
            frag = with_flows(redirect(it["bpmn_fragment"], tag, http_base, smtp_port))
            frag = re.sub(r'\sxmlns:(bpmn|zeebe)="[^"]*"', "", frag, count=2)
            files.append(("%s.bpmn" % pid, BPMN.format(pid=pid, ver=ver + ".0", name=it["pega"]["name"][:180].replace('"', "'")
                                                       .replace("&", "and").replace("<", "(").replace(">", ")"),
                                                       task=frag, tid=it["element_id"])))
            cases.append({"rap": rap, "pid": pid, "tag": tag, "item": it})
    st, dep = deploy(a.api, files)
    report = {"api": a.api, "deployment_status": st, "deployment": dep if st != 200 else {"deploymentKey": dep.get("deploymentKey")},
              "secrets_set": secrets, "cases": []}
    if st != 200:
        print("DEPLOYMENT FAILED (%s): %s" % (st, json.dumps(dep)[:2000]))
        return 1
    print("deployed %d test process(es) to %s" % (len(files), a.api))
    for c in cases:
        st, pi = api(a.api, "POST", "/v2/process-instances",
                     {"processDefinitionId": c["pid"], "variables": sample_vars(c["item"], c["tag"])})
        c["key"] = pi.get("processInstanceKey") if st == 200 else None
        c["start_error"] = None if st == 200 else pi
    end = time.time() + a.timeout
    pending = [c for c in cases if c["key"]]
    while pending and time.time() < end:
        time.sleep(3)
        for c in list(pending):
            st, pi = api(a.api, "GET", "/v2/process-instances/%s" % c["key"])
            state = pi.get("state") if st == 200 else None
            _, inc = api(a.api, "POST", "/v2/incidents/search", {"filter": {"processInstanceKey": c["key"]}})
            incidents = [{"type": x.get("errorType"), "message": (x.get("errorMessage") or "")[:600]} for x in inc.get("items", [])]
            c["state"], c["incidents"] = state, incidents
            if state in ("COMPLETED", "TERMINATED") or incidents:
                pending.remove(c)
    ok_all = True
    for c in cases:
        it = c["item"]
        _, vs = api(a.api, "POST", "/v2/variables/search", {"filter": {"processInstanceKey": c["key"]}, "page": {"limit": 100}}) \
            if c.get("key") else (0, {})
        hint = re.search(r'\}\}(/[^"\s?]*)" target="url"', it["bpmn_fragment"])  # {{secrets.BASE}}/path
        with LOCK:
            http = [h for h in HTTP_LOG if h["path"].startswith("/" + c["tag"] + "/") or
                    (hint and h["path"].split("?")[0] == hint.group(1)) or
                    (h["path"].split("?")[0].endswith("/chat/completions") and it["camunda"] and "agenticai" in it["camunda"]["job_type"])]
            for h in http:
                h["_attributed"] = True
            smtp = [s for s in SMTP_LOG if any(x.startswith(c["tag"] + "@") for x in s["to"])]
            sender = re.search(r'source="([^"=][^"]*)" target="data.smtpAction.from"', it["bpmn_fragment"])
            if not smtp and sender:  # literal recipients (not variables): match by the task's literal sender
                smtp = [s for s in SMTP_LOG if not s.get("_attributed") and (s.get("from") or "").strip("<>") == sender.group(1)]
            for s in smtp:
                s["_attributed"] = True
        state = c.get("state") or ("NOT STARTED" if not c.get("key") else "TIMEOUT")
        verdict = "ok" if state == "COMPLETED" else ("FAILED" if it["complete"] else "not complete (expected: item incomplete)")
        if it["complete"] and state != "COMPLETED":
            ok_all = False
        rec = {"rap": c["rap"], "task": it["element_id"], "pega": it["pega"]["name"], "connector": (it["camunda"] or {}).get("template_id"),
               "complete_in_mapping": it["complete"], "state": state, "verdict": verdict, "incidents": c.get("incidents", []),
               "start_error": c.get("start_error"),
               "variables": {v["name"]: v.get("value") for v in vs.get("items", [])}, "http": http, "smtp": smtp}
        report["cases"].append(rec)
        calls = ["%s %s" % (h["method"], h["path"]) for h in http] + ["SMTP to %s" % ",".join(s["to"]) for s in smtp]
        print("%-10s %-34s %-10s %-40s %s" % (c["rap"][:10], it["element_id"][:34], state, verdict, "; ".join(calls)[:200]))
        for x in rec["incidents"]:
            print("     incident %s: %s" % (x["type"], x["message"][:300]))
        if rec["start_error"]:
            print("     start error: %s" % json.dumps(rec["start_error"])[:300])
    with LOCK:
        report["unattributed_http"] = [h for h in HTTP_LOG if not h.get("_attributed")]
    if report["unattributed_http"]:
        print("unattributed HTTP requests: %s" % ["%s %s" % (h["method"], h["path"]) for h in report["unattributed_http"]])
    if a.report:
        with open(a.report, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
    if a.c8run_dir and not a.keep_running:
        c8run(a.c8run_dir, "stop")
    print("RESULT: %s" % ("PASS (every complete item completed)" if ok_all else "FAIL (a complete item did not complete)"))
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
