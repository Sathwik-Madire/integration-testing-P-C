#!/usr/bin/env python3
"""Tests for the Pega -> Camunda 8 connector mapping (tools/c8_9_tools/map_connectors.py and tools/c8_9_tools/connector_map_*.py).

Uses a SYNTHETIC parser extract (no customer data) that covers every mapper: REST (path parameters, auth-profile
types, GET without body, Global Resource Setting URL), HTTP, SOAP, SQL, GenAI, JMS/MQ (no out-of-the-box),
e-mail send steps, notifications, unused e-mail accounts and Kafka. Checks bindings against the catalog for every
version in it, determinism, dropped bindings and CLI exit codes.

Usage: test_map_connectors.py          Exit codes: 0 pass | 1 failure
"""
import copy
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = CONN_DIR
sys.path.insert(0, TOOLS)

import connector_map_common as cm  # noqa: E402
import connector_map_jsp as jsp  # noqa: E402
import connector_map_sql as msql  # noqa: E402
import connector_map_template as tm  # noqa: E402
import map_connectors as mc  # noqa: E402

CATALOG = json.load(open(cm.DEFAULT_CATALOG, encoding="utf-8"))


def item(cls, name, summary, props=None, ruleset="App"):
    return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": ruleset, "summary": summary,
            "properties": props or {}}


def extract():
    rest = item("RULE-CONNECT-REST", "MYAPP-INT-CUST GETCUSTOMER", {
        "type": "REST", "class": "MyApp-Int-Cust", "url": "https://api.example.com/customers/{customerId}/orders/{orderId}",
        "auth_profile": "CustBasic", "use_authentication": "true", "timeout_ms": "1500", "methods_configured": ["GET"],
        "method_details": {"GET": {"headers": [{"name": "Accept", "from": "Constant", "key": "application/json"},
                                               {"name": "X-Trace", "from": "Clipboard", "key": ".TraceId"}],
                                   "query": [{"name": "expand", "from": "Constant", "key": "all"}]}},
        "service_name": "GetCustomer", "follow_redirects": "false", "handler_flow": "ConnectionProblem"})
    grs = item("RULE-CONNECT-REST", "MYAPP-INT-X CALLGRS", {"type": "REST", "class": "MyApp-Int-X",
                                                            "url": "=D_Settings.BaseURL", "methods_configured": ["DELETE"]})
    http = item("RULE-CONNECT-HTTP", "MYAPP-INT-H POSTXML", {"type": "HTTP", "class": "MyApp-Int-H",
                                                            "url": "https://legacy.example.com/x", "methods_configured": ["POST"]})
    soap = item("RULE-CONNECT-SOAP", "MYAPP-INT-S GETQUOTE", {"type": "SOAP", "timeout_ms": "20000"},
                {"pyEndpointURL": "https://soap.example.com/ws", "pySOAPVersion": "SOAP 1.1", "pySOAPAction": "urn:getQuote"})
    sql = item("RULE-CONNECT-SQL", "MYAPP-DATA-ACCT LOOKUP", {"type": "SQL"},
               {"pyBrowseSQL": "SELECT * FROM acct WHERE id = {.AccountId} AND region = {Param.Region}"})
    jms = item("RULE-CONNECT-JMS", "MYAPP-INT-Q SENDPAYMENT", {"type": "JMS"})
    mq = item("RULE-CONNECT-MQ", "MYAPP-INT-Q SENDMQ", {"type": "MQ"})
    genai = item("RULE-CONNECT-GENERATIVEAI", "MYAPP-WORK SUMMARIZE", {"type": "GenerativeAI", "service_name": "Summarize",
        "genai": {"model_id": "openai/GPT-4o/2024", "provider": "openai", "model_name": "gpt-4o",
                  "model_parameters": {"temperature": "0.5", "max_tokens": "300", "seed": "7"},
                  "system_prompt": "pzDefaultSystemPrompt", "user_prompt": "Summarize the case notes in two sentences",
                  "response_fields": ["Summary", "Sentiment"], "response_entity": "List"}})
    act = item("RULE-OBJ-ACTIVITY", "MYAPP-WORK NOTIFYCUSTOMER", {"class": "MyApp-Work", "calls": [
        {"step": 3, "kind": "email", "activity": "SendSimpleEmail",
         "params": {"EmailAccount": "Support", "To": ".Customer.Email", "Subject": "\"Your order\"", "CorrName": "OrderMail"}},
        {"step": 4, "kind": "email", "activity": "SendSimpleEmail",
         "params": {"EmailAccount": "Missing", "To": "Param.Email", "Message": "Param.Text"}}]})
    corr = item("RULE-OBJ-CORR", "MYAPP-WORK ORDERMAIL!EMAIL", {"stream_name": "OrderMail"},
                {"pySourceStream": '<p>Hi <pega:reference name=".Customer.FirstName"></pega:reference>,\n'
                                   'order "<pega:reference name=".OrderId" />" ships.</p>'})
    acct = item("DATA-EMAILACCOUNT", "SUPPORT!NOTIFY", {"account_name": "Support", "address": "support@example.com",
                                                         "send": {"protocol": "smtp", "host": "smtp.example.com", "port": "465"}})
    unused = item("DATA-EMAILACCOUNT", "OTHER!NOTIFY", {"account_name": "Other", "address": "other@example.com",
                                                         "send": {"protocol": "smtp", "host": "smtp.example.com", "port": "25"}})
    notif = item("RULE-NOTIFICATION", "MYAPP-WORK CASEDONE", {"subject": "Case done", "show_in_user_preference": "true",
        "channels": {"Email": {"pyEnableChannel": "true", "pyCorrespondence": "OrderMail", "pySubject": "CaseDoneSubject",
                               "default_frequency": "DIGEST"}, "Gadget": {"pyEnableChannel": "true"}}})
    prof = item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "CUSTBASIC", {}, {"pyAuthenticationType": "Basic"})
    kafka = item("DATA-ADMIN-KAFKA", "EVENTS", {}, {"pyHostPortList": [{"pyHost": "k1", "pyPort": "9092"},
                                                                       {"pyHost": "k2", "pyPort": "9092"}]})
    # REST method only on the calling data page; GenAI on Azure OpenAI
    emp = item("RULE-CONNECT-REST", "MYAPP-INT-EMP FETCHEMP", {
        "type": "REST", "class": "MyApp-Int-Emp", "url": "https://hr.example.com/api/emp", "timeout_ms": "30000",
        "service_name": "FetchEmp", "use_authentication": "false", "status_value_property": ".pyStatusValue",
        "status_message_property": ".pyStatusMessage", "methods_configured": [],
        "method_details": {"POST": {"query": [{"name": "Id", "from": "Clipboard", "key": ".request.query_POST.Id"}],
                                    "body": [{"name": "Request Mapping", "from": "JSON", "key": ".request.body_POST"}],
                                    "response": [{"name": "Response Message", "to": "JSON", "key": ".response_POST"}]}}})
    dp = item("RULE-DECLARE-PAGES", "D_FETCHEMP", {"sources": [{
        "source": "Connector", "connector_type": "Rule-Connect-REST", "connector_class": "MyApp-Int-Emp",
        "connector_name": "FetchEmp", "method": "POST", "request_data_transform": "FetchEmpRequestPOST",
        "response_data_transform": "FetchEmpResponsePOST"}]})
    azure = item("RULE-CONNECT-GENERATIVEAI", "MYAPP-WORK EXTRACTMAIL", {"type": "GenerativeAI", "service_name": "ExtractMail",
        "genai": {"model_id": "azure/openai/model-x/2025-01-01", "provider": "azure",
                  "model_parameters": {"temperature": "0.2"}, "system_prompt": "pzDefaultSystemPrompt",
                  "customize_system_prompt": "false", "user_prompt": "emailfield",
                  "response_fields": ["Reference", "Amount"], "response_entity": "Single"}})
    return {"connectors": [rest, grs, http, soap, sql, jms, mq, genai, emp, azure], "integration_activities": [act],
            "correspondence": [corr], "email_accounts": [acct, unused], "notifications": [notif],
            "auth_profiles": [prof], "kafka_configs": [kafka], "data_pages": [dp]}


