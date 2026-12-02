#!/usr/bin/env python3
"""Tests for the evidence-based connector matching (tools/c8_9_tools/connector_match.py, connector_map_generic.py and the routing
in map_connectors.py). SYNTHETIC rules only (no customer data).

Checks: MQ -> IBM MQ (and never RabbitMQ), field coverage with a linked MQ Server record, JMS only matches a provider the rule
names, kinds with no connector become a custom-connector item, REST looks for a dedicated connector first and falls back to
REST, Connect-SAP is SOAP while Connect-SAPJCo is RFC, a newly added Marketplace listing is matched without any code change,
and the matcher source names no connector.

Usage: test_connector_match.py          Exit codes: 0 pass | 1 failure
"""
import copy
import json
import os
import re
import subprocess
import sys
import tempfile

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
import connector_match as cmatch  # noqa: E402
import sql_schema_gen  # noqa: E402,F401
import map_connectors as mc  # noqa: E402

CATALOG = json.load(open(cm.DEFAULT_CATALOG, encoding="utf-8"))
VERSIONS = ("8.9",)  # Camunda 8.9 only for now


def item(cls, name, summary=None, props=None):
    return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": "App", "summary": summary or {},
            "properties": props or {}}


def run(cats, version="8.9", matcher=None):
    m = matcher or cmatch.load(version)
    assert m is not None, "index files missing: run c8_9_connector_index.py"
    items = mc.map_all(cats, CATALOG, version, m)
    return {i["pega"]["name"]: i for i in items}


def test_mq_is_ibm_mq_with_linked_record():
    mq = item("RULE-CONNECT-MQ", "APP-INT SENDMQ", {"type": "MQ"}, {"pyMQServer": "PROD", "pyRequestQueue": "ORDERS.IN"})
    server = item("DATA-ADMIN-CONNECT-MQ", "PROD", {}, {"pyHostName": "mq.corp", "pyPort": "1414", "pyChannel": "DEV.APP",
                                                        "pyQueueManager": "QM1", "pyUserName": "svc"})
    for v in VERSIONS:
        it = run({"connectors": [mq], "listeners": [server]}, v)["APP-INT SENDMQ"]
        assert it["camunda"]["name"] == "IBM MQ Connector" and it["camunda"]["marketplace"], it["camunda"]
        assert it["match"] == "one_to_one", it["match"]  # same technology, every required input has a Pega counterpart
        assert not it["complete"] and any("element template" in u for u in it["unresolved"]), it["unresolved"]
        d = it["match_decision"]
        assert d["identity"]["words"] == ["ibm", "mq"] and d["identity"]["ok"], d["identity"]
        got = {x["input"]: x["pega_field"] for x in d["fields"]["covered"]}
        assert got["Queue manager host"] == "queue manager" and got["Queue name"] == "queue" and got["Port"] == "port", got
        assert not d["fields"]["missing"], d["fields"]
        # values came from the linked MQ Server record, which the rule names
        assert any("linked record" in f["pega"] for f in it["fields"]), it["fields"]
        assert any(f["pega_value"] == "1414" for f in it["fields"])
        assert it["camunda"]["job_type"] is None and "TODO" in it["bpmn_fragment"]  # never guessed


def test_rabbitmq_is_never_mq_evidence():
    m = cmatch.load("8.9")
    d = m.decide("MQ")
    assert d["candidate"]["name"] == "IBM MQ Connector"
    assert all("rabbit" not in x["name"].lower() for x in d.get("other_candidates", []))
    d2 = m.decide("JMS")
    assert d2["verdict"] == "none" and "RabbitMQ Outbound Connector" in [a["name"] for a in d2["alternatives"]]


def test_jms_matches_only_the_provider_the_rule_names():
    jms = item("RULE-CONNECT-JMS", "APP-INT SENDJMS", {"type": "JMS"},
               {"pyInitialContextFactory": "org.apache.activemq.jndi.ActiveMQInitialContextFactory"})
    plain = item("RULE-CONNECT-JMS", "APP-INT PLAINJMS", {"type": "JMS"}, {"pyInitialContextFactory": "com.acme.CustomFactory"})
    out = run({"connectors": [jms, plain]})
    a, b = out["APP-INT SENDJMS"], out["APP-INT PLAINJMS"]
    assert a["camunda"]["name"] == "ActiveMQ Connector", a["camunda"]
    assert a["match_decision"]["identity"]["evidence"]["activemq"].startswith("value of property pyInitialContextFactory")
    assert "org.apache" not in json.dumps(a["match_decision"])  # evidence names the property, never the value
    assert b["match"] == "no_ootb" and b["custom_connector_recommended"]["build_with"].startswith("https://docs.camunda.io")
    assert b["job_worker_type"].startswith("pega.jms.")
    assert "ActiveMQ Connector" in [x["name"] for x in b["alternatives"]]  # related, not equivalent


