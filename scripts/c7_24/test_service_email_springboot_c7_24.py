#!/usr/bin/env python3
"""Unit tests of skills/c7_24/pega-service-email-to-springboot-c7-24 (c7_24_service_email_spec.py, c7_24_gen_springboot_email.py).
Synthetic rules only (documented Pega fields); no Maven and no Camunda (compiled and running behaviour: c7_24_springboot_email_test.py).

Usage: test_service_email_springboot_c7_24.py          Exit codes: 0 pass | 1 failure
"""
import copy
import filecmp
import json
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c7_24", "pega-service-email-to-springboot-c7-24"))
SK = os.path.join(SKILL, "scripts")
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c7_24_springboot_email_test as e2e  # noqa: E402  (its synthetic rule)
import c7_24_service_email_spec as spec  # noqa: E402

KEY = "PegaEmail_OrdersPkg_Orders_Work_Order_Create"
B = "src/main/java/com/example/pega/"


def cats():
    return copy.deepcopy(e2e.synthetic_extract()["categories"])


def one(c=None):
    c = c or cats()
    return spec.map_service(c["services"][0], c)


def test_spec_request_response_listener_account():
    s = one()
    assert (s["package"], s["class"], s["method"], s["activity"]) == ("OrdersPkg", "Orders-Work-Order", "Create", "CreateOrderFromEmail")
    assert s["activity_params"] == {"organization": "OrdersCo"}  # the empty placeholder is dropped
    assert [(x["source"], x["variable"]) for x in s["request"]["headers"]] == [
        ("to", "pyInboundEmail_pyTo"), ("from", "EmailId"), ("subject", "pyInboundEmail_pySubject"), ("date", "pyInboundEmail_Date")]
    assert s["request"]["body"]["variable"] == "pyInboundEmail_pyBody" and s["request"]["body"]["html_handling_stored"] == "inline"
    assert any("Handle HTML content" in n for n in s["notes"])
    assert [(r["kind"], r["condition_key"], r["message_type"]) for r in s["responses"]] == [("when", "OrderCreated", "text"), ("default", None, "none")]
    L = s["listener"]
    assert (L["folder"], L["latency_seconds"], L["max_messages"], L["max_processing_seconds"], L["threads"], L["keep_messages"], L["blocked"]) == \
        ("INBOX", 60, 50, 120, 2, False, False)
    assert s["account"]["receive"]["host"] == "imap.example.test" and s["account"]["address"] == "inbox@example.test"
    assert s["camunda"] == {"process_key": KEY, "message_name": "pega.email.OrdersPkg.Orders_Work_Order.Create", "topic": "pega.activity.CreateOrderFromEmail"}
    assert any("no reply is sent" in u for u in s["unresolved"]) and any("CreateOrderFromEmail" in u and "fails closed" in u for u in s["unresolved"])
    assert any("Not stated by the Pega help pages" in n for n in s["notes"])