def by_name(items):
    return {i["pega"]["name"]: i for i in items}


def inputs(it):
    return dict(it["_task"].inputs)


def conformance(items, version):
    """Every written input exists in that version's template, is active and valid there, Number/Boolean are FEEL,
    complete items satisfy every required input and have nothing unresolved, and element ids are unique."""
    cat = CATALOG["connectors"]
    for it in items:
        if it["camunda"]:
            allowed = set(cat[it["camunda"]["connector"]]["versions"][version]["inputs"])
            bad = [k for k, _ in it["_task"].inputs if k not in allowed]
            assert not bad, (version, it["pega"]["name"], bad)
            assert it["camunda"]["template_version"] == cat[it["camunda"]["connector"]]["versions"][version]["template_version"]
            bad = [f for f in it["template_check"] if not f.startswith("required input")]
            assert not bad, (version, it["pega"]["name"], bad)
            if it["complete"]:
                assert it["template_check"] == [], (version, it["pega"]["name"], it["template_check"])
            for k, v in it["_task"].inputs:
                p = tm.Template(it["_task"].info).props_for(k, dict(it["_task"].inputs))[0]
                if p and p[0].get("type") in ("Number", "Boolean") and "{{secrets." not in v:
                    assert v.startswith("="), (version, k, v)
        assert not (it["complete"] and it["unresolved"]), it["pega"]["name"]
    ids = [it["element_id"] for it in items]
    assert len(ids) == len(set(ids)), ids


