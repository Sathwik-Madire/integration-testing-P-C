#!/usr/bin/env python3
"""Live acceptance test of the Camunda 7.24 connector mapper output (c7_24_map_connectors.py) on a real Camunda Run 7.24 engine.

A synthetic Pega extract (REST with basic and bearer authentication from environment variables, a 404, a 500, a slow endpoint, SOAP, an
e-mail send step with correspondence, a GenAI call to an Azure-OpenAI-style endpoint) is mapped; connectors-c7.bpmn is deployed and every
generated service task (taken verbatim from that file) is run in a process of its own against local stubs written here (standard library
only): an HTTP server that records every request, a SOAP server, and a minimal SMTP server (socket based). Checked with real timing:
  deployment      the generated connectors-c7.bpmn deploys on Run 7.24
  success paths   URL (percent-encoded path, URL-encoded query), method, headers, body, Authorization from an environment variable
                  (basic and bearer), SOAPAction + envelope, GenAI request + response fields, e-mail from / to / subject / html body,
                  output variables exactly as mapped (<service>Response / <service>Status, <service>Answer + one variable per field)
  4xx / 5xx       throw-http-error=TRUE: the job fails, is retried by failedJobRetryTimeCycle (as many attempts and gaps as the mapper
                  wrote, R3/PT30S = 3 attempts in total, gaps >= the interval) and then becomes an incident (failedJob), no output
  timeout         request-config Timeout objects: a response slower than pyResponseTimeout is cut off, retried, incident
  at-least-once   a failure AFTER the call in the same transaction rolls it back: the job is retried and the call is made AGAIN (the
                  remote side sees it twice). This is the documented behaviour; the test asserts it and prints it.
Camunda Run 7.24 ships neither the Connect http/soap connectors nor the mail extension, so the test adds camunda-connect-connectors-all (relocated HttpClient 5), camunda-bpm-mail-core, jakarta.mail-api and angus-mail to its userlib and replaces its Groovy 4.0.22 (it fails on Java 25 class files) by a newer 4.0.x: with --c7run-dir
the test copies the Run folder to a work folder, adds them from --mail-lib (default: the local Maven repository, ~/.m2), and starts the copy
with SERVER_PORT, an in-memory H2 database, MAIL_CONFIG (the generated mail-config properties) and the credential variables of the mapping.
With --api only, an engine started like that is used (the test prints the variables it needs; stubs listen on 18092-18099 on 127.0.0.1).

Usage: c7_24_connector_test.py [--c7run-dir DIR] [--api http://localhost:8092/engine-rest] [--mail-lib DIR] [--out-dir DIR] [--keep]
Exit codes: 0 pass | 1 fail | 3 setup (no engine, no mail jars, mapper failed)
"""
import argparse
import base64
import copy
import email
import email.policy
import glob
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-connector-to-camunda-c7-24", "scripts"))
sys.path.insert(0, TOOLS)
import c7_24_map_connectors as mapper  # noqa: E402
import c7_24_map_common as cc  # noqa: E402

HTTP_PORT, SOAP_PORT, SMTP_PORT = 18092, 18093, 18096
HOST = "127.0.0.1"
BPMN_NS, CAM_NS = cc.NS["bpmn"], cc.NS["camunda"]
B, CAM = "{%s}" % BPMN_NS, "{%s}" % CAM_NS
SLOW_SECONDS = 4.0  # the stub answers /slow after this long; the mapped pyResponseTimeout is 1 s


# ------------------------------------------------------------------------------------------------ stubs
class Recorder:
    def __init__(self):
        self.lock, self.items = threading.Lock(), []

    def add(self, rec):
        with self.lock:
            self.items.append(rec)

    def where(self, prefix):
        with self.lock:
            return [r for r in self.items if r["path"].startswith(prefix)]


def _handler(rec, routes):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def handle_any(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n).decode("utf-8", "replace") if n else ""
            r = {"ts": time.time(), "method": self.command, "path": self.path,
                 "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
            rec.add(r)
            status, ctype, out = routes(r)
            data = out.encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except OSError:
                pass  # the client gave up (timeout case)

        do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = handle_any
    return H


class QuietServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):  # clients that give up (timeout case) are expected
        pass


