#!/usr/bin/env python3
"""Tests for the Pega -> Camunda 7.24 connector mapping (.claude/skills/pega-connector-to-camunda7/scripts/c7_map_connectors.py, .claude/skills/pega-connector-to-camunda7/scripts/c7map_*.py).

Camunda 7 only: own synthetic fixtures (no customer data), no imports from the Camunda 8 mapper or its tests.
Covers every C7 mapper and branch, catalog conformance (connector ids, input names), the BPMN structure Camunda 7
needs (asyncBefore + retry cycle, historyTimeToLive), isolation from the Camunda 8 code, determinism and CLI exit codes.

  --runtime   also run the generated BPMN on a real Camunda 7.24 engine (validate_bpmn_camunda7.py; Java 17 + Maven)
              and check what the tasks sent: HTTP requests, SMTP messages, variables, 4xx/5xx -> error.

Usage: test_c7_map_connectors.py [--runtime]          Exit codes: 0 pass | 1 failure
"""
import copy
import json
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = str(_SKILLS / "pega-connector-to-camunda7" / "scripts")
sys.path.insert(0, TOOLS)

import c7_map_connectors as c7  # noqa: E402
import c7map_common as cc  # noqa: E402
import c7map_email as ce  # noqa: E402
import c7map_genai as cg  # noqa: E402

CATALOG = json.load(open(cc.DEFAULT_CATALOG, encoding="utf-8"))
CAM = "{%s}" % cc.NS["camunda"]


def item(cls, name, summary, props=None, ruleset="App"):
    return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": ruleset, "summary": summary,
            "properties": props or {}}