def check_version(version):
    items = mc.map_all(extract(), CATALOG, version)
    conformance(items, version)
    n = by_name(items)

    r = n["MYAPP-INT-CUST GETCUSTOMER"]
    i = inputs(r)
    assert r["match"] == "one_to_one" and r["complete"], r["unresolved"]
    assert i["method"] == "GET" and "body" not in i
    assert i["url"] == '="https://api.example.com/customers/" + string(customerId) + "/orders/" + string(orderId)', i["url"]
    assert i["headers"] == '={"Accept": "application/json", "X-Trace": TraceId}', i["headers"]
    assert i["queryParameters"] == '={"expand": "all"}'
    assert i["authentication.type"] == "basic" and i["authentication.password"] == "{{secrets.CUSTBASIC_PASSWORD}}"
    assert i["connectionTimeoutInSeconds"] == "=2" and i["readTimeoutInSeconds"] == "=2"  # 1500 ms rounded up, FEEL number
    assert i.get("followRedirects") == "=false"
    assert r["_task"].headers["retryBackoff"] == "PT30S"

    g = n["MYAPP-INT-X CALLGRS"]
    assert not g["complete"] and "url" not in inputs(g) and any("Global Resource Setting" in u for u in g["unresolved"])
    assert any("not in the archive" in u for u in g["unresolved"]) is False  # no auth profile asked -> noAuth
    assert inputs(g)["authentication.type"] == "noAuth"
    nr = item("RULE-CONNECT-REST", "MYAPP-INT-Y NOPROFILE", {"type": "REST", "class": "MyApp-Int-Y", "url": "https://y",
                                                              "auth_profile": "Gone", "methods_configured": ["GET"]})
    ex = extract()
    ex["connectors"].append(nr)
    y = by_name(mc.map_all(ex, CATALOG, version))["MYAPP-INT-Y NOPROFILE"]
    assert "authentication.type" not in inputs(y), "template default noAuth must not hide a missing profile"
    assert not y["complete"] and any("'Gone' is not in the archive" in u for u in y["unresolved"])

    h = n["MYAPP-INT-H POSTXML"]
    assert h["match"] == "partial" and inputs(h)["method"] == "POST" and inputs(h)["body"] == "=postxmlRequest"

    s = n["MYAPP-INT-S GETQUOTE"]
    i = inputs(s)
    assert s["camunda"]["template_id"] == "io.camunda:soap" and i["serviceUrl"] == "https://soap.example.com/ws"
    assert i["soapVersion.version"] == "1.1" and i["soapVersion.soapAction"] == "urn:getQuote"
    assert i["connectionTimeoutInSeconds"] == "=20" and not s["complete"]  # body must be copied by hand

    q = n["MYAPP-DATA-ACCT LOOKUP"]
    i = inputs(q)
    assert i["data.query"] == "SELECT * FROM acct WHERE id = ? AND region = ?", i["data.query"]
    assert i["data.variables"] == "=[AccountId, Region]" and i["data.returnResults"] == "=true"
    assert "database" not in i, "template default POSTGRESQL must not be written for an unknown database"
    assert q["match"] == "partial" and q["camunda"]["job_type"] == "io.camunda:connector-jdbc:1"

    j = n["MYAPP-INT-Q SENDPAYMENT"]
    assert j["match"] == "no_ootb" and j["camunda"] is None and j["job_worker_type"] == "pega.jms.SENDPAYMENT"
    assert [a["connector"] for a in j["alternatives"]] == ["rabbitmq", "aws_sqs", "kafka"]
    assert n["MYAPP-INT-Q SENDMQ"]["match"] == "no_ootb"

    a = n["MYAPP-WORK SUMMARIZE"]
    i = inputs(a)
    assert i["provider.type"] == "openai" and i["provider.openai.model.model"] == "gpt-4o"
    assert i["provider.openai.model.parameters.temperature"] == "=0.5"
    assert i["provider.openai.model.parameters.maxCompletionTokens"] == "=300"
    assert any("seed=7" in x for x in a["notes"])
    assert i["data.userPrompt.prompt"] == '="Summarize the case notes in two sentences"'  # literal -> FEEL string (feel: required)
    assert '"items": {"type": "array"' in i["data.response.format.schema"]  # List -> array
    assert a["complete"]

    e = n["MYAPP-WORK NOTIFYCUSTOMER step 3 -> SendSimpleEmail(OrderMail)"]
    i = inputs(e)
    assert e["complete"] and i["data.smtpConfig.smtpHost"] == "smtp.example.com"
    assert i["data.smtpConfig.smtpCryptographicProtocol"] == "SSL" and i["data.smtpConfig.smtpPort"] == "=465"
    if version == "8.10":  # template v8 has attachments: Modeler writes the hidden expression and mode "none"
        assert i["data.smtpAction.attachments"].startswith("=if ") and             i["data.smtpAction.data_smtpAction_attachments_documentMode"] == "none"
    else:
        assert "data.smtpAction.attachments" not in i
    assert i["data.smtpAction.to"] == "=Customer.Email" and i["data.smtpAction.subject"] == '="Your order"'
    assert i["data.smtpAction.from"] == "support@example.com" and i["data.smtpAction.contentType"] == "HTML"
    assert i["data.smtpAction.htmlBody"] == ('="<p>Hi " + (if Customer.FirstName = null then "" else string(Customer.FirstName))'
                                            ' + ", order \\"" + (if OrderId = null then "" else string(OrderId)) + '
                                            '"\\" ships.</p>"'), i["data.smtpAction.htmlBody"]
    m = n["MYAPP-WORK NOTIFYCUSTOMER step 4 -> SendSimpleEmail()"]
    assert not m["complete"] and inputs(m)["data.smtpAction.body"] == "=Text"
    assert "EMAIL_MISSING_PASSWORD" in m["secrets"]

    nt = n["MYAPP-WORK CASEDONE"]
    assert nt["match"] == "partial" and inputs(nt)["data.smtpAction.subject"] == '="Case done"' and not nt["complete"]
    assert any("recipients: not stored on the notification rule" in u for u in nt["unresolved"])
    assert any("names no e-mail account" in u for u in nt["unresolved"])
    assert any("DIGEST" in u for u in nt["unresolved"]) and any("Users can change" in x for x in nt["notes"])
    assert any("subject field value 'CaseDoneSubject'" in x for x in nt["notes"])
    assert inputs(nt)["data.smtpAction.to"] == "=casedoneRecipients" and "EMAIL_DEFAULT_PASSWORD" in nt["secrets"]
    # sender: Pega's standard lookup - Notify account named after the class group (longest class prefix), else Default
    ex = extract()
    grp = item("DATA-EMAILACCOUNT", "MYAPP-WORK!NOTIFY", {"account_name": "MyApp-Work", "address": "app@example.com",
                                                          "send": {"protocol": "smtp", "host": "smtp.app.example", "port": "587"}})
    dflt = item("DATA-EMAILACCOUNT", "DEFAULT!NOTIFY", {"account_name": "Default", "address": "d@example.com",
                                                        "send": {"protocol": "smtp", "host": "smtp.d.example", "port": "25"}})
    for accts, host, chosen in (([grp, dflt], "smtp.app.example", "MYAPP-WORK!NOTIFY"),
                                ([dflt], "smtp.d.example", "DEFAULT!NOTIFY")):
        ex["email_accounts"] = accts
        r = by_name(mc.map_all(ex, CATALOG, version))
        g = r["MYAPP-WORK CASEDONE"]
        assert inputs(g)["data.smtpConfig.smtpHost"] == host, inputs(g)
        assert not any("names no e-mail account" in u for u in g["unresolved"])
        assert any("standard lookup" in x for x in g["notes"])
        assert chosen not in r  # the account is used by the notification: no account-only item

    h = n["MYAPP-INT-H POSTXML"]
    assert any("XML Stream" in u for u in h["unresolved"]) and any("Parse XML" in u for u in h["unresolved"])
    assert any("deprecated since Pega 8.6" in x for x in h["notes"]) and not h["complete"]
    o = n["OTHER!NOTIFY"]
    assert inputs(o)["data.smtpConfig.smtpCryptographicProtocol"] == "NONE" and not o["complete"]
    assert "SUPPORT!NOTIFY" not in n  # used by a send step, so no account-only item

    f = n["MYAPP-INT-EMP FETCHEMP"]
    i = inputs(f)
    assert f["complete"] and f["invoked_by"] == ["data page D_FETCHEMP"]
    assert i["method"] == "POST" and i["body"] == "=fetchEmpRequest" and i["authentication.type"] == "noAuth"
    assert f["fields"][0]["pega"] == "HTTP method (data page)" and i["queryParameters"] == '={"Id": Id}'
    assert "Provide process variables Id before this task" in " | ".join(f["notes"])
    assert f["_task"].headers["resultExpression"] == "={fetchEmpResponse: response.body, fetchEmpStatus: response.status}"
    notes = " | ".join(f["notes"])
    assert "FetchEmpRequestPOST" in notes and "FetchEmpResponsePOST" in notes and ".pyStatusValue" in notes
    z = n["MYAPP-WORK EXTRACTMAIL"]
    i = inputs(z)
    assert i["provider.type"] == "azureOpenAi" and i["provider.azureOpenAi.model.deploymentName"] == "model-x"
    assert i["provider.azureOpenAi.endpoint"] == "{{secrets.GENAI_AZUREOPENAI_ENDPOINT}}"
    assert i["provider.azureOpenAi.authentication.apiKey"] == "{{secrets.GENAI_AZUREOPENAI_API_KEY}}"
    assert i["provider.azureOpenAi.model.parameters.temperature"] == "=0.2" and i["data.userPrompt.prompt"] == "=emailfield"
    assert i["data.response.format.type"] == "json" and i["data.response.format.schemaName"] == "ExtractMail"
    assert not z["complete"] and "Azure OpenAI deployment" in z["unresolved"][0]  # own Azure deployment needed

    k = n["EVENTS"]
    assert inputs(k)["topic.bootstrapServers"] == "k1:9092,k2:9092" and k["match"] == "partial"

    ids = [it["element_id"] for it in items]
    assert len(ids) == len(set(ids))
    return items