def test_spec_reports_what_is_missing_or_unsupported():
    c = cats()
    c["listeners"] = []
    assert any("no Email Listener" in u for u in one(c)["unresolved"]) and one(c)["listener"] is None
    c = cats()
    c["email_accounts"] = []
    assert any("Email Account 'orders' is not in the archive" in u for u in one(c)["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyRequestHeaders"].append({"pyParameterName": "X-Custom", "pyMapToKey": ".X", "pyMapTo": "Clipboard"})
    assert any("custom headers are not generated" in u for u in one(c)["unresolved"])
    c = cats()
    c["listeners"][0]["properties"].update({"pyBlocked": "true", "pyKeepMessagesOnServer": "true", "pyProcessDSN": "true", "pyEmailListenerLoginID": "op1"})
    s = one(c)
    assert s["listener"]["blocked"] and s["listener"]["keep_messages"] and any("Blocked" in n for n in s["notes"])
    assert any("Delivery Status" in u for u in s["unresolved"]) and any("operator of the listener" in n for n in s["notes"])
    c = cats()
    c["email_accounts"][0]["summary"]["receive"]["protocol"] = "pop3"
    assert any("POP3" in u for u in one(c)["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyResponseConditions"].append({"pyConditionType": "mappingError", "pyResponseType": "text", "pyResponseHeaders": [], "pyResponseParameters": []})
    assert [r["kind"] for r in one(c)["responses"]][-1] == "mapping_error"
    c = cats()
    c["services"][0]["properties"]["pyResponseConditions"].append({"pyConditionType": "weird"})
    assert any("not understood" in u for u in one(c)["unresolved"])


def test_lookup_tables_are_data_not_code():
    """Header names, condition kinds, listener fields, flags, ports and the backoff come from data/service_email_fields.json."""
    d = json.load(open(os.path.join(SK, "data", "service_email_fields.json"), encoding="utf-8"))
    assert "thread-topic" in d["request_header_sources"] and d["condition_kinds"]["service"] == "service_error"
    assert {f["key"] for f in d["listener_fields"] if f["status"] == "unverified"} >= {"max_size_kb", "forward_unprocessed", "send_email_as"}
    assert d["retry_backoff_seconds"]["values"] == [5, 30, 60, 90] and d["account_ports"]["imap"] == {"plain": 143, "ssl": 993}
    src = open(os.path.join(SK, "c7_24_service_email_spec.py"), encoding="utf-8").read()
    assert '"threadTopic"' not in src and '"mapping_error"' not in src and "pyFolderName" not in src and "993" not in src


def test_listener_fields_minimums_flags_formats_and_unverified():
    c = cats()
    c["listeners"][0]["properties"].update({"pyMaxMessage": "0", "pyMaxProcessingTime": "0", "pyFormat": "XML", "pyForwardUnprocessed": "true",
                                            "pyMaxEmailSize": "2048", "pyDataOptions": "No attachments", "pyStartupOption": "Node based startup",
                                            "pySendEmailAs": "noreply@example.test"})
    s = one(c)
    L = s["listener"]
    assert L["max_messages"] == 1 and L["max_processing_seconds"] == 1 and any("below the documented minimum" in n for n in s["notes"])
    assert L["max_size_kb"] == 2048 and L["save_attachments"] is False and sorted(L["unverified_fields"]) == ["data_option", "forward_unprocessed", "max_size_kb", "send_email_as"]
    assert any("format is XML" in u for u in s["unresolved"]) and any("Forward unprocessed" in u for u in s["unresolved"])
    assert any("Node based startup" in n or "node IDs" in n for n in s["notes"]) and any("Send email as" in n for n in s["notes"])
    d, r = gen({"services": [s]})
    y = read(d, "src/main/resources/application.yml")
    assert r.returncode == 0 and "save-attachments: false" in y and "max-size-kb: ${PEGA_EMAIL_MAX_SIZE_KB:2048}" in y
    assert "retry-backoff: ${PEGA_EMAIL_RETRY_BACKOFF:PT5S,PT30S,PT60S,PT90S}" in y
    c = cats()
    del c["email_accounts"][0]["summary"]["receive"]["port"]
    del c["listeners"][0]["properties"]["pyMaxMessage"]
    d, r = gen({"services": [one(c)]})
    assert "port: ${PEGA_EMAIL_PORT:993}" in read(d, "src/main/resources/application.yml")  # account_ports table: IMAP over SSL


def gen(spec_obj, extra=None):
    d = tempfile.mkdtemp(prefix="email7-gen-")
    sp = os.path.join(d, "spec.json")
    json.dump(spec_obj, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_email.py"), sp, "--out-dir", os.path.join(d, "p")] + (extra or []),
                       capture_output=True, text=True)
    return d, r


def read(d, rel):
    return open(os.path.join(d, "p", rel), encoding="utf-8").read()


def test_generated_project():
    d, r = gen({"services": [one()]})
    assert r.returncode == 0, r.stderr
    m = read(d, B + "mail/EmailMapping.java")
    assert 'PROCESS_KEY = "%s"' % KEY in m and 'MESSAGE_NAME = "pega.email.OrdersPkg.Orders_Work_Order.Create"' in m and 'BODY_VARIABLE = "pyInboundEmail_pyBody"' in m
    assert 'HEADERS.add(new String[] {"subject", "pyInboundEmail_pySubject"});' in m and 'ACTIVITY_PARAMS.put("organization", "OrdersCo");' in m
    y = read(d, "src/main/resources/application.yml")
    assert "host: ${PEGA_EMAIL_HOST:imap.example.test}" in y and "latency: ${PEGA_EMAIL_LATENCY:PT60S}" in y and "${PEGA_EMAIL_POST_PROCESS:DELETE}" in y
    assert "${PEGA_EMAIL_MAX_MESSAGES:50}" in y and "${PEGA_EMAIL_THREADS:2}" in y and "ssl-protocols: TLSv1.2" in y and "password: ${PEGA_EMAIL_PASSWORD:}" in y
    assert "PT120S" in y and "folder: ${PEGA_EMAIL_FOLDER:INBOX}" in y and "error-folder: ${PEGA_EMAIL_ERROR_FOLDER:PegaErrors}" in y
    assert "enabled: ${PEGA_EMAIL_ENABLED:true}" in y and "message-name: pega.email.OrdersPkg.Orders_Work_Order.Create" in y
    assert "rest-user: ${ENGINE_REST_USER:}" in y and "rest-password: ${ENGINE_REST_PASSWORD:}" in y and "ENGINE_REST_BASIC" not in y
    pom = read(d, "pom.xml")
    assert "<version>3.5.5</version>" in pom and "greenmail-junit5" in pom and "camunda-bpm-spring-boot-starter-external-task-client" in pom and "<version>7.24.0</version>" in pom
    assert "jakarta.xml.bind-api" in pom and "jaxb-runtime" in pom and "spring-boot-starter-mail" not in pom
    w = read(d, B + "worker/EmailWorkers.java")
    assert 'TOPIC = "pega.activity.CreateOrderFromEmail"' in w and "UnsupportedOperationException" in w and "failClosed" in w  # no activity logic: fails closed
    assert "io.camunda" not in "".join(read(d, p) for p in (B + "worker/EmailWorkers.java", "pom.xml"))
    assert "camunda-bpm-spring-boot-starter-external-task-client</artifactId>" in pom and "<artifactId>camunda-external-task-client</artifactId>" not in pom
    assert '@ExternalTaskSubscription("pega.activity.CreateOrderFromEmail")' in w and "implements ExternalTaskHandler" in w
    assert "public void execute(ExternalTask task, ExternalTaskService service)" in w and "ExternalTaskClient" not in w and "@PostConstruct" not in w
    assert "handleFailure(task," in w and "before - 1" in w
    for k in ("base-url: ${ENGINE_REST_URL:", "lock-duration:", "max-tasks:", "async-response-timeout:"):
        assert k in y, k
    assert "camunda:\n  bpm:\n    client:" in y
    svc = read(d, B + "mail/EmailService.java")
    assert "instanceExists" in svc and "SHA-256" in svc
    poller = read(d, B + "mail/MailPoller.java")
    assert poller.index("service.handle(mail)") < poller.index("acknowledge(j.message())") and "folder.copyMessages" in poller
    t = read(d, "src/test/java/com/example/pega/mail/MailPollerTest.java")
    assert 'vars.get("organization").get("value")).isEqualTo("OrdersCo")' in t and "engine_down_keeps_the_mail" in t
    bp = ET.parse(os.path.join(d, "p", "bpmn", KEY + ".bpmn")).getroot()
    ns = {"b": "http://www.omg.org/spec/BPMN/20100524/MODEL", "c": "http://camunda.org/schema/1.0/bpmn"}
    proc = bp.find("b:process", ns)
    assert proc.get("{%s}historyTimeToLive" % ns["c"]) == "P30D" and proc.get("id") == KEY
    msg = bp.find("b:message", ns)
    assert msg.get("name") == "pega.email.OrdersPkg.Orders_Work_Order.Create" and proc.find("b:startEvent/b:messageEventDefinition", ns) is not None
    task = proc.find("b:serviceTask", ns)
    assert task.get("{%s}type" % ns["c"]) == "external" and task.get("{%s}topic" % ns["c"]) == "pega.activity.CreateOrderFromEmail"
    assert "@@" not in "".join(read(d, f) for f in ("pom.xml", "src/main/resources/application.yml", "README.md"))
    d2, _ = gen({"services": [one()]})  # deterministic
    cmp = filecmp.dircmp(os.path.join(d, "p"), os.path.join(d2, "p"))
    assert not cmp.diff_files and not cmp.left_only


def test_generated_project_with_converted_activity():
    d = tempfile.mkdtemp(prefix="email7-act-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.synthetic_extract(), open(ex, "w"))
    sp = os.path.join(d, "s.json")
    assert subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_service_email_spec.py"), ex, "--out", sp], capture_output=True).returncode == 0
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_email.py"), sp, "--out-dir", os.path.join(d, "p"), "--activities", ex],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    w = open(os.path.join(d, "p", B + "worker/EmailWorkers.java"), encoding="utf-8").read()
    assert "Pega.run(Activities::" in w and 'clip.set(".pyInboundEmail.pySubject", variables.get("pyInboundEmail_pySubject"), null)' in w
    assert 'clip.params.putIfAbsent("organization", "OrdersCo")' in w and 'Set.of("EmailId", "pyInboundEmail")' in w and "NotConverted" in w
    assert "UnsupportedOperationException(\"Pega activity" not in w
    act = open(os.path.join(d, "p", B + "activity/Activities.java"), encoding="utf-8").read()
    assert "Property" in act or "status" in act
    for n in ("Pega", "PegaClipboard", "NotConverted", "PegaHooks"):
        assert os.path.exists(os.path.join(d, "p", B + "activity/%s.java" % n))
    rep = json.load(open(os.path.join(d, "p", "activity-conversion.json")))
    assert rep and rep[0]["steps"][0]["status"] == "converted"
    blob = "".join(open(os.path.join(dp, f), encoding="utf-8").read() for dp, _, fs in os.walk(os.path.join(d, "p")) for f in fs if f.endswith((".java", ".xml", ".yml")))
    assert "io.camunda" not in blob and "zeebe" not in blob.lower()


def test_blocked_keep_no_reply_rules_and_exit_codes():
    c = cats()
    c["listeners"][0]["properties"].update({"pyBlocked": "true", "pyKeepMessagesOnServer": "true"})
    d, r = gen({"services": [one(c)]})
    y = read(d, "src/main/resources/application.yml")
    assert r.returncode == 0 and "enabled: ${PEGA_EMAIL_ENABLED:false}" in y and "${PEGA_EMAIL_POST_PROCESS:SEEN}" in y
    assert "BLOCKED" in read(d, "README.md")
    c = cats()
    c["listeners"] = []
    c["email_accounts"] = []
    d, r = gen({"services": [one(c)]})
    assert r.returncode == 0 and "host: ${PEGA_EMAIL_HOST:localhost}" in read(d, "src/main/resources/application.yml")  # unresolved, safe defaults
    two = one()
    other = copy.deepcopy(two)
    other["method"], other["name"] = "Other", "Other"
    other["camunda"] = spec.camunda_names(other["package"], other["class"], "Other", other["activity"])
    d, r = gen({"services": [two, other]})
    assert r.returncode == 0 and sorted(os.listdir(os.path.join(d, "p"))) == ["create-orders_work_order", "other-orders_work_order"]
    assert two["camunda"]["message_name"] != other["camunda"]["message_name"]  # unique per service
    d, r = gen({"services": [two, other]}, ["--service", "Other"])
    assert r.returncode == 0 and os.path.exists(os.path.join(d, "p", "pom.xml"))
    d, r = gen({"services": [dict(two, activity=None)]})
    assert r.returncode == 3
    d, r = gen({"services": [two]}, ["--java-package", "Bad.Pkg"])
    assert r.returncode == 2
    d, r = gen({"services": [two]}, ["--activities", os.path.join(d, "nope.json")])
    assert r.returncode == 2
    d = tempfile.mkdtemp()
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "c7_24_gen_springboot_email.py"), os.path.join(d, "none.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2


def test_isolation_no_c8_names():
    """The skill is self-contained: no import of c8_9 code, no Camunda 8 API in what it generates."""
    for dp, _, fs in os.walk(SKILL):
        for f in fs:
            if f.endswith((".py", ".tmpl")) and "__pycache__" not in dp:
                t = open(os.path.join(dp, f), encoding="utf-8").read()
                assert not re.search(r"(?m)^\s*(from|import)\s+(c8|tools\.c8|activity_java\b)", t), f
                assert "c8_9" not in t.replace("`c8_9`", "") or f.endswith(".md"), f
                assert "io.camunda" not in t and "@JobWorker" not in t.replace("(Camunda 8: job type", ""), f


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="email7-spec-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.synthetic_extract(), open(ex, "w"))
    cli = [sys.executable, "-I", os.path.join(SK, "c7_24_service_email_spec.py"), ex, "--out", os.path.join(d, "s.json")]
    assert subprocess.run(cli, capture_output=True, text=True).returncode == 0
    assert subprocess.run(cli + ["--service", "nope"], capture_output=True, text=True).returncode == 3
    assert subprocess.run(cli[:3] + [os.path.join(d, "x.json"), "--out", d], capture_output=True, text=True).returncode == 2


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("service email -> Spring Boot (Camunda 7.24) tests passed")