def test_no_connector_kinds_need_custom():
    cats = {"connectors": [item("RULE-CONNECT-CASSANDRA", "A C1", {}), item("RULE-CONNECT-HBASE", "A H1", {}),
                           item("RULE-CONNECT-ROBOT", "A R1", {}), item("RULE-CONNECT-EJB", "A E1", {})]}
    for v in VERSIONS:
        out = run(cats, v)
        for n in ("A C1", "A H1", "A R1", "A E1"):
            it = out[n]
            assert it["match"] == "no_ootb" and not it["complete"] and it["custom_connector_recommended"]["options"], n
            assert it["camunda"] is None and it["job_worker_type"].startswith("pega."), n
    sup = mc.connector_support(mc.map_all(cats, CATALOG, "8.9", cmatch.load("8.9")))
    assert len(sup["custom_connector_needed"]) == 4 and not sup["direct"], sup
    assert "custom connector" in mc.support_markdown(sup)


def test_rest_searches_dedicated_first_then_falls_back():
    def rest(name, url):
        return item("RULE-CONNECT-REST", name, {"type": "REST", "url": url, "methods_configured": ["POST"]})
    cats = {"connectors": [rest("A SLACK", "https://hooks.slack.com/services/T000/B000/XXX"),
                           rest("A PLAIN", "https://api.acme-corp.com/v1/orders"),
                           rest("A SETTING", None),
                           rest("A MAIL", "https://graph.microsoft.com/v1.0/me/sendMail")]}
    for v in VERSIONS:
        out = run(cats, v)
        s = out["A SLACK"]
        assert s["camunda"]["name"] == "Slack Outbound Connector" and s["match"] == "partial", s["camunda"]
        assert s["rest_fallback"] and "HttpJson" in s["rest_fallback"][0], "REST task kept as the fallback"
        assert "slack" in s["match_basis"] and "endpoint URL host" in s["match_basis"], s["match_basis"]
        assert s["camunda"]["template_id"] != "io.camunda.connectors.HttpJson.v2"
        for n in ("A PLAIN", "A SETTING", "A MAIL"):  # nothing names the endpoint (or only part of a connector's name)
            assert out[n]["camunda"]["template_id"] == "io.camunda.connectors.HttpJson.v2", (n, out[n]["camunda"])
            assert out[n]["match"] == "one_to_one" and "generic REST" in out[n]["match_basis"], out[n]["match"]


def test_sap_is_soap_and_sapjco_is_rfc():
    cats = {"connectors": [item("RULE-CONNECT-SAP", "A S1", {"type": "SAP"}, {"pyEndpointURL": "https://sap.corp/ws"}),
                           item("RULE-CONNECT-SAPJCO", "A S2", {"type": "SAPJCo"})]}
    out = run(cats)
    assert out["A S1"]["camunda"]["template_id"] == "io.camunda:soap", out["A S1"]["camunda"]  # Connect-SAP is SOAP
    assert out["A S2"]["camunda"]["name"] == "SAP RFC Connector" and out["A S2"]["match"] == "partial"
    assert any("not published" in n for n in out["A S2"]["notes"]), out["A S2"]["notes"]


def test_new_marketplace_listing_matches_without_code_change():
    with tempfile.TemporaryDirectory() as d:
        mk = json.load(open(cmatch.DEFAULT_MARKET, encoding="utf-8"))
        mk["connectors"].append({"id": "1", "name": "Cassandra Connector", "url": "https://marketplace.camunda.com/x", "tier": "community",
                                 "description": "Run CQL on Cassandra.", "inputs": [{"label": "Contact point host", "required": True},
                                                                                     {"label": "Keyspace", "required": True},
                                                                                     {"label": "CQL statement", "required": True}]})
        p = os.path.join(d, "mk.json")
        json.dump(mk, open(p, "w"))
        m = cmatch.load("8.9", market=p)
        it = run({"connectors": [item("RULE-CONNECT-CASSANDRA", "A C1", {}, {"pyKeyspace": "orders"})]}, matcher=m)["A C1"]
        assert it["camunda"]["name"] == "Cassandra Connector", it["camunda"]
        assert it["match_decision"]["verdict"] == "one_to_one", it["match_decision"]["reasons"]