def edge_extract():
    c = "RULE-CONNECT-"
    conns = [
        item(c + "REST", "E NOMETHOD", {"type": "REST", "class": "E", "url": "https://e/x"}),
        item(c + "REST", "E PROXY", {"type": "REST", "class": "E", "url": "https://e/p", "methods_configured": ["PUT"],
                                     "use_proxy": "true", "execution_mode": "queue", "request_headers": {"A": "b"}}),
        item(c + "REST", "E NOURL", {"type": "REST", "class": "E", "methods_configured": ["PATCH"]}),
        item(c + "REST", "E NTLM", {"type": "REST", "class": "E", "url": "https://e/n", "methods_configured": ["GET"],
                                    "auth_profile": "Ntlm", "use_authentication": "true"}),
        item(c + "REST", "E APIKEY", {"type": "REST", "class": "E", "url": "https://e/k", "methods_configured": ["GET"],
                                      "auth_profile": "Key", "use_authentication": "true"}),
        item(c + "REST", "E OAUTH", {"type": "REST", "class": "E", "url": "https://e/o", "methods_configured": ["POST"],
                                     "auth_profile": "OAuthProf", "use_authentication": "true"}),
        item(c + "REST", "F NOMETHOD", {"type": "REST", "class": "F", "url": "https://f/x"}),  # same short name -> id suffix
        item(c + "SOAP", "E NOURLSOAP", {"type": "SOAP", "use_authentication": "true"}, {"pySOAPVersion": "1.2"}),
        item(c + "SQL", "E NOSQL", {"type": "SQL"}),
        item(c + "FILE", "E WRITEFILE", {"type": "FILE", "url": "sftp://host/in"}),
        item(c + "CASSANDRA", "E CQL", {"type": "Cassandra"}),
        item(c + "MCP", "E TOOLS", {"type": "MCP"}),
        item(c + "REST", "E SETTINGURL", {"type": "REST", "class": "E-S", "base_url_setting": "Lib!BaseURL",
                                          "url_path": "/api/v1/items", "methods_configured": ["GET"]}),
        item(c + "REST", "E SETTINGPARAM", {"type": "REST", "class": "E-S", "base_url_setting": "Lib!BaseURL",
                                            "url_path": "/api/{itemId}/x", "methods_configured": ["GET"]}),
    ]
    for prov, model in (("aws", "anthropic.claude"), ("google", "gemini-2.0"), ("anthropic", "claude-x"), ("ibm", "granite")):
        conns.append(item(c + "GENERATIVEAI", "E GEN_" + prov.upper(), {"type": "GenerativeAI", "genai": {
            "provider": prov, "model_name": model, "model_id": "%s/x/%s/1" % (prov, model),
            "model_parameters": {"temperature": "0.1", "topK": "5", "max_tokens": "50"},
            "customize_system_prompt": "true" if prov == "aws" else "false", "system_prompt": "MySystemPrompt",
            "user_prompt": None if prov == "google" else ".Question", "pii_masking": "true"}}))
    act = item("RULE-OBJ-ACTIVITY", "E SEND", {"class": "E", "calls": [
        {"step": 1, "kind": "email", "activity": "SendSimpleEmail", "params": {"EmailAccount": "Pop", "CorrName": "Nope"}},
        {"step": 2, "kind": "email", "activity": "CorrNew", "params": {"EmailAccount": "Bare", "To": "x@example.com",
                                                                        "CorrName": "Weird"}},
        {"step": 3, "kind": "email", "activity": "SendSimpleEmail", "params": {"EmailAccount": "Bare", "To": "Param.To"}},
        {"step": 4, "kind": "connector", "method": "Connect-REST", "connector_name": "NOMETHOD", "params": {}},
        {"step": 5, "kind": "email", "activity": "SendSimpleEmail",
         "params": {"EmailAccount": "Bare", "To": "Param.To", "CorrName": "Empty", "SendDiscreteMails": "true"}},
        {"step": 6, "kind": "email", "activity": "SendSimpleEmail",
         "params": {"EmailAccount": "Bare", "To": "Param.To", "CorrName": "CaseId"}},
        {"step": 7, "kind": "email", "activity": "MyMailer", "activity_source": "application activity",
         "params": {"EmailAccount": '"Bare"', "To": '"a@example.com,b@example.com"', "Subject": '"Hello"',
                    "CorrName": '"WithFragments"'}}]})
    corr = item("RULE-OBJ-CORR", "E WEIRD!EMAIL", {"stream_name": "Weird"},
                {"pySourceStream": '<p><pega:reference name="$this(1).bad"></pega:reference><pega:when name="x"></p>'})
    corrs = [corr, item("RULE-OBJ-CORR", "E EMPTY!EMAIL", {"stream_name": "Empty"}, {"pySourceStream": "  "}),
             item("RULE-OBJ-CORR", "E CASEID!EMAIL", {"stream_name": "CaseId"},
                  {"pySourceStream": 'Case <pega:reference name="pyID"/>'}),
             item("RULE-OBJ-CORR", "E WITHFRAGMENTS!EMAIL", {"stream_name": "WithFragments"},
                  {"pySourceStream": '<p>Hi</p><pega:include name="Footer.Email" type="Rule-Corr-Fragment"></pega:include>'
                                     '<pega:include name="pyBuiltIn.Email" type="Rule-Corr-Fragment"/>'
                                     '<pega:include name="Scripted.Email" type="Rule-Corr-Fragment"/>'})]
    frags = [item("RULE-CORR-FRAGMENT", "FOOTER EMAIL", {"stream_name": "Footer"},
                  {"pySourceStream": '<p>Case <pega:reference name="pyWorkPage.CaseURL"/></p>'
                                     '<pega:include name="Inner.Email" type="Rule-Corr-Fragment"/>'}),
             item("RULE-CORR-FRAGMENT", "INNER EMAIL", {"stream_name": "Inner"}, {"pySourceStream": "<i>inner</i>"}),
             item("RULE-CORR-FRAGMENT", "SCRIPTED EMAIL", {"stream_name": "Scripted"},
                  {"pySourceStream": '<% String u = tools.getParamValue("u"); %><a href="<%=u%>">x</a>'})]
    dps = [item("RULE-DECLARE-PAGES", "D_ABSENT", {"sources": [{"source": "Connector", "connector_type": "Rule-Connect-REST",
                                                                "connector_class": "Lib-Int-Absent", "connector_name": "Absent",
                                                                "method": "POST"}]})]
    accts = [item("DATA-EMAILACCOUNT", "POP!NOTIFY", {"account_name": "Pop", "send": {"protocol": "pop3"}}),
             item("DATA-EMAILACCOUNT", "BARE!NOTIFY", {"account_name": "Bare", "send": {"protocol": "smtp"}})]
    profs = [item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "NTLM", {}, {"pyAuthenticationType": "NTLM"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "KEY", {}, {"pyAuthType": "API Key"}),
             item("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "OAUTHPROF", {}, {"pyType": "OAuth 2.0"})]
    notif_off = item("RULE-NOTIFICATION", "E QUIET", {"channels": {"Email": {"pyEnableChannel": "false"}}})
    return {"connectors": conns, "integration_activities": [act], "correspondence": corrs, "email_accounts": accts,
            "auth_profiles": profs, "kafka_configs": [item("DATA-ADMIN-KAFKA", "BARE", {}, {})],
            "notifications": [notif_off], "correspondence_fragments": frags, "data_pages": dps}


def check_edge_cases(version):
    """Every branch the reference archive does not reach: missing values, other auth types and GenAI providers,
    no-out-of-the-box types, MCP, unconvertible correspondence, a connector missing from the target version."""
    items = mc.map_all(edge_extract(), CATALOG, version)
    conformance(items, version)
    n = by_name(items)

    def u(name):
        return " | ".join(n[name]["unresolved"])

    assert "HTTP method not found" in u("E NOMETHOD") and "method" not in inputs(n["E NOMETHOD"])
    assert n["E NOMETHOD"]["invoked_by"] == ["activity E SEND step 4"]
    assert n["E NOMETHOD"]["element_id"] != n["F NOMETHOD"]["element_id"]
    p = n["E PROXY"]
    assert "proxy" in u("E PROXY") and any("execution mode 'queue'" in x for x in p["notes"])
    assert inputs(p)["headers"] == '={"A": "b"}' and inputs(p)["body"] == "=proxyRequest"
    assert "endpoint URL not in the rule" in u("E NOURL") and "url" not in inputs(n["E NOURL"])
    assert "no REST connector equivalent" in u("E NTLM") and "authentication.type" not in inputs(n["E NTLM"])
    k = inputs(n["E APIKEY"])
    assert k["authentication.type"] == "apiKey" and k["authentication.value"] == "{{secrets.KEY_API_KEY}}"
    assert "API key header/parameter name" in u("E APIKEY")
    o = inputs(n["E OAUTH"])
    assert o["authentication.type"] == "oauth-client-credentials-flow"
    assert o["authentication.clientSecret"] == "{{secrets.OAUTHPROF_CLIENT_SECRET}}"

    s = n["E NOURLSOAP"]
    assert inputs(s)["soapVersion.version"] == "1.2" and "soapVersion.soapAction" not in inputs(s)
    assert "service endpoint URL" in u("E NOURLSOAP") and "WS-Security" in u("E NOURLSOAP")
    assert "authentication.authentication" not in inputs(s)
    assert "SQL statement not found" in u("E NOSQL")
    f = n["E WRITEFILE"]
    assert f["match"] == "no_ootb" and f["fields"][0]["pega_value"] == "sftp://host/in"
    assert [a["connector"] for a in f["alternatives"]] == ["aws_s3", "azure_blob", "gcs"]
    assert n["E CQL"]["alternatives"] == [] and n["E CQL"]["job_worker_type"] == "pega.cassandra.CQL"
    assert n["E TOOLS"]["camunda"]["connector"] == "mcp_remote" and "MCP server URL" in u("E TOOLS")

    b = inputs(n["E GEN_AWS"])
    assert b["provider.type"] == "bedrock"
    assert b["provider.bedrock.authentication.accessKey"] == "{{secrets.GENAI_BEDROCK_ACCESS_KEY}}"
    assert "custom system prompt 'MySystemPrompt'" in u("E GEN_AWS") and "Bedrock model id" in u("E GEN_AWS")
    assert "provider.bedrock.model.parameters.topK" not in b  # Bedrock has no topK input: dropped and reported
    g = inputs(n["E GEN_GOOGLE"])
    assert g["provider.type"] == "google-vertex-ai" and g["provider.googleVertexAi.model.model"] == "gemini-2.0"
    assert g["provider.googleVertexAi.model.parameters.maxOutputTokens"] == "=50"
    assert g["provider.googleVertexAi.model.parameters.topK"] == "=5"
    assert "user prompt not in the rule" in u("E GEN_GOOGLE") and g["data.response.format.type"] == "text"
    a = inputs(n["E GEN_ANTHROPIC"])
    assert a["provider.type"] == "anthropic" and a["provider.anthropic.model.parameters.maxTokens"] == "=50"
    assert a["data.userPrompt.prompt"] == "=Question" and a["data.systemPrompt.prompt"].startswith('="You are a helpful')
    assert any("PII masking" in x for x in n["E GEN_ANTHROPIC"]["notes"])
    i = inputs(n["E GEN_IBM"])
    assert "provider.type" not in i and "no AI Agent provider" in u("E GEN_IBM")

    e1 = " | ".join(n["E SEND step 1 -> SendSimpleEmail(Nope)"]["unresolved"])
    assert "not SMTP" in e1 and "recipient (To) not set" in e1 and "correspondence 'Nope' is not in the archive" in e1
    e2 = n["E SEND step 2 -> CorrNew(Weird)"]
    msgs = " | ".join(e2["unresolved"])
    assert "SMTP host not in the e-mail account" in msgs and "sender address not in" in msgs
    assert "'$this(1).bad' was not converted" in msgs and "<pega:when" in msgs
    assert inputs(e2)["data.smtpAction.to"] == '="x@example.com"'
    e3 = " | ".join(n["E SEND step 3 -> SendSimpleEmail()"]["unresolved"])
    assert "no correspondence or message on the step" in e3
    e5 = n["E SEND step 5 -> SendSimpleEmail(Empty)"]
    assert "'Empty' has an empty body" in " | ".join(e5["unresolved"])
    loop = e5["_task"].loop  # SendDiscreteMails=true -> one mail per recipient (sequential multi-instance)
    assert loop and loop[1] == "recipient" and loop[2] is True and 'split(To, "[,;]")' in loop[0], loop
    assert inputs(e5)["data.smtpAction.to"] == "=recipient"
    assert "multiInstanceLoopCharacteristics" in e5["bpmn_fragment"] and 'isSequential="true"' in e5["bpmn_fragment"]
    e6 = n["E SEND step 6 -> SendSimpleEmail(CaseId)"]
    assert inputs(e6)["data.smtpAction.htmlBody"] == '="Case " + (if pyID = null then "" else string(pyID))'
    assert any("pyID is the Pega case id" in x for x in e6["notes"])
    assert "E QUIET" not in n  # e-mail channel disabled -> no task
    su = n["E SETTINGURL"]
    assert inputs(su)["url"] == "{{secrets.PEGA_SETTING_LIB_BASEURL}}/api/v1/items" and su["complete"], su["unresolved"]
    assert "PEGA_SETTING_LIB_BASEURL" in su["secrets"] and any("application setting 'Lib!BaseURL'" in x for x in su["notes"])
    sp = inputs(n["E SETTINGPARAM"])
    assert sp["url"] == '="{{secrets.PEGA_SETTING_LIB_BASEURL}}/api/" + string(itemId) + "/x"', sp["url"]
    e7 = n["E SEND step 7 -> MyMailer(WithFragments)"]
    i7 = inputs(e7)
    assert i7["data.smtpAction.to"] == '="a@example.com,b@example.com"' and i7["data.smtpAction.subject"] == '="Hello"'
    body = i7["data.smtpAction.htmlBody"]
    assert "<p>Hi</p>" in body and "string(CaseURL)" in body and "<i>inner</i>" in body, body  # fragments inlined
    assert any("Footer, Inner" in x for x in e7["notes"]), e7["notes"]
    u7 = " | ".join(e7["unresolved"])
    assert "fragment 'pyBuiltIn' is not in the archive" in u7 and "JSP" not in u7, u7  # the JSP is translatable
    assert '<a href=\\"" + (if u = null then "" else string(u)) + "\\">x</a>' in body, body
    assert "'Bare'" not in u7 or "is not in the archive" not in u7  # quoted account name resolved
    miss = mc.missing_connector_rules(edge_extract())
    assert [m["connector_name"] for m in miss] == ["Absent"] and miss[0]["called_by"] == "data page D_ABSENT", miss
    ex = edge_extract()
    ex["integration_activities"] = [item("RULE-OBJ-ACTIVITY", "E LIST", {"calls": [
        {"step": 2, "kind": "connector", "method": "RDB-List", "connector_class": "RULE-CONNECT-SQL",
         "connector_name": "GoneSQL"}]})]
    m = [x for x in mc.missing_connector_rules(ex) if x["connector_name"] == "GoneSQL"]
    assert m == [{"connector_type": "Rule-Connect-SQL", "connector_name": "GoneSQL",
                  "called_by": "activity E LIST step 2 (RDB-List)"}], m
    assert "bootstrap servers" in u("BARE") and "topic" in u("BARE")

    # a connector the target version does not ship -> no_ootb, never a task bound to a wrong template
    cat = copy.deepcopy(CATALOG)
    cat["connectors"]["soap"]["versions"][version] = None
    s = by_name(mc.map_all(edge_extract(), cat, version))["E NOURLSOAP"]
    assert s["match"] == "no_ootb" and s["camunda"] is None and "not shipped in Camunda" in s["notes"][0]
    assert "modelerTemplate" not in s["bpmn_fragment"]
    for key in ("rest", "jdbc", "email", "kafka", "ai_agent", "mcp_remote"):  # same path in every mapper
        cat = copy.deepcopy(CATALOG)
        cat["connectors"][key]["versions"][version] = None
        for ex in (extract(), edge_extract()):
            got = mc.map_all(ex, cat, version)
            mc.build_bpmn(got, "P", version)  # must serialize (job type set)
            assert all(it["camunda"] is None or it["camunda"]["connector"] != key for it in got), key
            assert all(it["_task"].job_type for it in got), key


def test_helpers():
    assert cm.camel("POSTXML") == "postxml" and cm.camel("Get Order-details") == "getOrderDetails"
    assert cm.camel("") == "value" and cm.camel("9lives") == "v9lives" and cm.ident("9 x!") == "_9_x"
    assert cm.secret("a-b", "c d") == "{{secrets.A_B_C_D}}"
    assert cm.pega_ref_to_feel("Param.X") == "X" and cm.pega_ref_to_feel(".A.B(2).C") == "A.B.C"
    assert cm.pega_ref_to_feel("literal") is None and cm.pega_ref_to_feel(".bad-name") is None
    assert cm.value_to_feel('"quoted"') == ('="quoted"', "literal")
    assert cm.timeout_seconds("999") == 1 and cm.timeout_seconds("x") is None and cm.timeout_seconds(None) is None
    assert cm.first({"a": "", "b": "v"}, "a", "b") == ("b", "v") and cm.first({}, "a") == (None, None)
    assert cm.correspondence_to_feel("") == ('=""', [], [])
    assert cm.feel_str('a"b\\c\n') == '"a\\"b\\\\c\\n"'


def test_jsp():
    """connector_map_jsp: exact translation of the whitelisted JSP subset, everything else reported."""
    read = '(if %s = null then "" else string(%s))'
    tpl = ('<% String U = tools.getStepPage().getString("Url"); %>'
           '<% if (U != null && !U.equals("")) { %><a href="<%=U%>"><%=tools.getStepPage().getString("Label")%></a>'
           '<% } else if ("x".equals(U) || U.isEmpty()) { %>none<% } else { %><%= "lit" %><% } %>'
           '<%-- comment --%> Dear <pega:reference name=".Name"/>')
    e, refs, bad = jsp.template_to_feel(tpl)
    u = read % ("Url", "Url")
    want = ('=(if ((%s != null) and (%s != "")) then "<a href=\\"" + %s + "\\">" + %s + "</a>" else '
            '(if ((%s = "x")) or ((%s = "")) then "none" else "lit")) + " Dear " + %s'
            % (u, u, u, read % ("Label", "Label"), u, u, read % ("Name", "Name")))
    assert e == want, e
    assert refs == ["Label", "Name", "Url"] and bad == []
    e, refs, bad = jsp.template_to_feel('<%= tools.getParamValue("Who") %><% if (!U.isEmpty()) { %>x<% } %>')
    assert bad and "JSP not in the translatable subset" in bad[-1]  # U never declared
    for t in ('<% if ((A != null)) { %>x<% } %>', '<% int n = 1; %>', '<% if (A != null) { %>x', '<% } %>',
              '<%= tools.getStepPage().getString("a b") %>'):
        assert jsp.template_to_feel(t)[2], t  # outside the grammar -> reported, never half-converted
    assert jsp.template_to_feel("<p>Hi</p>") == cm.correspondence_to_feel("<p>Hi</p>")
    e, refs, bad = jsp.template_to_feel('<%= tools.getParamValue("Who") %>!<% String A = "q\\"t"; %><%= A %>')
    assert e == '=' + read % ("Who", "Who") + ' + "!" + "q\\"t"' and not bad, e


def test_supplements():
    """--supplement: rules the archive references but lacks; the archive always wins; values are labelled."""
    with tempfile.TemporaryDirectory() as d:
        manual = os.path.join(d, "sup.json")
        json.dump({"email_accounts": [{"name": "Bare", "address": "dup@example.com", "host": "h", "port": 25},
                                      {"name": "Extra", "address": "x@example.com", "host": "smtp.x.example", "port": 465}],
                   "correspondence_fragments": [{"name": "pyBuiltIn", "body": "<b>built-in</b>"}],
                   "correspondence": [{"name": "Nope", "body": "<p>Hello</p>", "class": "E"}],
                   "auth_profiles": [{"name": "Missing", "type": "Bearer"}]}, open(manual, "w"))
        other = os.path.join(d, "other-extract.json")
        json.dump({"categories": {"correspondence_fragments": [
            {"key": "RULE-CORR-FRAGMENT SCRIPTED EMAIL", "class": "RULE-CORR-FRAGMENT", "name": "SCRIPTED EMAIL",
             "summary": {"stream_name": "Scripted"}, "properties": {"pySourceStream": "dup"}}], "slas": [{"name": "x"}]}},
                  open(other, "w"))
        sups = [mc.load_supplement(manual), mc.load_supplement(other)]
        assert "slas" not in sups[1] and sups[0]["email_accounts"][1]["supplement"] == "sup.json"
        cats, ignored = mc.merge_supplements(edge_extract(), sups)
        assert sorted(ignored) == ["correspondence_fragments SCRIPTED EMAIL (already in the archive)",
                                   "email_accounts Bare (already in the archive)"], ignored
        n = by_name(mc.map_all(cats, CATALOG, "8.10"))
        e1 = n["E SEND step 1 -> SendSimpleEmail(Nope)"]
        assert any("taken from supplement sup.json" in x for x in e1["notes"])
        assert inputs(e1)["data.smtpAction.htmlBody"] == '="<p>Hello</p>"'
        e7 = n["E SEND step 7 -> MyMailer(WithFragments)"]
        assert "<b>built-in</b>" in inputs(e7)["data.smtpAction.htmlBody"]
        assert any("pyBuiltIn (sup.json)" in x for x in e7["notes"])
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": edge_extract()}, open(ex, "w"))
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "map_connectors.py"), ex, "--out-dir", d,
                            "--supplement", manual], capture_output=True, text=True)
        assert r.returncode == 0 and "supplement ignored: email_accounts Bare" in r.stderr, r.stderr
        acct = mc.load_supplement(manual)["email_accounts"][1]
        assert acct["summary"]["send"] == {"protocol": "smtp", "host": "smtp.x.example", "port": "465", "user": None}


