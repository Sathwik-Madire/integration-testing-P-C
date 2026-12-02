#!/usr/bin/env python3
"""Unit tests of skills/pega-service-email-to-springboot (service_email_spec.py, gen_springboot_email.py). Synthetic rules only; no Maven and
no Camunda (compiled and running behaviour: c8run_springboot_email_test.py).

Usage: test_service_email_springboot.py          Exit codes: 0 pass | 1 failure
"""
import copy
import filecmp
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SK = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-service-email-to-springboot", "scripts"))
sys.path.insert(0, HERE)
sys.path.insert(0, SK)

import c8run_springboot_email_test as e2e  # noqa: E402  (its synthetic rule)
import service_email_spec as spec  # noqa: E402


def cats():
    return copy.deepcopy(e2e.synthetic_extract()["categories"])


def one(c=None):
    c = c or cats()
    return spec.map_service(c["services"][0], c)


def test_spec_request_response_listener_account():
    s = one()
    assert (s["package"], s["class"], s["method"], s["activity"]) == ("ShopPkg", "Shop-Work-Order", "Create", "CreateOrderFromEmail")
    assert s["activity_params"] == {"organization": "ShopCo"}  # the empty placeholder is dropped
    h = {x["name"]: x for x in s["request"]["headers"]}
    assert [(x["source"], x["variable"]) for x in s["request"]["headers"]] == [
        ("to", "pyInboundEmail_pyTo"), ("from", "EmailId"), ("subject", "pyInboundEmail_pySubject"), ("date", "pyInboundEmail_Date")]
    assert s["request"]["body"]["variable"] == "pyInboundEmail_pyBody" and s["request"]["body"]["html_handling_stored"] == "inline"
    assert any("Handle HTML content" in n for n in s["notes"])
    assert [(r["kind"], r["condition_key"], r["message_type"]) for r in s["responses"]] == [("when", "OrderCreated", "text"), ("default", None, "none")]
    assert s["responses"][0]["variable"] == "OrderCreated" and s["responses"][0]["subject_source"]["key"] == "EmailHeader"
    L = s["listener"]
    assert (L["folder"], L["latency_seconds"], L["max_messages"], L["max_processing_seconds"], L["threads"], L["keep_messages"], L["blocked"]) == \
        ("INBOX", 60, 50, 120, 2, False, False)
    assert s["account"]["receive"]["host"] == "imap.example.test" and s["account"]["address"] == "inbox@example.test"
    assert any("OrderCreated" in u and "when rule" in u for u in s["unresolved"]) and any("HTML Stream rule 'EmailResponse'" in u for u in s["unresolved"])
    assert any("CreateOrderFromEmail" in u and "application logic" in u for u in s["unresolved"])
    assert any("Not stated by the Pega help pages" in n for n in s["notes"])