def test_support_matrix_answers_the_user_question():
    m = cmatch.load("8.9")
    rows = {r["kind"]: r for r in cmatch.support_matrix(m)}
    want = {"MQ": "IBM MQ Connector", "REST": "REST Outbound Connector", "SOAP": "SOAP Connector", "SAP": "SOAP Connector",
            "SQL": "SQL Database Connector", "CMIS": "CMIS Connector", "SAPJCO": "SAP RFC Connector"}
    for k, name in want.items():
        assert rows[k]["candidate"]["name"] == name, (k, rows[k]["candidate"])
    for k in ("CASSANDRA", "HBASE", "JMS", "ROBOT"):
        assert rows[k]["verdict"] == "none" and rows[k]["custom_connector"], k
    assert rows["REST"]["verdict"] == rows["SOAP"]["verdict"] == rows["MQ"]["verdict"] == "one_to_one"
    assert rows["SQL"]["verdict"] == "partial" and rows["CMIS"]["verdict"] == "partial"


def test_sql_database_is_created_as_is_from_the_pega_schema():
    import sqlite3
    import sql_schema_gen as sg
    xml = ('<database databaseName="CustomerData"><table name="pr_app_data_acct">'
           '<column name="AcctId" type="VARCHAR" size="64" primarykey="true" required="true"/>'
           '<column name="Balance" type="NUMERIC" size="18" scale="2"/><column name="OpenedOn" type="TIMESTAMP"/>'
           '<column name="Odd" type="WEIRD" dbtypename="geometry"/></table>'
           '<table name="pr_app_data_other"><column name="X" type="INTEGER"/></table></database>')
    with tempfile.TemporaryDirectory() as d:
        sch = os.path.join(d, "schema")
        os.makedirs(os.path.join(sch, "META-INF"))
        open(os.path.join(sch, "x.xml"), "w").write(xml)
        open(os.path.join(sch, "META-INF", "ClassTableMap.properties"), "w").write(
            "App-Data-Acct : CustomerData, , , pr_app_data_acct, false\n")
        sql = item("RULE-CONNECT-SQL", "A LOOKUP", {"type": "SQL"},
                   {"pyBrowseSQL": "SELECT AcctId FROM {Class:App-Data-Acct} WHERE AcctId = {.Id}"})
        ex = os.path.join(d, "e.json")
        json.dump({"categories": {"connectors": [sql]}}, open(ex, "w"))
        db = os.path.join(d, "x.sqlite")
        assert sg.main([sch, "--extract", ex, "--out-dir", os.path.join(d, "o"), "--sqlite", db]) == 0
        info = json.load(open(os.path.join(d, "o", "database-mapping.json")))
        assert [t["table"] for t in info["tables"]] == ["pr_app_data_acct"], info  # only the table the rule uses
        assert info["tables"][0]["used_by"] == ["RULE-CONNECT-SQL A LOOKUP"] and info["unmapped_types"] == ["Odd (WEIRD)"]
        ddl = open(os.path.join(d, "o", "schema-postgresql.sql")).read()
        assert '"AcctId" VARCHAR(64) NOT NULL' in ddl and '"Balance" NUMERIC(18,2)' in ddl and 'PRIMARY KEY ("AcctId")' in ddl
        con = sqlite3.connect(db)
        assert [r[1] for r in con.execute('pragma table_info("pr_app_data_acct")')][:3] == ["AcctId", "Balance", "OpenedOn"]
        con.execute('select "AcctId" from pr_app_data_acct')  # the Pega statement's column name works unchanged
        con.close()
        assert sg.main([sch, "--extract", ex, "--out-dir", os.path.join(d, "o"), "--sqlite", db]) == 2  # never overwrites
        assert sg.main([sch, "--out-dir", os.path.join(d, "p")]) == 3  # no rule -> no guess
        assert sg.main([sch, "--out-dir", os.path.join(d, "q"), "--all-tables"]) == 0


def test_gaps_are_offered_as_a_user_choice():
    cats = {"connectors": [item("RULE-CONNECT-SQL", "A S", {"type": "SQL"}, {"pyBrowseSQL": "SELECT 1"}),
                           item("RULE-CONNECT-SAPJCO", "A J", {})]}
    sup = mc.connector_support(mc.map_all(cats, CATALOG, "8.9", cmatch.load("8.9")))
    assert len(sup["direct_with_gaps"]) == 2 and not sup["custom_connector_needed"], sup
    for r in sup["direct_with_gaps"]:
        assert r["gaps"] and r["your_choice"][0].startswith("A. Use") and r["your_choice"][1].startswith("B. Build a custom"), r
    md = mc.support_markdown(sup)
    assert "your choice" in md and "gaps:" in md