def test_sql_notation():
    """Pega Connect-SQL notation: translated exactly, dropped as Pega drops it, or reported - never left silently."""
    q, refs, issues, notes = msql.sql_parameters(
        '{SQLPage:dbg}\nSELECT name AS ".Name", zip AS "Addr.Zip" /* hint */ FROM {Class: MyApp-Data-Acct}\n'
        "WHERE id = {.Id Integer} AND amt > {pyWorkPage.Amount Decimal } AND n LIKE '{Asis: .Prefix}%' "
        'AND k = {Param.K in}')
    assert q == ('SELECT name AS "Name", zip AS "Addr.Zip"  FROM {Class: MyApp-Data-Acct}\n'
                 "WHERE id = ? AND amt > ? AND n LIKE '{Asis: .Prefix}%' AND k = ?"), q
    assert refs == ["Id", "Amount", "K"], refs
    assert any("Asis" in x for x in issues) and any("Database Table" in x for x in issues)
    assert any('"Addr.Zip" writes to another page' in x for x in issues) and len(issues) == 3, issues
    assert any("diagnostics" in x for x in notes) and any('".Name" -> row key "Name"' in x for x in notes)
    q, refs, issues, _ = msql.sql_parameters(r"\{call my_proc({.In1}, {.Out1 out}, {.Io in out})\}")
    assert q == "{call my_proc(?, {.Out1 out}, {.Io in out})}", q  # \{ \} are literal braces in Pega SQL
    assert refs == ["In1"] and sum("OUT parameters" in x for x in issues) == 2
    assert any("stored procedure call" in x for x in issues), issues
    for tok in ("{all}", "{resultset}", "{Weird: x}"):
        assert msql.sql_parameters("SELECT %s FROM t" % tok)[2], tok