def http_routes(r):
    p = r["path"].split("?")[0]
    if p.startswith("/customers/"):
        return 200, "application/json", json.dumps({"customer": urllib.parse.unquote(p.split("/")[2]), "orders": 3})
    if p == "/orders":
        return 200, "application/json", json.dumps({"id": "ord-1", "echo": r["body"]})
    if p == "/ledger":
        return 200, "application/json", json.dumps({"booked": True})
    if p == "/notfound":
        return 404, "application/json", json.dumps({"error": "no such thing"})
    if p == "/fail500":
        return 500, "application/json", json.dumps({"error": "boom"})
    if p == "/slow":
        time.sleep(SLOW_SECONDS)
        return 200, "application/json", json.dumps({"late": True})
    if p == "/openai/v1/chat/completions":
        return 200, "application/json", json.dumps({"choices": [{"message": {"role": "assistant", "content": json.dumps(
            {"Reference": "R-1", "Amount": "12.5"})}}]})
    return 404, "text/plain", "unknown stub path"


def soap_routes(r):
    ok = ("soapaction" in r["headers"] and r["headers"]["soapaction"] == "urn:getQuote" and "Envelope" in r["body"]
          and r["headers"].get("content-type", "").startswith("text/xml"))
    if not ok:
        return 500, "text/xml", "<fault>soapAction or envelope wrong</fault>"
    return 200, "text/xml; charset=UTF-8", ('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
                                            '<getQuoteResponse><price>42.5</price></getQuoteResponse></soap:Body></soap:Envelope>')


class SmtpStub(threading.Thread):
    """Minimal SMTP server (smtpd is gone in Python 3.13): EHLO/HELO, MAIL, RCPT, DATA, RSET, NOOP, QUIT. No STARTTLS offered."""

    def __init__(self, port):
        super().__init__(daemon=True)
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind((HOST, port))
        self.sock.listen(8)
        self.messages, self.lock = [], threading.Lock()

    def run(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.session, args=(c,), daemon=True).start()

    def session(self, c):
        f = c.makefile("rwb")
        w = lambda s: (f.write(s.encode() + b"\r\n"), f.flush())
        try:
            w("220 stub ESMTP")
            cur = {"from": None, "to": []}
            while True:
                line = f.readline()
                if not line:
                    return
                cmd = line.decode("utf-8", "replace").strip()
                up = cmd.upper()
                if up.startswith("EHLO"):
                    f.write(b"250-stub\r\n250 8BITMIME\r\n")
                    f.flush()
                elif up.startswith("HELO") or up.startswith("NOOP"):
                    w("250 ok")
                elif up.startswith("MAIL FROM"):
                    cur = {"from": re.search(r"<([^>]*)>", cmd).group(1), "to": []}
                    w("250 ok")
                elif up.startswith("RCPT TO"):
                    cur["to"].append(re.search(r"<([^>]*)>", cmd).group(1))
                    w("250 ok")
                elif up == "DATA":
                    w("354 end with <CRLF>.<CRLF>")
                    data = b""
                    while True:
                        l = f.readline()
                        if not l or l == b".\r\n":
                            break
                        data += l[1:] if l.startswith(b"..") else l
                    with self.lock:
                        self.messages.append({"ts": time.time(), "from": cur["from"], "to": list(cur["to"]),
                                              "msg": email.message_from_bytes(data, policy=email.policy.default)})
                    w("250 queued")
                elif up == "RSET":
                    cur = {"from": None, "to": []}
                    w("250 ok")
                elif up == "QUIT":
                    w("221 bye")
                    return
                else:
                    w("502 not implemented")
        except OSError:
            pass
        finally:
            c.close()