def test_notification_channels_go_through_the_matcher():
    m = cmatch.load("8.9")
    ch = {"Email": {"pyEnableChannel": "true"}, "MobilePush": {"pyEnableChannel": "true"}, "Gadget": {"pyEnableChannel": "true"},
          "Off": {"pyEnableChannel": "false"}}
    rows = {r["channel"]: r for r in cmatch.channel_support(m, ch)}
    assert sorted(rows) == ["Gadget", "MobilePush"], sorted(rows)  # e-mail is converted; a disabled channel is not listed
    assert rows["MobilePush"]["verdict"] == "none" and "Twilio Outbound Connector" in rows["MobilePush"]["related"], rows["MobilePush"]
    assert rows["Gadget"]["verdict"] == "none" and rows["Gadget"]["custom_connector"]["options"]
    note = " ".join(cmatch.channel_note(list(rows.values())))
    assert "no Camunda connector matches it" in note and "Related, not equivalent" in note
    assert [r["verdict"] for r in cmatch.channel_support(None, ch)] == ["unknown", "unknown"]
    with tempfile.TemporaryDirectory() as d:  # a Marketplace push connector appears: matched with no code change
        mk = json.load(open(cmatch.DEFAULT_MARKET, encoding="utf-8"))
        mk["connectors"].append({"id": "9", "name": "Push Connector", "url": "https://marketplace.camunda.com/p", "tier": "community",
                                 "description": "Send mobile push messages.", "inputs": [{"label": "Message content", "required": True}]})
        p = os.path.join(d, "mk.json")
        json.dump(mk, open(p, "w"))
        r2 = {r["channel"]: r for r in cmatch.channel_support(cmatch.load("8.9", market=p), ch)}
        assert r2["MobilePush"]["connector"] == "Push Connector" and r2["MobilePush"]["verdict"] == "one_to_one", r2["MobilePush"]
        assert r2["Gadget"]["verdict"] == "none"


def test_source_names_no_connector():
    names = ["slack", "ibm", "rabbit", "activemq", "cassandra", "hbase", "cmis", "jdbc", "github", "sendgrid", "kafka", "sqs"]
    for f in ("connector_match.py", "connector_map_generic.py"):
        src = open(os.path.join(TOOLS, f), encoding="utf-8").read().lower()
        code = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith(("#", '"""')))
        body = re.sub(r'""".*?"""', "", code, flags=re.S)
        for n in names:
            # docstrings explain with examples; executable code must not branch on a connector
            assert not re.search(r"""[=(\[,]\s*["']%s["']""" % n, body), (f, n)


def test_deterministic_and_cli():
    cats = {"connectors": [item("RULE-CONNECT-MQ", "A Q", {"type": "MQ"}), item("RULE-CONNECT-HBASE", "A H", {}),
                           item("RULE-CONNECT-REST", "A R", {"type": "REST", "url": "https://hooks.slack.com/x", "methods_configured": ["POST"]})]}
    a = json.dumps([{k: v for k, v in i.items() if k != "_task"} for i in mc.map_all(copy.deepcopy(cats), CATALOG, "8.9", cmatch.load("8.9"))], sort_keys=True)
    b = json.dumps([{k: v for k, v in i.items() if k != "_task"} for i in mc.map_all(copy.deepcopy(cats), CATALOG, "8.9", cmatch.load("8.9"))], sort_keys=True)
    assert a == b
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "x.json")
        json.dump({"categories": cats}, open(ex, "w"))
        out = os.path.join(d, "out")
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "map_connectors.py"), ex, "--out-dir", out, "--camunda", "8.9"],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        assert "custom connector needed: RULE-CONNECT-HBASE A H" in r.stderr, r.stderr
        res = json.load(open(os.path.join(out, "connector-mapping.json"), encoding="utf-8"))
        sup = res["connector_support"]
        assert [x["pega"] for x in sup["custom_connector_needed"]] == ["RULE-CONNECT-HBASE A H"]
        assert os.path.exists(os.path.join(out, "connector-support.md"))
        r2 = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "map_connectors.py"), ex, "--out-dir", out + "2",
                             "--no-dynamic-match"], capture_output=True, text=True)
        assert r2.returncode == 0, r2.stderr
        legacy = json.load(open(os.path.join(out + "2", "connector-mapping.json"), encoding="utf-8"))
        assert [i["camunda"] for i in legacy["items"] if i["pega"]["name"] == "A R"][0]["connector"] == "rest"
    r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "connector_match.py"), "--matrix", "--md"], capture_output=True, text=True)
    assert r.returncode == 0 and "Connect-MQ | IBM MQ Connector (marketplace)" in r.stdout, r.stderr + r.stdout


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except AssertionError as e:
                print("FAIL %s: %s" % (name, e), file=sys.stderr)
                raise
    print("connector matching tests passed (8.9)")