def test_template_logic():
    """connector_map_template.Template on a hand-written template (no catalog dependency)."""
    info = {"inputs": ["mode", "url", "token", "port", "flag", "prompt", "secret", "hidden"], "properties": [
        {"id": "mode", "binding": "mode", "binding_type": "zeebe:input", "type": "Dropdown", "value": "a",
         "choices": ["a", "b"], "required": True},
        {"id": "url", "binding": "url", "binding_type": "zeebe:input", "type": "String", "required": True,
         "condition": {"property": "mode", "equals": "a"}},
        {"id": "token", "binding": "token", "binding_type": "zeebe:input", "type": "String",
         "condition": {"allMatch": [{"property": "mode", "oneOf": ["b"]}, {"property": "url", "isEmpty": True}]}},
        {"id": "port", "binding": "port", "binding_type": "zeebe:input", "type": "Number", "feel": "static", "value": 25},
        {"id": "flag", "binding": "flag", "binding_type": "zeebe:input", "type": "Boolean", "value": False,
         "condition": {"property": "port", "isActive": True}},
        {"id": "prompt", "binding": "prompt", "binding_type": "zeebe:input", "type": "Text", "feel": "required"},
        {"id": "secret", "binding": "secret", "binding_type": "zeebe:input", "type": "String", "feel": "required"},
        {"id": "hidden", "binding": "hidden", "binding_type": "zeebe:input", "type": "Hidden", "value": "=mode",
         "condition": {"property": "mode", "equals": "b"}}]}
    t = tm.Template(info)

    class T:
        def __init__(self, inputs, open_=()):
            self.inputs, self.open, self.defaults = list(inputs), set(open_), []
    a = T([("url", "https://x"), ("port", "30"), ("prompt", 'say "hi"'), ("secret", "{{secrets.K}}")])
    t.complete(a)
    d = dict(a.inputs)
    assert d == {"url": "https://x", "port": "=30", "prompt": '="say \\"hi\\""', "secret": "{{secrets.K}}",
                 "mode": "a", "flag": "=false"}, d  # defaults: mode, flag; hidden inactive (mode=a)
    assert sorted(a.defaults) == ["flag", "mode"] and t.lint(a) == []
    b = T([("mode", "b")])
    t.complete(b)
    d = dict(b.inputs)
    assert d["hidden"] == "=mode" and "url" not in d  # hidden active for mode b; url inactive
    assert t.lint(T([("mode", "c"), ("url", "u")])) == ["input mode='c' is not one of ['a', 'b']",
                                                        "input url is set but its template condition is not met"]
    assert t.lint(T([("mode", "b"), ("url", "u")])) == ["input url is set but its template condition is not met"]
    assert t.lint(T([("mode", "a"), ("url", "u"), ("port", "abc")])) == ["input port='abc' is not a number"]
    assert t.lint(T([("mode", "a")])) == ["required input url (url) is not set"]
    o = T([("url", "u")], open_=["mode"])
    t.complete(o)
    assert "mode" not in dict(o.inputs)  # open bindings get no default
    assert t.lint(T([("mode", "a"), ("url", "u"), ("other", "x")])) == ["input other is not defined by the template"]
    # condition edge cases: boolean equals, unknown property, no property, unknown operator, cycle
    t2 = tm.Template({"properties": [
        {"id": "f", "binding": "f", "binding_type": "zeebe:input", "type": "Boolean", "value": True},
        {"id": "x", "binding": "x", "binding_type": "zeebe:input", "condition": {"property": "f", "equals": True}},
        {"id": "y", "binding": "y", "binding_type": "zeebe:input", "condition": {"property": "nope", "isEmpty": True}},
        {"id": "z", "binding": "z", "binding_type": "zeebe:input", "condition": {"type": "simple"}},
        {"id": "w", "binding": "w", "binding_type": "zeebe:input", "condition": {"property": "f", "matches": "?"}},
        {"id": "c", "binding": "c", "binding_type": "zeebe:input", "condition": {"property": "c", "isActive": True}}]})
    v = {}
    act = {p["id"]: t2.active(p, v) for p in t2.props}
    assert act == {"f": True, "x": True, "y": True, "z": True, "w": True, "c": False}, act