def test_spec_reports_what_is_missing_or_unsupported():
    c = cats()
    c["listeners"] = []
    assert any("no Email Listener" in u for u in one(c)["unresolved"]) and one(c)["listener"] is None
    c = cats()
    c["email_accounts"] = []
    assert any("Email Account 'shop' is not in the archive" in u for u in one(c)["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyRequestHeaders"].append(e2e.synthetic_extract()["categories"]["services"][0]["properties"]["pyRequestHeaders"][0] | {"pyParameterName": "X-Custom", "pyMapToKey": ".X"})
    assert any("custom headers are not generated" in u for u in one(c)["unresolved"])
    c = cats()
    c["listeners"][0]["properties"].update({"pyBlocked": "true", "pyKeepMessagesOnServer": "true", "pyProcessDSN": "true", "pyEmailListenerLoginID": "op1"})
    s = one(c)
    assert s["listener"]["blocked"] and s["listener"]["keep_messages"] and any("Blocked" in n for n in s["notes"])
    assert any("Delivery Status" in u for u in s["unresolved"]) and any("operator 'op1'" in n for n in s["notes"])
    c = cats()
    c["accounts"] = None
    c["email_accounts"][0]["summary"]["receive"]["protocol"] = "pop3"
    assert any("POP3" in u for u in one(c)["unresolved"])
    c = cats()
    c["services"][0]["properties"]["pyResponseConditions"].append({"pyConditionType": "mappingError", "pyResponseType": "text", "pyResponseHeaders": [], "pyResponseParameters": []})
    assert [r["kind"] for r in one(c)["responses"]][-1] == "mapping_error"
    c = cats()
    c["services"][0]["properties"]["pyResponseConditions"].append({"pyConditionType": "weird"})
    assert any("not understood" in u for u in one(c)["unresolved"])


def gen(spec_obj, extra=None):
    d = tempfile.mkdtemp(prefix="email-gen-")
    sp = os.path.join(d, "spec.json")
    json.dump(spec_obj, open(sp, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot_email.py"), sp, "--out-dir", os.path.join(d, "p")] + (extra or []),
                       capture_output=True, text=True)
    return d, r


def read(d, rel):
    return open(os.path.join(d, "p", rel), encoding="utf-8").read()


def test_generated_project():
    d, r = gen({"services": [one()]})
    assert r.returncode == 0, r.stderr
    b = "src/main/java/com/example/pega/"
    m = read(d, b + "mail/EmailMapping.java")
    assert 'PROCESS_ID = "PegaEmail_ShopPkg_Shop_Work_Order_Create"' in m and 'BODY_VARIABLE = "pyInboundEmail_pyBody"' in m
    assert 'HEADERS.add(new String[] {"subject", "pyInboundEmail_pySubject"});' in m and 'ACTIVITY_PARAMS.put("organization", "ShopCo");' in m
    assert 'new ResponseRule("when", "OrderCreated", "OrderCreated", true)' in m and 'new ResponseRule("default", "default", null, false)' in m
    assert '"OrderCreated", "replySubject", "replyBody"' in m and "return null;" in m  # no service-error condition in the rule
    y = read(d, "src/main/resources/application.yml")
    assert "host: ${PEGA_EMAIL_HOST:imap.example.test}" in y and "latency: ${PEGA_EMAIL_LATENCY:PT60S}" in y and "post-process: DELETE" in y
    assert "max-messages: 50" in y and "threads: 2" in y and "ssl-protocols: TLSv1.2" in y and "OrderCreated:" in y and "password: ${PEGA_EMAIL_PASSWORD:}" in y
    assert "smtp.example.test" in y and "secret" not in y.lower()
    pom = read(d, "pom.xml")
    assert "<version>4.0.9</version>" in pom and "greenmail-junit5" in pom and "<httpclient5.version>5.6.5</httpclient5.version>" in pom
    w = read(d, b + "worker/EmailWorkers.java")
    assert '@JobWorker(type = "pega.activity.CreateOrderFromEmail")' in w and "UnsupportedOperationException" in w
    t = read(d, "src/test/java/com/example/pega/mail/ImapPollerTest.java")
    assert 'containsEntry("organization", "ShopCo")' in t and "Re: received" in t and "In-Reply-To" in t
    ET.parse(os.path.join(d, "p", "src/main/resources/bpmn/PegaEmail_ShopPkg_Shop_Work_Order_Create.bpmn"))
    assert "@@" not in "".join(read(d, f) for f in ("pom.xml", "src/main/resources/application.yml", "README.md"))
    d2, _ = gen({"services": [one()]})
    cmp = filecmp.dircmp(os.path.join(d, "p"), os.path.join(d2, "p"))
    assert not cmp.diff_files and not cmp.left_only


def test_keep_blocked_no_reply_rules_and_exit_codes():
    c = cats()
    c["listeners"][0]["properties"].update({"pyBlocked": "true", "pyKeepMessagesOnServer": "true"})
    d, r = gen({"services": [one(c)]})
    y = read(d, "src/main/resources/application.yml")
    assert r.returncode == 0 and "enabled: ${PEGA_EMAIL_ENABLED:false}" in y and "post-process: SEEN" in y
    c = cats()
    c["services"][0]["properties"]["pyResponseConditions"] = []
    d, r = gen({"services": [one(c)]})
    assert r.returncode == 0 and "responses:\n      {}" in read(d, "src/main/resources/application.yml") and "(none)" not in read(d, "README.md")
    assert "assertThat(greenMail.getReceivedMessages()).isEmpty();  // the rule has no response condition that replies" in read(d, "src/test/java/com/example/pega/mail/ImapPollerTest.java")
    c = cats()
    c["listeners"] = []
    c["email_accounts"] = []
    d, r = gen({"services": [one(c)]})
    assert r.returncode == 0 and "host: ${PEGA_EMAIL_HOST:localhost}" in read(d, "src/main/resources/application.yml")  # unresolved, generated with safe defaults
    two = one()
    other = copy.deepcopy(two)
    other["method"], other["name"] = "Other", "Other"
    d, r = gen({"services": [two, other]})
    assert r.returncode == 0 and sorted(os.listdir(os.path.join(d, "p"))) == ["create-shop_work_order", "other-shop_work_order"]
    d, r = gen({"services": [two, other]}, ["--service", "Other"])
    assert r.returncode == 0 and os.path.exists(os.path.join(d, "p", "pom.xml"))
    d, r = gen({"services": [dict(two, activity=None)]})
    assert r.returncode == 3
    d, r = gen({"services": [two]}, ["--java-package", "Bad.Pkg"])
    assert r.returncode == 2
    d = tempfile.mkdtemp()
    r = subprocess.run([sys.executable, "-I", os.path.join(SK, "gen_springboot_email.py"), os.path.join(d, "none.json"), "--out-dir", d], capture_output=True, text=True)
    assert r.returncode == 2


def test_spec_cli():
    d = tempfile.mkdtemp(prefix="email-spec-")
    ex = os.path.join(d, "e.json")
    json.dump(e2e.synthetic_extract(), open(ex, "w"))
    cli = [sys.executable, "-I", os.path.join(SK, "service_email_spec.py"), ex, "--out", os.path.join(d, "s.json")]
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
    print("service email -> Spring Boot (Camunda 8.9) tests passed")