def fixtures():
    c = "RULE-CONNECT-"
    conns = [
        item(c + "REST", "APP-INT-CUST GETCUSTOMER", {
            "type": "REST", "class": "App-Int-Cust", "url": "https://api.example.com/customers/{customerId}/orders/{orderId}",
            "auth_profile": "CustBasic", "use_authentication": "true", "timeout_ms": "1500", "methods_configured": ["GET"],
            "method_details": {"GET": {"headers": [{"name": "Accept", "from": "Constant", "key": "application/json"},
                                                   {"name": "X-Trace", "from": "Clipboard", "key": ".TraceId"}],
                                       "query": [{"name": "expand", "from": "Constant", "key": "all"},
                                                 {"name": "lang", "from": "Clipboard", "key": ".request.query_GET.lang"}]}},
            "service_name": "GetCustomer", "follow_redirects": "false", "handler_flow": "ConnectionProblem"}),
        item(c + "REST", "APP-INT-EMP FETCHEMP", {
            "type": "REST", "class": "App-Int-Emp", "url": "https://hr.example.com/api/emp", "timeout_ms": "30000",
            "service_name": "FetchEmp", "use_authentication": "false", "methods_configured": [],
            "method_details": {"POST": {"body": [{"name": "Request Mapping", "from": "JSON", "key": ".request.body_POST"}]}}}),
        item(c + "REST", "APP-INT-ERR FAILING", {"type": "REST", "class": "App-Int-Err", "url": "https://errors.example.com/api/fail",
                                                 "methods_configured": ["GET"], "service_name": "Failing"}),
        item(c + "REST", "APP-INT-T SLOW", {"type": "REST", "class": "T", "url": "https://slow.example.com/api/slow",
                                            "methods_configured": ["GET"], "timeout_ms": "1000", "service_name": "Slow"}),
        item(c + "REST", "APP-INT-R NOREDIRECT", {"type": "REST", "class": "R", "url": "https://r.example.com/api/redirect",
                                                  "methods_configured": ["GET"], "follow_redirects": "false", "service_name": "NoRedirect"}),
        item(c + "REST", "APP-INT-R REDIRECT", {"type": "REST", "class": "R", "url": "https://r.example.com/api/redirect",
                                                "methods_configured": ["GET"], "follow_redirects": "true", "service_name": "Redirect"}),
        item(c + "REST", "APP-INT-X CALLGRS", {"type": "REST", "class": "X", "url": "=D_Settings.BaseURL", "methods_configured": ["DELETE"]}),
        item(c + "REST", "APP-INT-X NOMETHOD", {"type": "REST", "class": "X", "url": "https://x.example.com/n"}),
        item(c + "REST", "APP-INT-X PROXY", {"type": "REST", "class": "X", "url": "https://x.example.com/p", "methods_configured": ["PUT"],
                                             "use_proxy": "true", "execution_mode": "queue", "request_headers": {"A": "b"}}),
        item(c + "REST", "APP-INT-X NTLM", {"type": "REST", "class": "X", "url": "https://x.example.com/t", "methods_configured": ["GET"],
                                            "auth_profile": "Ntlm", "use_authentication": "true"}),
        item(c + "REST", "APP-INT-X APIKEY", {"type": "REST", "class": "X", "url": "https://x.example.com/k", "methods_configured": ["GET"],
                                              "auth_profile": "Key", "use_authentication": "true"}),
        item(c + "REST", "APP-INT-X OAUTH", {"type": "REST", "class": "X", "url": "https://x.example.com/o", "methods_configured": ["GET"],
                                             "auth_profile": "OAuthProf", "use_authentication": "true"}),
        item(c + "REST", "APP-INT-X BEARER", {"type": "REST", "class": "X", "url": "https://x.example.com/b", "methods_configured": ["GET"],
                                              "auth_profile": "Tok", "use_authentication": "true"}),
        item(c + "REST", "APP-INT-X NOURL", {"type": "REST", "class": "X", "methods_configured": ["GET"]}),
        item(c + "REST", "APP-INT-Y NOURL", {"type": "REST", "class": "Y", "methods_configured": ["GET"]}),  # same id base
        item(c + "HTTP", "APP-INT-H POSTXML", {"type": "HTTP", "class": "H", "url": "https://legacy.example.com/x",
                                               "methods_configured": ["POST"], "request_headers": {"Content-Type": "text/xml"}}),
        item(c + "SOAP", "APP-INT-S GETQUOTE", {"type": "SOAP", "timeout_ms": "20000"},
             {"pyEndpointURL": "https://soap.example.com/ws", "pySOAPVersion": "SOAP 1.1", "pySOAPAction": "urn:getQuote"}),
        item(c + "SOAP", "APP-INT-S SECURE12", {"type": "SOAP", "use_authentication": "true"},
             {"pyEndpointURL": "https://soap.example.com/ws12", "pySOAPVersion": "1.2", "pySOAPAction": "urn:x"}),
        item(c + "SOAP", "APP-INT-S NOURL", {"type": "SOAP"}),
        item(c + "SQL", "APP-DATA-ACCT LOOKUP", {"type": "SQL"},
             {"pyBrowseSQL": "SELECT * FROM acct WHERE id = {.AccountId} AND region = {Param.Region}",
              "pyDeleteSQL": "DELETE FROM acct WHERE id = {.AccountId}"}),
        item(c + "SQL", "APP-DATA-ACCT NOSQL", {"type": "SQL"}),
        item(c + "JMS", "APP-INT-Q SENDPAYMENT", {"type": "JMS"}),
        item(c + "FILE", "APP-INT-F WRITEFILE", {"type": "FILE", "url": "sftp://host/in"}),
        item(c + "CASSANDRA", "APP-INT-C CQL", {"type": "Cassandra"}),
        item(c + "MCP", "APP-INT-M TOOLS", {"type": "MCP"}),
        item(c + "GENERATIVEAI", "APP-WORK EXTRACTMAIL", {"type": "GenerativeAI", "service_name": "ExtractMail", "genai": {
            "model_id": "azure/openai/model-x/2025-01-01", "provider": "azure", "model_parameters": {"temperature": "0.2"},
            "system_prompt": "pzDefaultSystemPrompt", "user_prompt": "emailfield",
            "response_fields": ["Reference", "Amount"], "response_entity": "Single", "pii_masking": "true"}}),
        item(c + "GENERATIVEAI", "APP-WORK SUMMARIZE", {"type": "GenerativeAI", "service_name": "Summarize", "genai": {
            "model_id": "openai/gpt-4o/1", "provider": "openai", "model_name": "gpt-4o",
            "model_parameters": {"temperature": "0.5", "max_tokens": "300", "seed": "7", "topP": "x"},
            "customize_system_prompt": "true", "system_prompt": "MyPrompt",
            "user_prompt": "Summarize the case notes", "response_fields": ["Summary"], "response_entity": "List"}}),
        item(c + "GENERATIVEAI", "APP-WORK BEDROCKAI", {"type": "GenerativeAI", "genai": {"provider": "aws", "model_id": "aws/x/claude/1"}}),
        item(c + "GENERATIVEAI", "APP-WORK NOPROMPT", {"type": "GenerativeAI", "genai": {"provider": "openai"}}),
    ]
    act = item("RULE-OBJ-ACTIVITY", "APP-WORK NOTIFY", {"class": "App-Work", "calls": [
        {"step": 1, "kind": "email", "activity": "SendSimpleEmail", "params": {
            "EmailAccount": "Support", "To": ".Customer.Email", "Subject": "\"Your order\"", "CorrName": "OrderMail",
            "SendDiscreteMails": "true"}},
        {"step": 2, "kind": "email", "activity": "SendSimpleEmail", "params": {
            "EmailAccount": "Support", "To": "Param.Email", "Subject": "Param.Subject", "Message": "Param.Text", "CC": "cc@example.com"}},
        {"step": 3, "kind": "email", "activity": "CorrNew", "params": {"EmailAccount": "Other", "To": "Param.Email",
                                                                         "Subject": "Hi", "CorrName": "Weird"}},
        {"step": 4, "kind": "email", "activity": "SendSimpleEmail", "params": {"EmailAccount": "Missing", "CorrName": "Empty"}},
        {"step": 5, "kind": "email", "activity": "SendSimpleEmail", "params": {"EmailAccount": "Support", "To": "Param.Email"}},
        {"step": 6, "kind": "connector", "method": "Connect-REST", "connector_name": "NOMETHOD", "params": {}},
        {"step": 7, "kind": "email", "activity": "SendSimpleEmail", "params": {"EmailAccount": "Support", "To": "a@b.c",
                                                                             "Subject": "s", "CorrName": "Nope"}}]})
    corrs = [item("RULE-OBJ-CORR", "APP-WORK ORDERMAIL!EMAIL", {"stream_name": "OrderMail"},
                  {"pySourceStream": '<p>Hi <pega:reference name=".Customer.FirstName"></pega:reference>,\n'
                                     'order \'<pega:reference name=".OrderId" />\' (case <pega:reference name="pyID"/>) '
                                     'costs <pega:reference name=".Amount"/> \\ ${not juel}</p>'}),
             item("RULE-OBJ-CORR", "APP-WORK WEIRD!EMAIL", {"stream_name": "Weird"},
                  {"pySourceStream": '<p><pega:reference name="$this(1).bad"></pega:reference><pega:when name="x"></p>'}),
             item("RULE-OBJ-CORR", "APP-WORK EMPTY!EMAIL", {"stream_name": "Empty"}, {"pySourceStream": " "})]
    accts = [item("DATA-EMAILACCOUNT", "SUPPORT!NOTIFY", {"account_name": "Support", "address": "support@example.com",
                                                          "send": {"protocol": "smtp", "host": "smtp.example.com", "port": "465", "user": "u"}}),
             item("DATA-EMAILACCOUNT", "OTHER!NOTIFY", {"account_name": "Other", "address": "other@example.com",
                                                        "send": {"protocol": "smtp", "host": "smtp.other.com", "port": "587", "user": "u"}}),
             item("DATA-EMAILACCOUNT", "POP!NOTIFY", {"account_name": "Pop", "send": {"protocol": "pop3", "port": "25"}})]
    notifs = [item("RULE-NOTIFICATION", "APP-WORK CASEDONE", {"subject": "Case done", "channels": {
                  "Email": {"pyEnableChannel": "true", "pyCorrespondence": "OrderMail"}, "Gadget": {"pyEnableChannel": "true"}}}),
              item("RULE-NOTIFICATION", "APP-WORK QUIET", {"channels": {"Email": {"pyEnableChannel": "false"}}})]
    profs = [item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "CUSTBASIC", {}, {"pyAuthenticationType": "Basic"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "NTLM", {}, {"pyAuthenticationType": "NTLM"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "KEY", {}, {"pyAuthType": "API Key"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "OAUTHPROF", {}, {"pyType": "OAuth 2.0"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "TOK", {}, {"pyType": "Bearer"})]
    dp = item("RULE-DECLARE-PAGES", "D_FETCHEMP", {"sources": [{
        "source": "Connector", "connector_class": "App-Int-Emp", "connector_name": "FetchEmp", "method": "POST",
        "request_data_transform": "FetchEmpRequestPOST", "response_data_transform": "FetchEmpResponsePOST"}]})
    kafka = [item("DATA-ADMIN-KAFKA", "EVENTS", {}, {"pyHostPortList": [{"pyHost": "k1", "pyPort": "9092"}]}),
             item("DATA-ADMIN-KAFKA", "BARE", {}, {})]
    return {"connectors": conns, "integration_activities": [act], "correspondence": corrs, "email_accounts": accts,
            "notifications": notifs, "auth_profiles": profs, "data_pages": [dp], "kafka_configs": kafka}


def by_name(items):
    return {i["pega"]["name"]: i for i in items}


def inp(it):
    return {n: v.to_json() for n, v in it["_task"].inputs}


def outp(it):
    return {n: v.to_json() for n, v in it["_task"].outputs}


def script(v):
    assert "script" in v, v
    return v["script"]


def check_isolation():
    for f in os.listdir(TOOLS):
        src = open(os.path.join(TOOLS, f), encoding="utf-8").read() if f.endswith(".py") else ""
        if f.startswith("c7map_") or f == "c7_map_connectors.py":
            assert not re.search(r"^\s*(from|import)\s+(connector_map_|map_connectors)", src, re.M), "C7 code imports C8: " + f
        if f.startswith("connector_map_") or f == "map_connectors.py":
            assert not re.search(r"^\s*(from|import)\s+(c7map_|c7_map_connectors)", src, re.M), "C8 code imports C7: " + f


def check_conformance(items):
    cons = CATALOG["connectors"]
    for it in items:
        t = it["_task"]
        if t.topic:
            assert it["match"] == "no_ootb" and not t.connector_id and t.topic.startswith("pega.")
        else:
            key = it["camunda7"]["connector"]
            assert t.connector_id == cons[key]["connector_id"], it["pega"]["name"]
            bad = [n for n, _ in t.inputs if n not in cons[key]["inputs"]]
            assert not bad, (it["pega"]["name"], bad)
        assert not (it["complete"] and it["unresolved"]), it["pega"]["name"]
        for v in json.dumps([inp(it), outp(it)]):
            pass
        blob = json.dumps(inp(it))
        assert "test-" not in blob and "password=" not in blob.lower()  # no credential values in the BPMN
    ids = [it["element_id"] for it in items]
    assert len(ids) == len(set(ids))


def check_items(items):
    n = by_name(items)

    def u(name):
        return " | ".join(n[name]["unresolved"])

    g = n["APP-INT-CUST GETCUSTOMER"]
    i, o = inp(g), outp(g)
    assert g["complete"] and g["match"] == "one_to_one" and g["camunda7"]["connector_id"] == "http-connector"
    assert i["method"] == {"text": "GET"} and "payload" not in i
    url = script(i["url"])
    assert "'https://api.example.com/customers/' + seg('customerId') + '/orders/' + seg('orderId')" in url
    assert "replace('+', '%20')" in url
    assert "'expand': 'all', 'lang': execution.getVariable('lang')" in url and "URLEncoder.encode" in url
    h = script(i["headers"])
    assert "'Accept': 'application/json'" in h and "'X-Trace': String.valueOf(execution.getVariable('TraceId'))" in h
    assert "'Authorization': ('Basic ' + (env('CUSTBASIC_USERNAME') + ':' + env('CUSTBASIC_PASSWORD'))" in h
    cfg = script(i["request-config"])
    assert "'throw-http-error': 'TRUE'" in cfg and "seconds(2L)" in cfg and "cfg['redirects-enabled'] = false" in cfg
    assert "connectjar.org.apache.hc.core5.util.Timeout" in cfg
    assert o == {"getCustomerResponse": {"text": "${response}"}, "getCustomerStatus": {"text": "${statusCode}"}}
    assert g["env"] == ["CUSTBASIC_PASSWORD", "CUSTBASIC_USERNAME"]
    el = g["_task"].element()
    assert el.get(CAM + "asyncBefore") == "true" and el.find(".//" + CAM + "failedJobRetryTimeCycle").text == "R3/PT30S"

    f = n["APP-INT-EMP FETCHEMP"]
    i = inp(f)
    assert f["complete"] and i["method"] == {"text": "POST"} and i["url"] == {"text": "https://hr.example.com/api/emp"}
    assert i["headers"] == {"Content-Type": {"text": "application/json"}}  # camunda:map, Content-Type added for the body
    assert "groovy.json.JsonOutput.toJson(b)" in script(i["payload"]) and f["invoked_by"] == ["data page D_FETCHEMP"]
    assert "FetchEmpRequestPOST" in " ".join(f["notes"]) and "FetchEmpResponsePOST" in " ".join(f["notes"])

    assert "seconds(1L)" in script(inp(n["APP-INT-T SLOW"])["request-config"])
    assert "cfg['redirects-enabled'] = false" in script(inp(n["APP-INT-R NOREDIRECT"])["request-config"])
    assert "cfg['redirects-enabled'] = true" in script(inp(n["APP-INT-R REDIRECT"])["request-config"])
    assert "Global Resource Setting" in u("APP-INT-X CALLGRS") and "url" not in inp(n["APP-INT-X CALLGRS"])
    assert "HTTP method not found" in u("APP-INT-X NOMETHOD") and "method" not in inp(n["APP-INT-X NOMETHOD"])
    assert n["APP-INT-X NOMETHOD"]["invoked_by"] == ["activity APP-WORK NOTIFY step 6"]
    p = n["APP-INT-X PROXY"]
    assert "proxy" in u("APP-INT-X PROXY") and any("'queue'" in x for x in p["notes"])
    assert inp(p)["headers"] == {"A": {"text": "b"}, "Content-Type": {"text": "application/json"}}
    assert "http-connector cannot do" in u("APP-INT-X NTLM") and "headers" not in inp(n["APP-INT-X NTLM"])
    assert "'X-API-Key': (env('KEY_API_KEY'))" in script(inp(n["APP-INT-X APIKEY"])["headers"]) and "API key header name" in u("APP-INT-X APIKEY")
    assert "no OAuth support" in u("APP-INT-X OAUTH") and n["APP-INT-X OAUTH"]["env"] == ["OAUTHPROF_CLIENT_ID", "OAUTHPROF_CLIENT_SECRET", "OAUTHPROF_TOKEN_URL"]
    assert "'Authorization': ('Bearer ' + env('TOK_TOKEN'))" in script(inp(n["APP-INT-X BEARER"])["headers"]) and n["APP-INT-X BEARER"]["complete"]
    assert "endpoint URL not in the rule" in u("APP-INT-X NOURL")
    assert n["APP-INT-Y NOURL"]["element_id"] == n["APP-INT-X NOURL"]["element_id"] + "_2"
    assert "'Nope' is not in the archive" in " ".join(n["APP-WORK NOTIFY step 7 -> SendSimpleEmail(Nope)"]["unresolved"])
    x = n["APP-INT-H POSTXML"]
    assert x["match"] == "partial" and inp(x)["headers"] == {"Content-Type": {"text": "text/xml"}}

    s = n["APP-INT-S GETQUOTE"]
    i = inp(s)
    assert s["camunda7"]["connector_id"] == "soap-http-connector" and i["url"] == {"text": "https://soap.example.com/ws"}
    assert i["headers"] == {"Content-Type": {"text": "text/xml; charset=UTF-8"}, "SOAPAction": {"text": "urn:getQuote"}}
    assert "seconds(20L)" in script(i["request-config"]) and "SOAP envelope" in u("APP-INT-S GETQUOTE") and "payload" not in i
    s12 = inp(n["APP-INT-S SECURE12"])
    assert s12["headers"] == {"Content-Type": {"text": 'application/soap+xml; charset=UTF-8; action="urn:x"'}}
    assert "WS-Security" in u("APP-INT-S SECURE12") and "service endpoint URL" in u("APP-INT-S NOURL")

    e = {i["element_id"]: i for i in items}
    q = e["Task_LOOKUP_Browse"]
    assert q["match"] == "no_ootb" and q["external_task_topic"] == "pega.sql.LOOKUP_Browse"
    assert inp(q)["sql"] == {"text": "SELECT * FROM acct WHERE id = ? AND region = ?"}
    assert script(inp(q)["sqlParameters"]) == "[execution.getVariable('AccountId'), execution.getVariable('Region')]"
    assert inp(q)["returnsRows"] == {"text": "true"} and inp(e["Task_LOOKUP_Delete"])["returnsRows"] == {"text": "false"}
    assert "SQL statement not found" in " ".join(e["Task_NOSQL_SQL"]["unresolved"])
    assert n["APP-INT-Q SENDPAYMENT"]["external_task_topic"] == "pega.jms.SENDPAYMENT"
    assert inp(n["APP-INT-F WRITEFILE"])["endpoint"] == {"text": "sftp://host/in"}
    assert n["APP-INT-C CQL"]["external_task_topic"] == "pega.cassandra.CQL" and "MCP server URL" in u("APP-INT-M TOOLS")

    z = n["APP-WORK EXTRACTMAIL"]
    i, o = inp(z), outp(z)
    assert z["match"] == "partial" and z["camunda7"]["connector_id"] == "http-connector" and not z["complete"]
    assert "env('GENAI_AZUREOPENAI_ENDPOINT')" in script(i["url"]) and "/openai/v1/chat/completions" in script(i["url"])
    assert "'api-key': env('GENAI_AZUREOPENAI_API_KEY')" in script(i["headers"])
    pl = script(i["payload"])
    assert "'model': 'model-x'" in pl and "'temperature': 0.2" in pl and "'strict': true" in pl and "'additionalProperties': false" in pl
    assert "execution.getVariable('emailfield')" in pl and set(o) == {"extractMailAnswer", "Reference", "Amount"}
    assert any("PII masking" in x for x in z["notes"]) and z["env"] == ["GENAI_AZUREOPENAI_API_KEY", "GENAI_AZUREOPENAI_ENDPOINT"]
    m = n["APP-WORK SUMMARIZE"]
    i = inp(m)
    assert i["url"] == {"text": "https://api.openai.com/v1/chat/completions"}
    assert "'Authorization': 'Bearer ' + env('GENAI_OPENAI_API_KEY')" in script(i["headers"])
    pl = script(i["payload"])
    assert "'max_tokens': 300" in pl and "'temperature': 0.5" in pl and "'items'" in pl and "'Summarize the case notes'" in pl
    assert set(outp(m)) == {"summarizeAnswer"} and "custom system prompt 'MyPrompt'" in u("APP-WORK SUMMARIZE")
    assert any("seed=7" in x for x in m["notes"]) and any("topP='x'" in x for x in m["notes"])
    b = n["APP-WORK BEDROCKAI"]
    assert b["match"] == "no_ootb" and b["external_task_topic"] == "pega.genai.BEDROCKAI" and inp(b)["provider"] == {"text": "aws"}
    np_ = n["APP-WORK NOPROMPT"]
    assert "user prompt not in the rule" in u("APP-WORK NOPROMPT") and "model name not in the rule" in u("APP-WORK NOPROMPT")
    assert "'model'" not in script(inp(np_)["payload"])

    e1 = n["APP-WORK NOTIFY step 1 -> SendSimpleEmail(OrderMail)"]
    i = inp(e1)
    assert e1["complete"] and e1["camunda7"]["connector_id"] == "mail-send" and e1["camunda7"]["provider"] == "community"
    assert i["from"] == {"text": "support@example.com"} and i["to"] == {"text": "${Customer.Email}"} and i["subject"] == {"text": "Your order"}
    html = script(i["html"])
    assert "s(execution.getVariable('Customer')?.FirstName)" in html and "s(execution.getVariable('pyID'))" in html
    assert "'<p>Hi '" in html and "order \\''" in html and "\\\\ ${not juel}</p>'" in html  # quotes/backslash escaped, ${} literal
    assert e1["mail_config"]["primary"] and e1["mail_config"]["properties"]["mail.smtp.ssl.enable"] == "true"
    assert any("SendDiscreteMails" in x for x in e1["notes"]) and any("pyID is the Pega case id" in x for x in e1["notes"])
    e2 = inp(n["APP-WORK NOTIFY step 2 -> SendSimpleEmail()"])
    assert e2["text"] == {"text": "${Text}"} and e2["cc"] == {"text": "cc@example.com"} and e2["subject"] == {"text": "${Subject}"}
    e3 = n["APP-WORK NOTIFY step 3 -> CorrNew(Weird)"]
    assert "is not the engine's mail account ('SUPPORT!NOTIFY' is)" in " ".join(e3["unresolved"])
    assert "'$this(1).bad' was not converted" in " ".join(e3["unresolved"]) and "<pega:when" in " ".join(e3["unresolved"])
    assert e3["mail_config"]["properties"]["mail.smtp.starttls.enable"] == "true"
    e4 = " | ".join(n["APP-WORK NOTIFY step 4 -> SendSimpleEmail(Empty)"]["unresolved"])
    assert "'MISSING' is not in the archive" in e4 and "recipient (To) not set" in e4 and "subject not set" in e4 and "empty body" in e4
    assert "no correspondence or message" in " | ".join(n["APP-WORK NOTIFY step 5 -> SendSimpleEmail()"]["unresolved"])
    nt = n["APP-WORK CASEDONE"]
    assert nt["match"] == "partial" and inp(nt)["subject"] == {"text": "Case done"} and "html" in inp(nt) and not nt["complete"]
    assert "APP-WORK QUIET" not in n
    pop = n["POP!NOTIFY"]
    assert "not SMTP" in " ".join(pop["unresolved"]) and "SMTP host not in" in " ".join(pop["unresolved"])
    assert "sender address not in" in " ".join(pop["unresolved"]) and pop["mail_config"]["properties"]["mail.smtp.auth"] == "false"
    assert "mail.smtp.ssl.enable" not in pop["mail_config"]["properties"]  # port 25: plain
    assert "SUPPORT!NOTIFY" not in n and "OTHER!NOTIFY" not in n  # used by send steps
    k = n["EVENTS"]
    assert k["external_task_topic"] == "pega.kafka.EVENTS" and inp(k)["bootstrapServers"] == {"text": "k1:9092"}
    assert "bootstrap servers" in u("BARE") and "topic" in u("BARE")


def check_helpers():
    assert cc.juel_text("a ${b} #{c}") == "a \\${b} \\#{c}" and cc.groovy_str("it's\\\n") == "'it\\'s\\\\\\n'"
    assert cc.groovy_var("a.b.c") == "execution.getVariable('a')?.b?.c" and cc.groovy_var("a.b", False) == "execution.getVariable('a').b"
    assert cc.pega_ref("Param.X") == "X" and cc.pega_ref(".A(2).B") == "A.B" and cc.pega_ref("x") is None
    assert cc.env_name("a-b", "c d") == "A_B_C_D" and cc.camel("POSTXML") == "postxml" and cc.camel("") == "value"
    assert cc.ident("9 x!") == "_9_x" and cc.camel("9lives") == "v9lives" and cc.timeout_seconds("x") is None
    assert cc.first({"a": "", "b": 1}, "a", "b") == ("b", 1) and cc.first({}, "a") == (None, None)
    assert cc.request_config_script() == "def cfg = ['throw-http-error': 'TRUE']\ncfg"
    assert cg.groovy_value({"a": None, "b": [1, 2.5, True], "c": {}}) == "['a': null, 'b': [1, 2.5, true], 'c': [:]]"
    s, refs, bad = ce.correspondence_to_groovy("")
    assert s.endswith("[''].join('')") and refs == [] and bad == []


def check_bpmn(items):
    xml = c7.build_bpmn(items, "P", CATALOG["release"])
    root = ET.fromstring(xml.split("\n", 1)[1])
    proc = root.find("{%s}process" % cc.NS["bpmn"])
    assert proc.get(CAM + "historyTimeToLive") == "P180D" and proc.get("isExecutable") == "true"
    tasks = proc.findall("{%s}serviceTask" % cc.NS["bpmn"])
    assert len(tasks) == len(items)
    for t in tasks:
        if t.get(CAM + "type") == "external":
            assert t.get(CAM + "topic") and t.find(".//" + CAM + "connector") is None
        else:
            conn = t.find(".//" + CAM + "connector")
            assert conn is not None and conn[-1].tag == CAM + "connectorId" and t.get(CAM + "asyncBefore") == "true"
    assert len(root.findall(".//{%s}BPMNShape" % cc.NS["bpmndi"])) == len(items) + 2


def check_cli():
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": fixtures()}, open(ex, "w", encoding="utf-8"))
        cli = [sys.executable, "-I", str(_SKILLS / "pega-connector-to-camunda7" / "scripts" / "c7_map_connectors.py"), ex]
        outs = []
        for k in (1, 2):
            o = os.path.join(d, "o%d" % k)
            r = subprocess.run(cli + ["--out-dir", o], capture_output=True, text=True)
            assert r.returncode == 0, r.stderr
            outs.append([open(os.path.join(o, f), encoding="utf-8").read() for f in
                         ("c7-connector-mapping.json", "connectors-c7.bpmn", "mail-config/support.properties")])
        assert outs[0] == outs[1], "output is not deterministic"
        m = json.loads(outs[0][0])
        assert m["release"] == "7.24.0" and m["summary"]["mail_configs"]["SUPPORT"]["primary"]
        props = outs[0][2]
        assert "mail.smtp.host=smtp.example.com" in props and "mail.password=\n" in props and "MAIL_CONFIG" in props
        assert subprocess.run(cli + ["--out-dir", d, "--strict"], capture_output=True).returncode == 4
        assert subprocess.run(cli + ["--out-dir", d, "--process-id", "1 x"], capture_output=True).returncode == 2
        assert subprocess.run(cli + ["--out-dir", d, "--catalog", ex], capture_output=True).returncode == 2
        assert subprocess.run(cli[:3] + [os.path.join(d, "none.json"), "--out-dir", d], capture_output=True).returncode == 2
        return m


def check_runtime():
    """Run the synthetic BPMN on a real Camunda 7.24 engine (both Connect packagings) and check the effects."""
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": fixtures()}, open(ex, "w", encoding="utf-8"))
        subprocess.run([sys.executable, "-I", str(_SKILLS / "pega-connector-to-camunda7" / "scripts" / "c7_map_connectors.py"), ex, "--out-dir", d],
                       capture_output=True, check=True)
        bpmn = os.path.join(d, "connectors-c7.bpmn")
        xml = open(bpmn, encoding="utf-8").read()
        envelope = ('<camunda:inputParameter name="payload"><![CDATA[<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/'
                    'soap/envelope/"><soap:Body><getQuote><symbol>${symbol}</symbol></getQuote></soap:Body></soap:Envelope>'
                    ']]></camunda:inputParameter>\n        ')
        for task in ("Task_GETQUOTE", "Task_SECURE12"):  # complete the SOAP TODO like a user would
            start = xml.index('id="%s"' % task)
            at = xml.index('<camunda:inputParameter name="request-config">', start)
            xml = xml[:at] + envelope + xml[at:]
        open(bpmn, "w", encoding="utf-8").write(xml)
        vars_ = {"customerId": "C 42", "orderId": "O-7", "TraceId": "t1", "lang": "en&de", "Customer": {"FirstName": "Bob",
                 "Email": "bob@example.com"}, "OrderId": "O'7", "pyID": "PAY-1", "Amount": 12.5, "Email": "x@example.com",
                 "Subject": "S", "Text": "plain", "emailfield": "extract", "fetchEmpRequest": {"id": 2},
                 "AccountId": 1, "Region": "EU", "symbol": "ACME"}
        vf = os.path.join(d, "vars.json")
        json.dump(vars_, open(vf, "w"))
        r = subprocess.run([sys.executable, "-I", str(_SKILLS / "camunda7-bpmn" / "scripts" / "validate_bpmn_camunda7.py"), bpmn,
                            "--mapping", os.path.join(d, "c7-connector-mapping.json"), "--vars", vf, "--report-dir", d],
                           capture_output=True, text=True, timeout=1800)
        print(r.stdout)
        for pk in ("plain", "all"):
            rep = json.load(open(os.path.join(d, "c7-runtime-report-%s.json" % pk), encoding="utf-8"))
            assert rep["schema_valid"] is True, rep.get("schema_error")
            assert rep["groovy_script_errors"] == [] and rep["groovy_scripts_compiled"] > 40, rep["groovy_script_errors"]
            t = {x["id"]: x for x in rep["tasks"]}
            # retries + incident (Pega handler flow -> asyncBefore + failedJobRetryTimeCycle R3/PT30S)
            rt = t["Task_FAILING_GET"]["retry"]
            assert rt["attempts"] == 3 and rt["retries_left_after_each_failure"] == [2, 1, 0], rt
            assert 25 <= rt["next_attempt_in_seconds"] <= 35, rt
            assert [i["type"] for i in rt["incidents"]] == ["failedJob"] and "500" in rt["incidents"][0]["message"], rt
            # pyResponseTimeout 1000 ms -> response-timeout 1 s: the 3 s stub answer must be cut off
            sl = t["Task_SLOW_GET"]
            assert len(sl["http"]) == 3, [h["uri"] for h in sl["http"]]  # one request per attempt
            assert not sl["ok"] and re.search(r"(?i)time(d)? ?out", " ".join(sl["error"])), sl["error"]
            # pyFollowRedirects -> redirects-enabled
            nr, rd = t["Task_NOREDIRECT_GET"], t["Task_REDIRECT_GET"]
            assert nr["ok"] and nr["variables_set"]["noRedirectStatus"] == 302 and len(nr["http"]) == 1, nr
            assert rd["ok"] and rd["variables_set"]["redirectStatus"] == 200, rd
            assert [h["uri"] for h in rd["http"]] == ["/api/redirect", "/landed"], rd["http"]
            # SOAP 1.1 / 1.2 headers on the wire
            sq = t["Task_GETQUOTE"]
            assert sq["ok"], sq.get("error")
            sh = sq["http"][0]
            assert sh["method"] == "POST" and sh["headers"]["soapaction"] == "urn:getQuote", sh["headers"]
            assert sh["headers"]["content-type"].startswith("text/xml") and "<symbol>ACME</symbol>" in sh["body"]
            s12 = t["Task_SECURE12"]["http"][0]
            assert "application/soap+xml" in s12["headers"]["content-type"], s12["headers"]
            assert 'action="urn:x"' in s12["headers"]["content-type"] and "soapaction" not in s12["headers"]
            g = t["Task_GETCUSTOMER_GET"]
            assert g["ok"], g
            h = g["http"][0]
            assert h["method"] == "GET" and h["uri"] == "/customers/C%2042/orders/O-7?expand=all&lang=en%26de", h["uri"]
            assert h["headers"]["authorization"] == "Basic dGVzdC1jdXN0YmFzaWNfdXNlcm5hbWU6dGVzdC1jdXN0YmFzaWNfcGFzc3dvcmQ="
            assert h["headers"]["x-trace"] == "t1" and h["headers"]["accept"] == "application/json"
            assert g["variables_set"]["getCustomerStatus"] == 200
            fe = t["Task_FETCHEMP_POST"]
            assert fe["ok"] and fe["http"][0]["body"] == '{"id":2}' and fe["http"][0]["headers"]["content-type"].startswith("application/json")
            fl = t["Task_FAILING_GET"]
            assert not fl["ok"] and "500" in " ".join(fl["error"]), fl  # throw-http-error -> error -> incident
            e1 = t["Task_Email_OrderMail_1"]
            assert e1["ok"] and e1["smtp"][0]["to"] == ["<bob@example.com>"], e1
            data = e1["smtp"][0]["data"]
            assert re.search(r"(?im)^Content-Type: text/html", data), data[:400]
            assert "Your order" in data and "Hi Bob" in data and "PAY-1" in data and "O'7" in data and "${not juel}" in data
            e2 = t["Task_Email_NOTIFY_2"]
            assert e2["ok"] and "plain" in e2["smtp"][0]["data"] and "<cc@example.com>" in e2["smtp"][0]["to"]
            z = t["Task_EXTRACTMAIL"]
            assert z["ok"] and z["http"][0]["uri"] == "/openai/v1/chat/completions" and z["http"][0]["headers"]["api-key"]
            assert z["variables_set"]["Reference"] == "sample-Reference" and z["variables_set"]["Amount"] == "sample-Amount"
            sm = t["Task_SUMMARIZE"]
            assert sm["ok"] and json.loads(sm["http"][0]["body"])["response_format"]["json_schema"]["schema"]["properties"]["items"]
            q = t["Task_LOOKUP_Browse"]
            assert q["ok"] and q["topic"] == "pega.sql.LOOKUP_Browse" and q["worker_inputs"]["sqlParameters"] == [1, "EU"]
        assert r.returncode == 1, "the stub's 500 must make the complete Failing task fail the run"
        # a missing credential must fail the task with a clear message, before any request is sent
        r2 = subprocess.run([sys.executable, "-I", str(_SKILLS / "camunda7-bpmn" / "scripts" / "validate_bpmn_camunda7.py"), bpmn,
                             "--mapping", os.path.join(d, "c7-connector-mapping.json"), "--vars", vf, "--report-dir",
                             os.path.join(d, "unset"), "--packaging", "plain", "--unset-env", "CUSTBASIC_USERNAME"],
                            capture_output=True, text=True, timeout=1800)
        rep = json.load(open(os.path.join(d, "unset", "c7-runtime-report-plain.json"), encoding="utf-8"))
        g = {x["id"]: x for x in rep["tasks"]}["Task_GETCUSTOMER_GET"]
        assert not g["ok"] and not g["http"], g
        assert "environment variable CUSTBASIC_USERNAME is not set" in " ".join(g["error"]), g["error"]
        assert r2.returncode == 1


def main(argv):
    check_isolation()
    check_helpers()
    items, _ = c7.map_all(fixtures(), CATALOG)
    check_conformance(items)
    check_items(items)
    check_bpmn(items)
    # a catalog without an input -> not written, reported
    cat = copy.deepcopy(CATALOG)
    cat["connectors"]["http"]["inputs"].remove("request-config")
    g = by_name(c7.map_all(fixtures(), cat)[0])["APP-INT-CUST GETCUSTOMER"]
    assert "request-config" not in inp(g) and any("request-config" in x for x in g["notes"])
    assert not any(f["camunda7"] == "request-config" for f in g["fields"])
    check_cli()
    if "--runtime" in argv:
        check_runtime()
    print("camunda 7.24 connector mapping tests passed%s" % (" (incl. runtime on a 7.24 engine)" if "--runtime" in argv else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except AssertionError as e:
        import traceback
        traceback.print_exc()
        print("FAILED: %s" % e, file=sys.stderr)
        sys.exit(1)