def main():
    test_helpers()
    test_jsp()
    test_sql_notation()
    test_supplements()
    test_template_logic()
    versions = sorted(CATALOG["tags"])
    assert {"8.9", "8.10"} <= set(versions), versions
    for v in versions:
        check_edge_cases(v)
        items = check_version(v)
        xml = mc.build_bpmn(items, "P", v)
        root = ET.fromstring(xml.split("\n", 1)[1])
        assert len(root.findall(".//{%s}serviceTask" % cm.NS["bpmn"])) == len(items)
        assert len(root.findall(".//{%s}BPMNShape" % cm.NS["bpmndi"])) == len(items) + 2

    # a binding the template does not define is dropped and reported
    cat = copy.deepcopy(CATALOG)
    cat["connectors"]["rest"]["versions"]["8.10"]["inputs"].remove("followRedirects")
    r = by_name(mc.map_all(extract(), cat, "8.10"))["MYAPP-INT-CUST GETCUSTOMER"]
    assert "followRedirects" not in inputs(r) and any("followRedirects" in x for x in r["notes"])
    assert not any(f["camunda"] == "followRedirects" for f in r["fields"])

    # CLI: determinism and exit codes
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": extract()}, open(ex, "w", encoding="utf-8"))
        cli = [sys.executable, "-I", os.path.join(TOOLS, "map_connectors.py"), ex]
        outs = []
        for n in (1, 2):
            r = subprocess.run(cli + ["--out-dir", os.path.join(d, "o%d" % n)], capture_output=True, text=True)
            assert r.returncode == 0, r.stderr
            outs.append([open(os.path.join(d, "o%d" % n, f), encoding="utf-8").read()
                         for f in ("connector-mapping.json", "connectors.bpmn")])
        assert outs[0] == outs[1], "output is not deterministic"
        assert json.loads(outs[0][0])["camunda_version"] == "8.9"  # default target (8.9 only for now)
        assert subprocess.run(cli + ["--out-dir", d, "--strict"], capture_output=True).returncode == 4
        assert subprocess.run(cli + ["--out-dir", d, "--camunda", "7.0"], capture_output=True).returncode == 3
        bad = os.path.join(d, "bad.json")
        open(bad, "w").write("{}")
        assert subprocess.run(cli[:3] + [bad, "--out-dir", d], capture_output=True).returncode == 2
    print("connector mapping tests passed (%s)" % ", ".join(versions))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        import traceback
        traceback.print_exc()
        print("FAILED: %s" % e, file=sys.stderr)
        sys.exit(1)
