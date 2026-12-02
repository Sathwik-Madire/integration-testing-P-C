#!/usr/bin/env python3
"""Acceptance test of skills/pega-service-email-to-springboot on a real Camunda 8 Run 8.9 and a real IMAP/SMTP server (GreenMail).

Uses the parser output of a RAP with a Service-Email rule (--extract; default: a synthetic one shaped like a real export), then:
  service_email_spec.py -> gen_springboot_email.py -> the service activity is implemented (the part written by hand) ->
  mvn verify (compiles on Spring Boot 4 + the Camunda 8.9 starter, runs the generated GreenMail tests) -> java -jar, with the
  mailbox settings pointed at GreenMail -> real mails sent over SMTP:
    a mail with an attachment: read over IMAP, process run on c8run with the mapped variables, reply sent to the sender,
      original deleted from the mailbox (keep messages on server = false), attachment saved,
    a mail whose activity fails: no reply, stays on the server and is not retried forever,
    an automatic mail (Auto-Submitted): processed, but no reply.

Usage: c8run_springboot_email_test.py [--c8run http://localhost:8080] [--extract parsed/integration-extract.json] [--keep DIR]
       (c8run must be running; Maven and Java 17+; downloads greenmail-standalone from Maven Central once)    Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import email.utils
import imaplib
import json
import os
import re
import shutil
import smtplib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-email-to-springboot", "scripts"))
GREENMAIL = "2.1.16"


def synthetic_extract():
    pkg, cls, meth = "ShopPkg", "Shop-Work-Order", "Create"
    param = lambda n, k: {"pyDesc": n, "pyParameterName": n, "pyMapTo": "Clipboard", "pyMapToKey": k, "pxObjClass": "Embed-InterfaceParameter"}
    svc = {"key": "RULE-SERVICE-EMAIL SHOPPKG SHOP-WORK-ORDER!CREATE #20261201T000000.000 GMT", "class": "RULE-SERVICE-EMAIL", "name": "SHOPPKG SHOP-WORK-ORDER!CREATE",
           "ruleset": "Shop", "summary": {}, "properties": {
               "pyRuleName": "Create", "pyCusPackage": pkg, "pyCusClass": cls, "pyCusMethod": meth, "pyServiceActivity": "CreateOrderFromEmail",
               "pyServiceActivityParams": {"pyTempPlaceHolder": "TempPlaceHolder", "organization": "ShopCo"}, "pyPrimaryPageClass": cls, "pyExecutionMode": "sync",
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
           "properties": {"pyListenerName": "ShopListener", "pyAccountName": "shop", "pyFolderName": "INBOX", "pyLatency": "60", "pyMaxMessage": "50",
                          "pyMaxProcessingTime": "120", "pyConcurrentThreads": "2", "pyKeepMessagesOnServer": "false", "pyBlocked": "false",
                          "pyServicePackage": pkg, "pyServiceClass": cls, "pyMethod": meth, "pySSLProtocolVersion": "TLSv1.2"}}
    acc = {"key": "DATA-EMAILACCOUNT SHOP!NOTIFY", "class": "DATA-EMAILACCOUNT", "name": "SHOP!NOTIFY", "ruleset": None, "properties": {},
           "summary": {"account_name": "shop", "address": "inbox@example.test", "receive": {"protocol": "imap", "host": "imap.example.test", "port": "993",
                                                                                              "user": "inbox", "ssl": "true"},
                       "send": {"protocol": "smtp", "host": "smtp.example.test", "port": "587", "user": "inbox"}}}
    return {"categories": {"services": [svc], "listeners": [lst], "email_accounts": [acc], "service_packages": []}}


IMPLEMENTATION = '''String subject = String.valueOf(variables.get("pyInboundEmail_pySubject"));
        if (subject.contains("fail")) {
            throw new IllegalStateException("simulated failure of the activity");
        }
        return Map.of("OrderCreated", true, "replySubject", "Order created for: " + subject,
                "replyBody", "We received: " + variables.get("pyInboundEmail_pyBody") + " [" + variables.get("organization") + "]");'''


def run(cmd, cwd=None, timeout=900):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, shell=(os.name == "nt" and cmd[0] == "mvn"))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def mailbox_subjects(port, user):
    m = imaplib.IMAP4("127.0.0.1", port)
    m.login(user, "pw")
    m.select("INBOX")
    _, ids = m.search(None, "ALL")
    out = []
    for i in ids[0].split():
        _, d = m.fetch(i, "(RFC822.HEADER)")
        hdr = d[0][1].decode("utf-8", "replace")
        out.append(re.search(r"(?im)^Subject: (.*)$", hdr).group(1).strip())
    m.logout()
    return out


def fetch_body(port, user, subject):
    import email
    m = imaplib.IMAP4("127.0.0.1", port)
    m.login(user, "pw")
    m.select("INBOX")
    _, ids = m.search(None, "ALL")
    for i in ids[0].split():
        _, d = m.fetch(i, "(RFC822)")
        msg = email.message_from_bytes(d[0][1])
        if msg["Subject"] == subject:
            m.logout()
            return msg
    m.logout()
    return None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run", default="http://localhost:8080")
    ap.add_argument("--extract")
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    try:
        urllib.request.urlopen(a.c8run + "/v2/topology", timeout=5).read()
    except OSError as e:
        print("error: Camunda not reachable at %s (%s)" % (a.c8run, e), file=sys.stderr)
        return 3
    jar = os.path.join(tempfile.gettempdir(), "greenmail-standalone-%s.jar" % GREENMAIL)
    if not os.path.exists(jar):
        urllib.request.urlretrieve("https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/%s/greenmail-standalone-%s.jar" % (GREENMAIL, GREENMAIL), jar)
    work = a.keep or tempfile.mkdtemp(prefix="springboot-email-")
    os.makedirs(work, exist_ok=True)
    ex, spec, proj = os.path.join(work, "extract.json"), os.path.join(work, "spec.json"), os.path.join(work, "project")
    if a.extract:
        shutil.copy(a.extract, ex)
    else:
        json.dump(synthetic_extract(), open(ex, "w"))
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)
    r = run([sys.executable, "-I", os.path.join(SK, "service_email_spec.py"), ex, "--out", spec])
    expect(r.returncode == 0, "spec: Service-Email rule, listener and account read from the parser output")
    s = json.load(open(spec))["services"][0]
    expect(s["listener"] and s["account"] and s["request"]["headers"] and s["request"]["body"], "spec: request mapping, listener and account present")
    r = run([sys.executable, "-I", os.path.join(SK, "gen_springboot_email.py"), spec, "--out-dir", proj])
    expect(r.returncode == 0, "generate: project written")
    wf = os.path.join(proj, "src", "main", "java", "com", "example", "pega", "worker", "EmailWorkers.java")
    t = open(wf, encoding="utf-8").read()
    t = re.sub(r'throw new UnsupportedOperationException\([^;]*;', IMPLEMENTATION.replace("\\", "\\\\"), t)
    open(wf, "w", encoding="utf-8").write(t)
    when_var = next(r["variable"] for r in s["responses"] if r["kind"] == "when")
    subj_var = next(h["variable"] for h in s["request"]["headers"] if h["source"] == "subject")
    body_var = s["request"]["body"]["variable"]
    t = open(wf, encoding="utf-8").read().replace("pyInboundEmail_pySubject", subj_var).replace("pyInboundEmail_pyBody", body_var).replace('"OrderCreated"', '"%s"' % when_var)
    param = next(iter(s["activity_params"]), None)
    if param:
        t = t.replace('variables.get("organization")', 'variables.get("%s")' % param)
    open(wf, "w", encoding="utf-8").write(t)
    r = run(["mvn", "-B", "-q", "verify"], cwd=proj)
    expect(r.returncode == 0, "maven verify: compiles on Spring Boot 4 + Camunda 8.9 starter; generated GreenMail tests pass")
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-1500:])
        return 1
    smtp_port, imap_port = free_port(), free_port()
    gm = subprocess.Popen(["java", "-Dgreenmail.setup.test.smtp", "-Dgreenmail.setup.test.imap", "-Dgreenmail.hostname=127.0.0.1",
                           "-Dgreenmail.users=inbox:pw@example.test,customer:pw@example.test", "-jar", jar],
                          stdout=open(os.path.join(work, "greenmail.log"), "w"), stderr=subprocess.STDOUT)
    app = None
    try:
        for _ in range(30):
            try:
                socket.create_connection(("127.0.0.1", 3025), 1).close()
                socket.create_connection(("127.0.0.1", 3143), 1).close()
                break
            except OSError:
                time.sleep(1)
        smtp_port, imap_port = 3025, 3143
        env = dict(os.environ, PEGA_EMAIL_HOST="127.0.0.1", PEGA_EMAIL_PORT=str(imap_port), PEGA_EMAIL_SSL="false", PEGA_EMAIL_USERNAME="inbox",
                   PEGA_EMAIL_PASSWORD="pw", PEGA_EMAIL_REPLY_FROM="inbox@example.test", PEGA_SMTP_HOST="127.0.0.1", PEGA_SMTP_PORT=str(smtp_port),
                   PEGA_SMTP_AUTH="false", PEGA_SMTP_STARTTLS="false", PEGA_SMTP_USERNAME="", PEGA_EMAIL_LATENCY="PT2S",
                   PEGA_EMAIL_PROCESS_TIMEOUT="PT6S", CAMUNDA_REST_ADDRESS=a.c8run)
        log = open(os.path.join(work, "app.log"), "w")
        app = subprocess.Popen(["java", "-jar", os.path.join(proj, "target", "pega-service-email-0.1.0.jar")], cwd=proj, env=env, stdout=log, stderr=subprocess.STDOUT)
        time.sleep(12)
        expect(app.poll() is None, "app: started and stays running (Spring Boot 4, process definition deployed to c8run)")
        if app.poll() is not None:
            print(open(os.path.join(work, "app.log")).read()[-3000:])
            return 1

        def send(subject, body, attach=None, headers=None):
            m = EmailMessage()
            m["From"], m["To"], m["Subject"] = "customer@example.test", "inbox@example.test", subject
            m["Message-ID"] = email.utils.make_msgid(domain="example.test")  # real mail always has one; In-Reply-To needs it
            for k, v in (headers or {}).items():
                m[k] = v
            m.set_content(body)
            if attach:
                m.add_attachment(attach[1], maintype="application", subtype="octet-stream", filename=attach[0])
            with smtplib.SMTP("127.0.0.1", smtp_port) as c:
                c.send_message(m)

        def wait(cond, timeout=30):
            end = time.time() + timeout
            while time.time() < end:
                if cond():
                    return True
                time.sleep(1)
            return False
        send("Order 1001", "Please create my order", ("spec.txt", b"attachment-content"))
        expect(wait(lambda: "Order created for: Order 1001" in mailbox_subjects(imap_port, "customer")), "mail 1: the process ran and the reply reached the sender")
        reply = fetch_body(imap_port, "customer", "Order created for: Order 1001")
        body = reply.get_payload(decode=True).decode() if reply and not reply.is_multipart() else (reply.get_body().get_content() if reply else "")
        expect("We received: Please create my order" in body and (not param or s["activity_params"][param] in body),
               "mail 1: the body reached the activity and its constant parameter (%r)" % body.strip()[:70])
        expect(reply is not None and reply["In-Reply-To"] and reply["Auto-Submitted"], "mail 1: reply carries In-Reply-To and Auto-Submitted")
        expect(mailbox_subjects(imap_port, "inbox") == [], "mail 1: original deleted from the mailbox (keep messages on server = false)")
        st, res = 0, {}
        try:
            req = urllib.request.Request(a.c8run + "/v2/process-instances/search", data=json.dumps({"filter": {"processDefinitionId": "PegaEmail_%s_%s_%s" % (
                re.sub(r"[^A-Za-z0-9_]", "_", s["package"]), re.sub(r"[^A-Za-z0-9_]", "_", s["class"]), s["method"])}}).encode(),
                headers={"Content-Type": "application/json"}, method="POST")
            res = json.loads(urllib.request.urlopen(req, timeout=10).read())
        except OSError:
            pass
        expect(res.get("page", {}).get("totalItems", 0) >= 1, "mail 1: a process instance of the service activity exists on c8run")
        att = [os.path.join(dp, f) for dp, _, fs in os.walk(os.path.join(proj, "attachments")) for f in fs] if os.path.isdir(os.path.join(proj, "attachments")) else []
        expect(any(p.endswith("spec.txt") and open(p, "rb").read() == b"attachment-content" for p in att), "mail 1: the attachment was saved to disk")
        send("This will fail", "x")
        time.sleep(14)
        expect("Order created for: This will fail" not in mailbox_subjects(imap_port, "customer"), "mail 2: a failing activity sends no success reply")
        expect("This will fail" in mailbox_subjects(imap_port, "inbox"), "mail 2: the message stays on the server (not deleted)")
        before = mailbox_subjects(imap_port, "inbox").count("This will fail")
        time.sleep(6)
        expect(mailbox_subjects(imap_port, "inbox").count("This will fail") == before and "Order created for: This will fail" not in mailbox_subjects(imap_port, "customer"),
               "mail 2: it is not retried forever (marked read)")
        send("Auto order 3", "robot", headers={"Auto-Submitted": "auto-replied"})
        time.sleep(8)
        expect("Order created for: Auto order 3" not in mailbox_subjects(imap_port, "customer"), "mail 3: an automatic message gets no reply")
        expect("Auto order 3" not in mailbox_subjects(imap_port, "inbox"), "mail 3: it was still processed and deleted")
    finally:
        for p in (app, gm):
            if p is not None:
                p.terminate()
                try:
                    p.wait(15)
                except subprocess.TimeoutExpired:
                    p.kill()
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    print("RESULT: " + ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
