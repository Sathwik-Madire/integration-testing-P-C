#!/usr/bin/env python3
"""Acceptance test of skills/c7_24/pega-service-email-to-springboot-c7-24 on a real Camunda Run 7.24 and a real IMAP/SMTP server (GreenMail).

Synthetic Service-Email rule, Email Listener and Email Account built from the documented Pega fields (no real archive), then:
  c7_24_service_email_spec.py -> c7_24_gen_springboot_email.py --activities (the service activity is CONVERTED, not hand written) ->
  mvn package (compiles on Spring Boot 3.5, runs the generated GreenMail unit tests) -> deploy the BPMN to Camunda Run ->
  java -jar with the mailbox pointed at GreenMail -> real mails over SMTP / IMAP APPEND:
    A  three mails arrive: three instances start, the converted activity runs in the external task handler (worker), each mail once, mails deleted
    B  a mail delivered twice (same Message-ID), and again later: one instance
    C  malformed mail (no sender, broken MIME): moved to the error folder, the good mail next to it is processed
    D  the engine is stopped while mails arrive: they stay in the mailbox; after the engine is back (deployments redone: in-memory
       database) every mail is processed exactly once
    E  a Blocked listener: a second generated project does not read the mailbox and starts nothing

Usage: c7_24_springboot_email_test.py [--c7run-dir DIR] [--port 8096] [--imap-port 18098] [--smtp-port 18097] [--keep DIR]
       (Maven, Java 17+, network to Maven Central once for the GreenMail jar; starts and stops Camunda Run itself)
Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import email.utils
import imaplib
import json
import os
import shutil
import smtplib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-email-to-springboot-c7-24", "scripts"))
GREENMAIL = "2.1.16"
RUN_DIR = "C:/Program Files/camunda/camunda-bpm-run-7.24.0"
PROCESS_KEY = "PegaEmail_OrdersPkg_Orders_Work_Order_Create"


def synthetic_extract(blocked=False):
    """A Rule-Service-Email, its Email Listener and Email Account (documented fields), plus the converted-able service activity."""
    pkg, cls, meth = "OrdersPkg", "Orders-Work-Order", "Create"
    param = lambda n, k: {"pyDesc": n, "pyParameterName": n, "pyMapTo": "Clipboard", "pyMapToKey": k, "pxObjClass": "Embed-InterfaceParameter"}
    svc = {"key": "RULE-SERVICE-EMAIL ORDERSPKG ORDERS-WORK-ORDER!CREATE #20261201T000000.000 GMT", "class": "RULE-SERVICE-EMAIL",
           "name": "ORDERSPKG ORDERS-WORK-ORDER!CREATE", "ruleset": "Orders", "summary": {}, "properties": {
               "pyRuleName": "Create", "pyCusPackage": pkg, "pyCusClass": cls, "pyCusMethod": meth, "pyServiceActivity": "CreateOrderFromEmail",
               "pyServiceActivityParams": {"pyTempPlaceHolder": "TempPlaceHolder", "organization": "OrdersCo"}, "pyPrimaryPageClass": cls,
               "pyExecutionMode": "sync",
               "pyRequestHeaders": [param("To", ".pyInboundEmail.pyTo"), param("From", ".EmailId"), param("Subject", ".pyInboundEmail.pySubject"),
                                    param("Date", ".pyInboundEmail.Date")],
               "pyRequestParameters": [{"pyDesc": "Email Body", "pyProcessingTextHTML": "inline", "pyMapTo": "Clipboard", "pyMapToKey": ".pyInboundEmail.pyBody",
                                        "pyDataType": "String", "pxObjClass": "Embed-InterfaceParameter"}],
               "pyResponseConditions": [
                   {"pyConditionKey": "OrderCreated", "pyConditionType": "when", "pyResponseType": "text", "pyResponseHeaders": [
                       {"pyParameterName": "subject", "pyMapFromKey": "EmailHeader", "pyMapFrom": "HTML Stream"}],
                    "pyResponseParameters": [{"pyMapFromKey": "EmailResponse", "pyMapFrom": "HTML Stream"}]},
                   {"pyConditionType": "default", "pyResponseType": "none", "pyResponseHeaders": [], "pyResponseParameters": []}]}}
    lst = {"key": "DATA-ADMIN-CONNECT-EMAILLISTENER L", "class": "DATA-ADMIN-CONNECT-EMAILLISTENER", "name": "L", "ruleset": None, "summary": {},
           "properties": {"pyListenerName": "OrdersListener", "pyAccountName": "orders", "pyFolderName": "INBOX", "pyLatency": "60", "pyMaxMessage": "50",
                          "pyMaxProcessingTime": "120", "pyConcurrentThreads": "2", "pyKeepMessagesOnServer": "false",
                          "pyBlocked": "true" if blocked else "false", "pyStartupOption": "Node startup",
                          "pyServicePackage": pkg, "pyServiceClass": cls, "pyMethod": meth, "pySSLProtocolVersion": "TLSv1.2"}}
    acc = {"key": "DATA-EMAILACCOUNT ORDERS!NOTIFY", "class": "DATA-EMAILACCOUNT", "name": "ORDERS!NOTIFY", "ruleset": None, "properties": {},
           "summary": {"account_name": "orders", "address": "inbox@example.test", "receive": {"protocol": "imap", "host": "imap.example.test", "port": "993",
                                                                                               "user": "inbox", "ssl": "true"},
                       "send": {"protocol": "smtp", "host": "smtp.example.test", "port": "587", "user": "inbox"}}}
    # the activity as the parser reports it (activity_logic summary): two Property-Set assignments
    act = {"name": "CreateOrderFromEmail", "class": cls, "ruleset": None, "type": None, "steps": [{
        "n": 1, "method": "Property-Set", "page": None, "description": None, "params": {},
        "assign": [[".status", "\"processed\""], [".label", "\"mail: \" + .pyInboundEmail.pySubject + \" [\" + Param.organization + \"]\""]],
        "pass_params": False, "when": None, "transition": None, "repeat": None, "java": None, "children": []}]}
    return {"categories": {"services": [svc], "listeners": [lst], "email_accounts": [acc], "service_packages": [],
                           "activity_logic": [{"name": "ORDERS-WORK-ORDER CREATEORDERFROMEMAIL", "summary": act}]}}


def run(cmd, cwd=None, timeout=1200):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def kill_tree(p):
    if p is not None and p.poll() is None:
        subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
        try:
            p.wait(30)
        except subprocess.TimeoutExpired:
            pass


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c7run-dir", default=RUN_DIR)
    ap.add_argument("--port", type=int, default=8096)
    ap.add_argument("--imap-port", type=int, default=18098)
    ap.add_argument("--smtp-port", type=int, default=18097)
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    base = "http://localhost:%d/engine-rest" % a.port
    if not os.path.isfile(os.path.join(a.c7run_dir, "start.bat")):
        print("error: no Camunda Run 7.24 at %s" % a.c7run_dir, file=sys.stderr)
        return 3
    jar = os.path.join(tempfile.gettempdir(), "greenmail-standalone-%s.jar" % GREENMAIL)
    if not os.path.exists(jar):
        urllib.request.urlretrieve("https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/%s/greenmail-standalone-%s.jar" % (GREENMAIL, GREENMAIL), jar)
    work = a.keep or tempfile.mkdtemp(prefix="c7-email-")
    os.makedirs(work, exist_ok=True)
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg, flush=True)
        if not cond:
            fails.append(msg)

    def api(method, path, body=None):
        req = urllib.request.Request(base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                t = r.read().decode()
                return r.status, (json.loads(t) if t else None)
        except urllib.error.HTTPError as e:
            return e.code, None
        except OSError:
            return 0, None

    def deploy(name, xml):
        b = "----pega" + uuid.uuid4().hex
        body = ("--%s\r\nContent-Disposition: form-data; name=\"deployment-name\"\r\n\r\n%s\r\n"
                "--%s\r\nContent-Disposition: form-data; name=\"data\"; filename=\"%s\"\r\nContent-Type: text/xml\r\n\r\n%s\r\n--%s--\r\n"
                % (b, name, b, name, xml, b)).encode("utf-8")
        req = urllib.request.Request(base + "/deployment/create", data=body, method="POST", headers={"Content-Type": "multipart/form-data; boundary=" + b})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code

    engine = {"p": None}

    def start_engine():
        env = dict(os.environ, SERVER_PORT=str(a.port), SPRING_DATASOURCE_URL="jdbc:h2:mem:svcmail;DB_CLOSE_ON_EXIT=FALSE")
        engine["p"] = subprocess.Popen(["cmd", "/c", os.path.join(a.c7run_dir, "start.bat"), "--rest"], cwd=a.c7run_dir, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        end = time.time() + 240
        while time.time() < end:
            if api("GET", "/version")[0] == 200:
                return True
            time.sleep(1)
        return False

    def stop_engine():
        kill_tree(engine["p"])
        engine["p"] = None
        time.sleep(3)

    def wait(cond, timeout=60, step=0.5):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(step)
        return False

    def instances():
        st, r = api("GET", "/history/process-instance?processDefinitionKey=%s&sortBy=startTime&sortOrder=asc" % PROCESS_KEY)
        return r or []

    def done():
        return [i for i in instances() if i.get("state") == "COMPLETED"]

    def label_of(inst):
        st, vs = api("GET", "/history/variable-instance?processInstanceId=%s" % inst["id"])
        return {v["name"]: v["value"] for v in (vs or [])}

    def imap():
        m = imaplib.IMAP4("127.0.0.1", a.imap_port)
        m.login("inbox", "pw")
        return m

    def folder_count(name="INBOX", unseen=False):
        m = imap()
        try:
            st, _ = m.select(name, readonly=True)
            if st != "OK":
                return -1
            _, ids = m.search(None, "UNSEEN" if unseen else "ALL")
            return len(ids[0].split())
        finally:
            m.logout()

    def send(subject, body, message_id=None):
        m = EmailMessage()
        m["From"], m["To"], m["Subject"] = "customer@example.test", "inbox@example.test", subject
        m["Message-ID"] = message_id or email.utils.make_msgid(domain="example.test")
        m.set_content(body)
        with smtplib.SMTP("127.0.0.1", a.smtp_port) as c:
            c.send_message(m)

    def append(raw):
        m = imap()
        try:
            m.append("INBOX", None, None, raw)
        finally:
            m.logout()

    procs = {"gm": None, "app": None}
    proj, proj2 = os.path.join(work, "project"), os.path.join(work, "project-blocked")
    try:
        # ------------------------------------------------------------ generate, build (unit tests run)
        ex, spec = os.path.join(work, "extract.json"), os.path.join(work, "spec.json")
        json.dump(synthetic_extract(), open(ex, "w"))
        r = run([sys.executable, "-I", os.path.join(SK, "c7_24_service_email_spec.py"), ex, "--out", spec])
        expect(r.returncode == 0, "spec: Service-Email rule, listener and account read from the parser output")
        r = run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_email.py"), spec, "--out-dir", proj, "--activities", ex])
        expect(r.returncode == 0, "generate: project with the converted activity written")
        b = run(["mvn", "-B", "-q", "package"], cwd=proj)
        expect(b.returncode == 0, "maven package: compiles on Spring Boot 3.5.5; the generated GreenMail unit tests pass"
               + ("" if b.returncode == 0 else "\n" + b.stdout[-3000:] + b.stderr[-1000:]))
        if b.returncode != 0:
            return 1
        app_jar = next(os.path.join(proj, "target", f) for f in os.listdir(os.path.join(proj, "target")) if f.endswith(".jar") and "original" not in f)
        xml = open(os.path.join(proj, "bpmn", PROCESS_KEY + ".bpmn"), encoding="utf-8").read()

        # ------------------------------------------------------------ engine, mailbox, app
        if not start_engine():
            print("error: Camunda Run did not come up on %d" % a.port, file=sys.stderr)
            return 3
        expect(deploy(PROCESS_KEY + ".bpmn", xml) == 200, "deploy: the generated BPMN (message start event, external task, historyTimeToLive) is accepted by Camunda 7.24")
        procs["gm"] = subprocess.Popen(
            ["java", "-Dgreenmail.smtp.port=%d" % a.smtp_port, "-Dgreenmail.imap.port=%d" % a.imap_port,
             "-Dgreenmail.hostname=127.0.0.1", "-Dgreenmail.users=inbox:pw@example.test", "-jar", jar],
            stdout=open(os.path.join(work, "greenmail.log"), "w"), stderr=subprocess.STDOUT)
        up = wait(lambda: all(_port_open(p) for p in (a.smtp_port, a.imap_port)), 60, 1)
        if not up:
            print("error: GreenMail did not open %d/%d" % (a.smtp_port, a.imap_port), file=sys.stderr)
            return 3
        env = dict(os.environ, PEGA_EMAIL_HOST="127.0.0.1", PEGA_EMAIL_PORT=str(a.imap_port), PEGA_EMAIL_SSL="false", PEGA_EMAIL_USERNAME="inbox",
                   PEGA_EMAIL_PASSWORD="pw", PEGA_EMAIL_LATENCY="PT2S", PEGA_EMAIL_RETRY_BACKOFF="PT1S,PT2S,PT4S", ENGINE_REST_URL=base)

        def start_app(jar_path, cwd):
            return subprocess.Popen(["java", "-jar", jar_path], cwd=cwd, env=env, stdout=open(os.path.join(work, "app-%s.log" % os.path.basename(cwd)), "a"),
                                    stderr=subprocess.STDOUT)
        procs["app"] = start_app(app_jar, proj)
        time.sleep(10)
        expect(procs["app"].poll() is None, "app: started and stays running (no web server: keep-alive)")
        if procs["app"].poll() is not None:
            print(open(os.path.join(work, "app-project.log")).read()[-3000:])
            return 1

        # ------------------------------------------------------------ A: arrival
        for i in (1, 2, 3):
            send("Order A%d" % i, "Please create order A%d" % i)
        expect(wait(lambda: len(done()) >= 3, 90), "A: three mails -> three process instances that run to the end (instances: %d)" % len(instances()))
        time.sleep(7)  # more polls: nothing must start twice
        inst = instances()
        keys = [i.get("businessKey") for i in inst]
        expect(len(inst) == 3 and len(set(keys)) == 3 and all(k and k.startswith("mail-") for k in keys),
               "A: each mail exactly once, business key derived from the Message-ID (%s)" % keys)
        labels = sorted(label_of(i).get("label") for i in done())
        expect(labels == ["mail: Order A%d [OrdersCo]" % i for i in (1, 2, 3)] and all(label_of(i).get("status") == "processed" for i in done()),
               "A: the converted activity ran in the external task handler (worker) with the mail's subject and its activity parameter %s" % labels)
        expect(folder_count() == 0, "A: the mails were deleted from the mailbox only after the engine accepted them (keep messages on server = false)")

        # ------------------------------------------------------------ B: duplicate
        dup = email.utils.make_msgid(domain="example.test")
        send("Order B", "delivered twice", dup)
        send("Order B", "delivered twice", dup)
        expect(wait(lambda: len(instances()) >= 4, 60) and wait(lambda: folder_count() == 0, 30), "B: the mail was started and both copies left the mailbox")
        time.sleep(6)
        expect(len(instances()) == 4, "B: a mail delivered twice (same Message-ID) -> one instance (instances: %d)" % len(instances()))
        send("Order B", "redelivered much later", dup)
        expect(wait(lambda: folder_count() == 0, 30), "B: the redelivery is acknowledged")
        expect(len(instances()) == 4, "B: and starts nothing (runtime + history duplicate check): instances %d" % len(instances()))

        # ------------------------------------------------------------ C: malformed
        append(b"Subject: no sender\r\nMessage-ID: <bad1@example.test>\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
        append(b"From: customer@example.test\r\nTo: inbox@example.test\r\nSubject: broken mime\r\nMessage-ID: <bad2@example.test>\r\n"
               b"Content-Type: multipart/mixed\r\n\r\nthere is no boundary here\r\n")
        send("Order C", "good mail next to the bad ones")
        expect(wait(lambda: len(instances()) >= 5, 60), "C: the good mail is processed although malformed mail is in the mailbox")
        expect(wait(lambda: folder_count("PegaErrors") == 2, 30), "C: both malformed mails were moved to the error folder (%d)" % folder_count("PegaErrors"))
        expect(folder_count() == 0 and len(instances()) == 5, "C: nothing malformed blocks the mailbox, nothing malformed started (instances: %d)" % len(instances()))

        # ------------------------------------------------------------ D: engine down
        stop_engine()
        for i in (1, 2, 3):
            send("Order D%d" % i, "arrives while the engine is down")
        time.sleep(12)  # several polls and backoffs
        expect(folder_count() == 3 and folder_count(unseen=True) == 3, "D: engine down -> all 3 mails stay unread in the mailbox, none lost")
        expect(procs["app"].poll() is None, "D: the app survives the engine being down")
        expect(start_engine(), "D: engine back")
        expect(deploy(PROCESS_KEY + ".bpmn", xml) == 200, "D: deployment redone (in-memory database lost it)")
        expect(wait(lambda: len(done()) >= 3, 120), "D: after the engine is back all 3 mails are processed (done: %d)" % len(done()))
        time.sleep(8)
        inst = instances()
        expect(len(inst) == 3 and len({i.get("businessKey") for i in inst}) == 3 and folder_count() == 0,
               "D: each exactly once (instances %d), mailbox empty" % len(inst))
        expect(sorted(label_of(i).get("label") for i in done()) == ["mail: Order D%d [OrdersCo]" % i for i in (1, 2, 3)], "D: the activity ran for each")

        # ------------------------------------------------------------ E: blocked listener
        kill_tree(procs["app"])
        procs["app"] = None
        json.dump(synthetic_extract(blocked=True), open(ex, "w"))
        run([sys.executable, "-I", os.path.join(SK, "c7_24_service_email_spec.py"), ex, "--out", spec])
        r = run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_email.py"), spec, "--out-dir", proj2, "--activities", ex])
        b = run(["mvn", "-B", "-q", "-DskipTests", "package"], cwd=proj2)
        expect(r.returncode == 0 and b.returncode == 0, "E: project of the Blocked listener generated and built")
        yml = open(os.path.join(proj2, "src", "main", "resources", "application.yml"), encoding="utf-8").read()
        expect("enabled: ${PEGA_EMAIL_ENABLED:false}" in yml, "E: blocked in Pega -> pega.email.enabled defaults to false")
        before = len(instances())
        send("Order E1", "blocked")
        send("Order E2", "blocked")
        jar2 = next(os.path.join(proj2, "target", f) for f in os.listdir(os.path.join(proj2, "target")) if f.endswith(".jar") and "original" not in f)
        procs["app"] = start_app(jar2, proj2)
        time.sleep(14)
        expect(procs["app"].poll() is None, "E: the blocked app runs")
        expect(len(instances()) == before and folder_count() == 2 and folder_count(unseen=True) == 2,
               "E: blocked listener -> nothing read, nothing started (instances %d, unread %d)" % (len(instances()), folder_count(unseen=True)))
    finally:
        kill_tree(procs["app"])
        kill_tree(procs["gm"])
        stop_engine()
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


def _port_open(port):
    try:
        socket.create_connection(("127.0.0.1", port), 1).close()
        return True
    except OSError:
        return False


if __name__ == "__main__":
    sys.exit(main())