# ------------------------------------------------------------------------------------------------ engine helpers
def make_api(base):
    def call(method, path, body=None, raw=None, ctype=None, timeout=60):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(base + path, data=data, method=method, headers={"Content-Type": ctype or "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read().decode()
                return r.status, (json.loads(t) if t else {})
        except urllib.error.HTTPError as e:
            return e.code, {"error": e.read().decode("utf-8", "replace")[:1500]}
        except Exception as e:  # engine not up
            return 0, {"error": str(e)}
    return call


def deploy(api, name, xml):
    b = "----pega" + uuid.uuid4().hex
    body = ("--%s\r\nContent-Disposition: form-data; name=\"deployment-name\"\r\n\r\n%s\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"enable-duplicate-filtering\"\r\n\r\nfalse\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"data\"; filename=\"%s\"\r\nContent-Type: text/xml\r\n\r\n%s\r\n--%s--\r\n"
            % (b, name, b, b, name, xml, b)).encode("utf-8")
    return api("POST", "/deployment/create", raw=body, ctype="multipart/form-data; boundary=" + b)


def find_mail_jars(mail_lib):
    roots = [mail_lib] if mail_lib else [os.path.join(os.path.expanduser("~"), ".m2", "repository")]
    want = {"camunda-bpm-mail-core": r"camunda-bpm-mail-core-[\d.]+\.jar$", "jakarta.mail-api": r"jakarta\.mail-api-2\.1[\d.]*\.jar$",
            "angus-mail": r"angus-mail-2[\d.]*\.jar$",
            "camunda-connect-connectors-all": r"camunda-connect-connectors-all-7\.24[\d.]*\.jar$",
            "groovy": r"groovy-4\.0\.(2[3-9]|[3-9]\d)\.jar$", "groovy-json": r"groovy-json-4\.0\.(2[3-9]|[3-9]\d)\.jar$",
            "groovy-jsr223": r"groovy-jsr223-4\.0\.(2[3-9]|[3-9]\d)\.jar$"}
    found = {}
    for root in roots:
        for p in sorted(glob.glob(os.path.join(root, "**", "*.jar"), recursive=True)):
            for k, rx in want.items():
                if re.search(rx, os.path.basename(p)):
                    found[k] = p  # sorted: the highest version wins
    return found if len(found) == len(want) else None


# ------------------------------------------------------------------------------------------------ the synthetic extract
def item(cls, name, summary, props=None):
    return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": "App", "summary": summary, "properties": props or {}}


def extract():
    c = "RULE-CONNECT-"
    base = "http://%s:%d" % (HOST, HTTP_PORT)
    rest = lambda name, url, **kw: item(c + "REST", name, dict({"type": "REST", "url": base + url, "methods_configured": ["GET"]}, **kw))
    conns = [
        rest("APP-INT-CUST GETCUSTOMER", "/customers/{customerId}/orders/{orderId}", auth_profile="CustBasic", use_authentication="true",
             timeout_ms="5000", service_name="GetCustomer", follow_redirects="false", handler_flow="ConnectionProblem",
             method_details={"GET": {"headers": [{"name": "Accept", "from": "Constant", "key": "application/json"},
                                                 {"name": "X-Trace", "from": "Clipboard", "key": ".TraceId"}],
                                     "query": [{"name": "expand", "from": "Constant", "key": "all"},
                                               {"name": "lang", "from": "Clipboard", "key": ".request.query_GET.lang"}]}}),
        rest("APP-INT-ORD CREATEORDER", "/orders", methods_configured=["POST"], auth_profile="Tok", use_authentication="true",
             timeout_ms="5000", service_name="CreateOrder"),
        rest("APP-INT-LED LEDGER", "/ledger", methods_configured=["POST"], timeout_ms="5000", service_name="Ledger"),
        rest("APP-INT-ERR NOTFOUND", "/notfound", service_name="NotFound", timeout_ms="5000"),
        rest("APP-INT-ERR FAILING", "/fail500", service_name="Failing", timeout_ms="5000"),
        rest("APP-INT-T SLOW", "/slow", service_name="Slow", timeout_ms="1000"),
        item(c + "SOAP", "APP-INT-S GETQUOTE", {"type": "SOAP", "timeout_ms": "5000", "service_name": "Quote"},
             {"pyEndpointURL": "http://%s:%d/ws" % (HOST, SOAP_PORT), "pySOAPVersion": "SOAP 1.1", "pySOAPAction": "urn:getQuote"}),
        item(c + "GENERATIVEAI", "APP-WORK EXTRACTMAIL", {"type": "GenerativeAI", "service_name": "ExtractMail", "genai": {
            "model_id": "azure/openai/gpt-x/2025-01-01", "provider": "azure", "model_name": "gpt-x", "model_parameters": {"temperature": "0.2"},
            "user_prompt": "emailfield", "response_fields": ["Reference", "Amount"], "response_entity": "Single"}}),
    ]
    act = item("RULE-OBJ-ACTIVITY", "APP-WORK NOTIFY", {"class": "App-Work", "calls": [
        {"step": 1, "kind": "email", "activity": "SendSimpleEmail", "params": {
            "EmailAccount": "Support", "To": "Param.Email", "Subject": "\"Your order\"", "CorrName": "OrderMail"}}]})
    corr = item("RULE-OBJ-CORR", "APP-WORK ORDERMAIL!EMAIL", {"stream_name": "OrderMail"},
                {"pySourceStream": '<p>Thank you, order <pega:reference name=".OrderId" /> is on its way.</p>'})
    acct = item("DATA-EMAILACCOUNT", "SUPPORT!NOTIFY", {"account_name": "Support", "address": "support@example.com",
                                                        "send": {"protocol": "smtp", "host": HOST, "port": str(SMTP_PORT)}})
    profs = [item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "CUSTBASIC", {}, {"pyAuthenticationType": "Basic"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "TOK", {}, {"pyType": "Bearer"})]
    return {"connectors": conns, "integration_activities": [act], "correspondence": [corr], "email_accounts": [acct],
            "auth_profiles": profs}


# ------------------------------------------------------------------------------------------------ BPMN per task
def single_process(task, pid, after_script=None, payload=None):
    """A process start -> <the generated service task, verbatim> [-> script task in the same transaction] -> end."""
    t = copy.deepcopy(task)
    for ch in [x for x in t if x.tag in (B + "incoming", B + "outgoing")]:
        t.remove(ch)
    if payload is not None:
        io = t.find(".//" + CAM + "connector/" + CAM + "inputOutput")
        ET.SubElement(io, CAM + "inputParameter", {"name": "payload"}).text = payload
    defs = ET.Element(B + "definitions", {"targetNamespace": "http://bpmn.io/schema/bpmn"})
    proc = ET.SubElement(defs, B + "process", {"id": pid, "isExecutable": "true", CAM + "historyTimeToLive": "P1D"})
    nodes = [ET.Element(B + "startEvent", {"id": "S"}), t]
    if after_script:
        st = ET.Element(B + "scriptTask", {"id": "AfterCall", "scriptFormat": "groovy"})
        nodes.append(st)
    nodes.append(ET.Element(B + "endEvent", {"id": "E"}))
    for i, n in enumerate(nodes):
        if i:
            ET.SubElement(n, B + "incoming").text = "F%d" % i
        if i < len(nodes) - 1:
            ET.SubElement(n, B + "outgoing").text = "F%d" % (i + 1)
        if n.get("id") == "AfterCall":
            ET.SubElement(n, B + "script").text = after_script  # after incoming/outgoing (schema order)
        proc.append(n)
    for i in range(1, len(nodes)):
        ET.SubElement(proc, B + "sequenceFlow", {"id": "F%d" % i, "sourceRef": nodes[i - 1].get("id"), "targetRef": nodes[i].get("id")})
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(defs, encoding="unicode")


# ------------------------------------------------------------------------------------------------ main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--api", default="http://localhost:8092/engine-rest")
    ap.add_argument("--c7run-dir", help="Camunda Run 7.24 folder (start.bat): copied, extended with the mail jars and started by the test")
    ap.add_argument("--mail-lib", help="folder (searched recursively) with camunda-bpm-mail-core, jakarta.mail-api 2.1 and angus-mail 2 jars "
                                       "(default: ~/.m2/repository)")
    ap.add_argument("--out-dir", help="where the mapper output and the engine copy go (default: a temp folder)")
    ap.add_argument("--keep", action="store_true", help="keep the work folder")
    ap.add_argument("--timeout", type=int, default=300, help="seconds to wait for the retry cycles")
    a = ap.parse_args(argv)
    base = a.api.rstrip("/")
    api = make_api(base)
    work = os.path.abspath(a.out_dir) if a.out_dir else tempfile.mkdtemp(prefix="c7-connector-test-")
    os.makedirs(work, exist_ok=True)
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg, flush=True)
        if not cond:
            fails.append(msg)

    # ---- map
    ex = os.path.join(work, "extract.json")
    json.dump({"categories": extract()}, open(ex, "w", encoding="utf-8"))
    out = os.path.join(work, "out")
    if mapper.main([ex, "--out-dir", out]) != 0:
        print("error: the mapper failed", file=sys.stderr)
        return 3
    mapping = json.load(open(os.path.join(out, "c7-connector-mapping.json"), encoding="utf-8"))
    bpmn_path = os.path.join(out, "connectors-c7.bpmn")
    bpmn_xml = open(bpmn_path, encoding="utf-8").read()
    root = ET.fromstring(bpmn_xml.split("\n", 1)[1])
    tasks = {el.get("id"): el for el in root.iter(B + "serviceTask")}
    eid = lambda suffix: next(i["element_id"] for i in mapping["items"] if i["pega"]["name"].endswith(suffix))
    mail_cfg = os.path.abspath(os.path.join(out, mapping["summary"]["mail_configs"]["SUPPORT"]["file"])).replace("\\", "/")
    envs = {n: "live-" + n.lower() for n in mapping["summary"]["environment_variables"] if re.fullmatch(r"[A-Z0-9_]+", n)}
    envs["GENAI_AZUREOPENAI_ENDPOINT"] = "http://%s:%d" % (HOST, HTTP_PORT)
    need_env = {"MAIL_CONFIG": mail_cfg, **envs}

    # ---- stubs
    http_rec, soap_rec = Recorder(), Recorder()
    servers = []
    for port, rec, routes in ((HTTP_PORT, http_rec, http_routes), (SOAP_PORT, soap_rec, soap_routes)):
        s = QuietServer((HOST, port), _handler(rec, routes))
        s.daemon_threads = True
        threading.Thread(target=s.serve_forever, daemon=True).start()
        servers.append(s)
    smtp = SmtpStub(SMTP_PORT)
    smtp.start()

    # ---- engine
    proc = None
    created = []

    def cleanup():
        for d in created:
            api("DELETE", "/deployment/%s?cascade=true&skipCustomListeners=true" % d, timeout=120)
        if proc:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
            try:
                proc.wait(60)
            except subprocess.TimeoutExpired:
                pass
        for s in servers:
            s.shutdown()
        smtp.sock.close()
        if not a.keep and not a.out_dir:
            time.sleep(2)
            shutil.rmtree(work, ignore_errors=True)

    try:
        if a.c7run_dir:
            jars = find_mail_jars(a.mail_lib)
            if not jars:
                print("error: connectors-all / camunda-bpm-mail-core / jakarta.mail-api 2.1 / angus-mail jars not found (use --mail-lib)", file=sys.stderr)
                return 3
            run = os.path.join(work, "run")
            shutil.copytree(a.c7run_dir, run, ignore=shutil.ignore_patterns("camunda-h2-default"))
            ul = os.path.join(run, "configuration", "userlib")
            for g in glob.glob(os.path.join(ul, "groovy-*.jar")):  # Run's Groovy 4.0.22 cannot read Java 25 class files (major 69)
                os.remove(g)
            for j in jars.values():
                shutil.copy(j, ul)
            port = urllib.parse.urlparse(base).port or 8080
            env = dict(os.environ, SERVER_PORT=str(port), SPRING_DATASOURCE_URL="jdbc:h2:mem:connectors;DB_CLOSE_ON_EXIT=FALSE", **need_env)
            proc = subprocess.Popen(["cmd", "/c", os.path.join(run, "start.bat"), "--rest"], cwd=run, env=env,
                                    stdout=open(os.path.join(work, "engine.log"), "w"), stderr=subprocess.STDOUT)
        else:
            print("using the engine at %s; it must run with these environment variables (and the mail jars on its classpath):" % a.api)
            for k, v in sorted(need_env.items()):
                print("  %s=%s" % (k, v))
        end = time.time() + 240
        while time.time() < end and api("GET", "/version")[0] != 200:
            time.sleep(1)
        st, v = api("GET", "/version")
        if st != 200:
            print("error: no Camunda 7 engine REST API at %s (see %s)" % (a.api, os.path.join(work, "engine.log")), file=sys.stderr)
            return 3
        print("engine %s, work folder %s" % (v.get("version"), work), file=sys.stderr)
        return run_tests(a, api, base, expect, fails, mapping, bpmn_xml, tasks, eid, envs, http_rec, soap_rec, smtp, created, work)
    finally:
        cleanup()


def run_tests(a, api, api_base, expect, fails, mapping, bpmn_xml, tasks, eid, envs, http_rec, soap_rec, smtp, created, work):
    suffix = uuid.uuid4().hex[:6]

    # ---- mapping facts the test relies on
    def cycle_of(task_id):
        el = tasks[task_id].find(".//" + CAM + "failedJobRetryTimeCycle")
        return el.text if el is not None else None
    cyc = cycle_of(eid("FAILING"))
    m = re.fullmatch(r"R(\d+)/PT(\d+)S", cyc or "")
    expect(bool(m) and all(cycle_of(i) == cyc for i in tasks if tasks[i].get(CAM + "type") != "external"),
           "mapping: every connector task is asyncBefore with failedJobRetryTimeCycle %s" % cyc)
    attempts, interval = int(m.group(1)), int(m.group(2))

    # ---- deploy the generated file as it is
    st, res = deploy(api, "connectors-c7-%s.bpmn" % suffix, bpmn_xml)
    expect(st == 200, "deploy: the generated connectors-c7.bpmn deploys on the engine" + ("" if st == 200 else " " + json.dumps(res)[:600]))
    if st != 200:
        return 1
    created.append(res["id"])
    st, defs = api("GET", "/process-definition?deploymentId=%s" % res["id"])
    expect(st == 200 and [d["key"] for d in defs] == ["Pega_Connectors_Migrated_C7"] and defs[0]["suspended"] is False,
           "deploy: process definition Pega_Connectors_Migrated_C7 is registered")

    # ---- one process per generated task (task XML copied verbatim from the generated file)
    envelope = ('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getQuote><symbol>${symbol}'
                '</symbol></getQuote></soap:Body></soap:Envelope>')
    marker = os.path.join(work, "rolled-back-once.marker").replace("\\", "/")
    ledger_body = '{"entry":"debit","amount":5}'
    order_body = '{"item":"widget","qty":2}'
    cases = {  # name -> (element id, variables, process builder kwargs)
        "customer": (eid("GETCUSTOMER"), {"customerId": "C 42", "orderId": "O-7", "TraceId": "t1", "lang": "en&de"}, {}),
        "order": (eid("CREATEORDER"), {"createOrderRequest": order_body}, {}),
        "notfound": (eid("NOTFOUND"), {}, {}),
        "failing": (eid("FAILING"), {}, {}),
        "slow": (eid("SLOW"), {}, {}),
        "soap": (eid("GETQUOTE"), {"symbol": "ACME"}, {"payload": envelope}),
        "email": (eid("SendSimpleEmail(OrderMail)"), {"Email": "buyer@example.com", "OrderId": "ORD-7"}, {}),
        "genai": (eid("EXTRACTMAIL"), {"emailfield": "Invoice R-1 over 12.5 EUR"}, {}),
        "rollback": (eid("LEDGER"), {"ledgerRequest": ledger_body, "markerFile": marker},
                     {"after_script": "def f = new File(execution.getVariable('markerFile'))\n"
                                      "if (!f.exists()) { f.createNewFile(); throw new RuntimeException('simulated failure after the call') }"}),
    }
    inst = {}
    for name, (tid, variables, kw) in cases.items():
        pid = "Case_%s_%s" % (name, suffix)
        st, res = deploy(api, pid + ".bpmn", single_process(tasks[tid], pid, **kw))
        if st != 200:
            expect(False, "deploy: process for %s failed: %s" % (name, json.dumps(res)[:800]))
            return 1
        created.append(res["id"])
    t_start = time.time()
    for name, (tid, variables, kw) in cases.items():
        pid = "Case_%s_%s" % (name, suffix)
        st, res = api("POST", "/process-definition/key/%s/start" % pid, {"variables": {k: {"value": v} for k, v in variables.items()}})
        if st != 200:
            expect(False, "start: %s: %s" % (name, json.dumps(res)[:800]))
            return 1
        inst[name] = res["id"]
    print("started %d processes; waiting for completion / incidents (retry cycle %s: about %d s)" % (
        len(inst), cyc, interval * (attempts - 1)), file=sys.stderr)

    def state(pi):
        st, r = api("GET", "/history/process-instance/%s" % pi)
        st2, inc = api("GET", "/incident?processInstanceId=%s" % pi)
        return (r.get("state") if st == 200 else None), (inc if st2 == 200 else [])
    failing = ("notfound", "failing", "slow")
    end = time.time() + a.timeout
    while time.time() < end:
        done = True
        for name, pi in inst.items():
            s, inc = state(pi)
            if not ((name in failing and inc) or (name not in failing and s == "COMPLETED")):
                done = False
        if done:
            break
        time.sleep(2)

    def variables(pi):
        st, r = api("GET", "/history/variable-instance?processInstanceId=%s&deserializeValues=false" % pi)
        return {v["name"]: v["value"] for v in (r if st == 200 else [])}

    # ---- success: REST GET with basic authentication from the environment, URL encoding, headers, outputs
    s, _ = state(inst["customer"])
    rq = http_rec.where("/customers/")
    r = rq[0] if rq else {"path": "", "headers": {}, "body": "", "method": ""}
    expect(s == "COMPLETED" and len(rq) == 1, "rest GET: process completed with exactly one request (%s, %d requests)" % (s, len(rq)))
    expect(r["method"] == "GET" and r["path"] == "/customers/C%2042/orders/O-7?expand=all&lang=en%26de",
           "rest GET: method and URL - path value percent-encoded, query string URL-encoded (%s %s)" % (r["method"], r["path"]))
    want = "Basic " + base64.b64encode(("%s:%s" % (envs["CUSTBASIC_USERNAME"], envs["CUSTBASIC_PASSWORD"])).encode()).decode()
    expect(r["headers"].get("authorization") == want,
           "rest GET: Authorization header built from the environment variables CUSTBASIC_USERNAME / CUSTBASIC_PASSWORD")
    expect(r["headers"].get("x-trace") == "t1" and r["headers"].get("accept") == "application/json",
           "rest GET: constant header Accept and the process-variable header X-Trace on the wire")
    v = variables(inst["customer"])
    expect(v.get("getCustomerStatus") == 200 and json.loads(v.get("getCustomerResponse") or "{}").get("customer") == "C 42",
           "rest GET: outputs getCustomerStatus=200 and getCustomerResponse=<body> as mapped")

    # ---- success: REST POST with bearer token and JSON body
    s, _ = state(inst["order"])
    rq = http_rec.where("/orders")
    r = rq[0] if rq else {"path": "", "headers": {}, "body": "", "method": ""}
    expect(s == "COMPLETED" and len(rq) == 1 and r["method"] == "POST", "rest POST: process completed, one POST /orders")
    expect(r["headers"].get("authorization") == "Bearer " + envs["TOK_TOKEN"], "rest POST: Authorization Bearer from environment variable TOK_TOKEN")
    expect(r["body"] == order_body and r["headers"].get("content-type", "").startswith("application/json"),
           "rest POST: body is the process variable createOrderRequest, Content-Type application/json")
    v = variables(inst["order"])
    expect(v.get("createOrderStatus") == 200 and json.loads(v.get("createOrderResponse") or "{}").get("id") == "ord-1",
           "rest POST: outputs createOrderStatus / createOrderResponse as mapped")

    # ---- success: SOAP
    s, _ = state(inst["soap"])
    rq = soap_rec.where("/ws")
    r = rq[0] if rq else {"path": "", "headers": {}, "body": "", "method": ""}
    expect(s == "COMPLETED" and len(rq) == 1 and r["method"] == "POST" and r["headers"].get("soapaction") == "urn:getQuote",
           "soap: POST with SOAPAction urn:getQuote (soapAction check in the stub passed)")
    expect(r["headers"].get("content-type", "").startswith("text/xml") and "<symbol>ACME</symbol>" in r["body"] and "Envelope" in r["body"],
           "soap: Content-Type text/xml and the envelope with ${symbol} filled in")
    v = variables(inst["soap"])
    expect(v.get("quoteStatus") == 200 and "<price>42.5</price>" in (v.get("quoteResponse") or ""), "soap: outputs quoteStatus / quoteResponse as mapped (%s)" % {k: str(x)[:80] for k, x in v.items()})

    # ---- success: GenAI to an OpenAI-style endpoint
    s, _ = state(inst["genai"])
    rq = http_rec.where("/openai/")
    r = rq[0] if rq else {"path": "", "headers": {}, "body": "", "method": ""}
    body = json.loads(r["body"] or "{}")
    expect(s == "COMPLETED" and len(rq) == 1 and r["method"] == "POST" and r["path"] == "/openai/v1/chat/completions",
           "genai: POST /openai/v1/chat/completions on the endpoint from GENAI_AZUREOPENAI_ENDPOINT")
    expect(r["headers"].get("api-key") == envs["GENAI_AZUREOPENAI_API_KEY"], "genai: api-key header from environment variable GENAI_AZUREOPENAI_API_KEY")
    msgs = body.get("messages") or [{}, {}]
    expect(body.get("model") == "gpt-x" and body.get("temperature") == 0.2 and msgs[-1].get("content") == "Invoice R-1 over 12.5 EUR"
           and body.get("response_format", {}).get("json_schema", {}).get("strict") is True,
           "genai: request has model, temperature, the user prompt from process variable emailfield and the strict JSON schema")
    v = variables(inst["genai"])
    expect(v.get("Reference") == "R-1" and v.get("Amount") == "12.5" and json.loads(v.get("extractMailAnswer") or "{}").get("Reference") == "R-1",
           "genai: outputs extractMailAnswer and one variable per response field (Reference, Amount) as mapped")

    # ---- success: e-mail
    s, _ = state(inst["email"])
    with smtp.lock:
        msgs = list(smtp.messages)
    mm = msgs[0] if msgs else None
    expect(s == "COMPLETED" and len(msgs) == 1, "email: process completed, the SMTP stub received exactly one message (%d)" % len(msgs))
    if mm:
        html = mm["msg"].get_body(preferencelist=("html", "plain"))
        text = html.get_content() if html else ""
        expect(mm["from"] == "support@example.com" and mm["to"] == ["buyer@example.com"] and mm["msg"]["Subject"] == "Your order",
               "email: from support@example.com, to buyer@example.com (${Email}), subject 'Your order' (%s %s %r)" % (mm["from"], mm["to"], mm["msg"]["Subject"]))
        expect("order ORD-7 is on its way" in text and "<p>" in text, "email: html body from the correspondence with .OrderId filled in")
    else:
        expect(False, "email: message content")

    # ---- failures: 4xx / 5xx / timeout -> retries as the mapper wrote them, then an incident
    why = {"notfound": ("/notfound", r"404"), "failing": ("/fail500", r"500"), "slow": ("/slow", r"(?i)time(d)? ?out|SocketTimeout")}
    for name, (path, rx) in why.items():
        s, inc = state(inst[name])
        reqs = http_rec.where(path)
        ts = [r["ts"] for r in reqs]
        gaps = [round(b - a_, 1) for a_, b in zip(ts, ts[1:])]
        st, logs = api("GET", "/history/job-log?processInstanceId=%s&failureLog=true&sortBy=timestamp&sortOrder=asc" % inst[name])
        left = [l["jobRetries"] for l in (logs if st == 200 else [])]  # retries counter of the job at each failed attempt
        print("      %s: attempts=%d gaps_s=%s retries_left_after_each=%s" % (name, len(reqs), gaps, left))
        expect(len(reqs) == attempts, "%s: %d attempts in total, as in %s (stub saw %d requests)" % (name, attempts, cyc, len(reqs)))
        expect(len(gaps) == attempts - 1 and all(g >= interval - 0.3 for g in gaps) and all(g <= interval * 3 for g in gaps),
               "%s: gaps between attempts >= %d s (the interval) and not the 5 minute default (%s)" % (name, interval, gaps))
        expect(left == list(range(attempts, 0, -1)), "%s: the job's retries counter at the failed attempts is %s (job log)" % (name, list(range(attempts, 0, -1))))
        i0 = inc[0] if inc else {}
        expect(len(inc) == 1 and i0.get("incidentType") == "failedJob" and i0.get("activityId") == cases[name][0] and s == "ACTIVE",
               "%s: after the retries an incident (failedJob) on %s; the process is stopped there" % (name, cases[name][0]))
        detail = ""
        if name == "slow" and logs:  # no HTTP status exists for a cut-off request: the cause is in the stack trace
            st3, tr = api("GET", "/history/job-log/%s/stacktrace" % logs[-1]["id"])
            detail = tr if isinstance(tr, str) else json.dumps(tr)
            try:
                with urllib.request.urlopen(urllib.request.Request(api_base + "/history/job-log/%s/stacktrace" % logs[-1]["id"]), timeout=30) as rr:
                    detail = rr.read().decode("utf-8", "replace")
            except Exception:
                pass
        expect(bool(re.search(rx, (i0.get("incidentMessage") or "") + detail)), "%s: incident names the cause (%s)" % (name, (i0.get("incidentMessage") or "")[:110]))
        v = variables(inst[name])
        expect(not any(k.endswith(("Status", "Response")) for k in v), "%s: no output variable was set by the failed call" % name)
    slow = http_rec.where("/slow")
    expect(len(slow) == attempts and SLOW_SECONDS > 1, "timeout: the stub answers after %.0f s, the mapped request-config response-timeout is 1 s" % SLOW_SECONDS)

    # ---- at-least-once: a failure after the call rolls the transaction back, the retry repeats the call
    s, inc = state(inst["rollback"])
    rq = http_rec.where("/ledger")
    st, logs = api("GET", "/history/job-log?processInstanceId=%s&failureLog=true" % inst["rollback"])
    gap = rq[1]["ts"] - rq[0]["ts"] if len(rq) >= 2 else None
    expect(s == "COMPLETED" and not inc, "rollback: the process completes on the retry (%s)" % s)
    expect(len(rq) == 2 and rq[0]["body"] == rq[1]["body"] == ledger_body and len(logs if st == 200 else []) == 1,
           "rollback: AT-LEAST-ONCE - the POST /ledger reached the remote system %d times (the first call's effect is not undone by the "
           "rollback; 1 failed attempt in the job log)" % len(rq))
    expect(gap is not None and gap >= interval - 0.3, "rollback: the repeated call came after the retry interval (%.1f s)" % (gap or -1))
    print("      NOTE at-least-once: the connector call is not part of the engine transaction. A failure after it (here a script task) "
          "rolls the job back and the retry sends the same request again. The remote side must be idempotent or deduplicate "
          "(e.g. an idempotency-key header built from the process instance id).")

    # ---- credential values must not be in the generated BPMN
    expect(not any(val in bpmn_xml for k, val in envs.items() if not k.endswith("_ENDPOINT")), "mapping: no credential value is written into connectors-c7.bpmn")
    print("finished in %d s" % (time.time() - t_start))
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
