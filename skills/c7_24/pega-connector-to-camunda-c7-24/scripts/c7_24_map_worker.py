"""c7_24_map_worker.py - Pega integrations with no Camunda 7.24 connector -> external tasks.

Camunda Connect only has http-connector and soap-http-connector. Everything else becomes an external task
(camunda:type="external", topic pega.<kind>.<name>) served by an External Task Client worker. The Pega settings
the archive holds are passed to the worker as input parameters, so the worker gets them as local variables.

  Connect-SQL                         topic pega.sql.<name>      inputs sql (? placeholders), sqlParameters (Groovy list)
  Data-Admin-Kafka                    topic pega.kafka.<name>    inputs bootstrapServers
  Connect-MCP                         topic pega.mcp.<name>
  GenAI on other providers            topic pega.genai.<name>    inputs provider, model
  Connect-JMS / MQ / File / Java / EJB / dotNet / CMIS / Cassandra / HBase / JCA / SAP / SAPJCo / BPEL
                                      topic pega.<kind>.<name>   inputs endpoint (when known)
match: no_ootb (no Camunda 7 connector). Advice per kind is in ADVICE.
"""
import re

from c7_24_map_common import Value, first, groovy_var, ident, juel_text, pega_ref, short_name

ADVICE = {
    "SQL": "No SQL connector in Camunda 7. Implement the worker with JDBC (or a JavaDelegate with a DataSource).",
    "KAFKA": "No Kafka connector in Camunda 7. Implement the worker with the Kafka producer client.",
    "JMS": "No JMS connector in Camunda 7. Implement the worker with your JMS client (or a JavaDelegate).",
    "MQ": "No IBM MQ connector in Camunda 7. Implement the worker with the IBM MQ classes for JMS (you supply the JAR).",
    "FILE": "No file/SFTP connector in Camunda 7. Implement the worker with an SFTP / file client.",
    "JAVA": "Re-implement the Java call as a worker or a JavaDelegate.",
    "EJB": "Re-implement the EJB call as a worker or a JavaDelegate.",
    "DOTNET": "Re-implement the .NET call as a worker, or expose it over REST and use the http-connector.",
    "CMIS": "No CMIS connector. Implement the worker with a CMIS client, or use the http-connector on the repository's REST API.",
    "CASSANDRA": "No Cassandra connector. Implement the worker with the Cassandra driver.",
    "HBASE": "No HBase connector. Implement the worker with the HBase client.",
    "JCA": "No JCA connector. Implement the worker or a JavaDelegate.",
    "SAP": "No SAP connector in Camunda 7 Connect. Implement the worker with SAP JCo, or call SAP OData with the http-connector.",
    "SAPJCO": "No SAP connector in Camunda 7 Connect. Implement the worker with SAP JCo.",
    "BPEL": "Connect-BPEL is deprecated in Pega; model the orchestration in BPMN instead.",
    "MCP": "No MCP client in Camunda 7. Implement the worker with an MCP client library.",
    "GENAI": "No AI connector in Camunda 7 and this provider has no mapped HTTP API: implement the worker with the provider SDK.",
}
STATEMENT_PROPS = (("Open", "pyOpenSQL"), ("Save", "pySaveSQL"), ("Delete", "pyDeleteSQL"), ("Browse", "pyBrowseSQL"),
                   ("Open", "pySQLOpen"), ("Save", "pySQLSave"), ("Delete", "pySQLDelete"), ("Browse", "pySQLBrowse"))


def sql_parameters(sql):
    """Pega {.Prop} / {Param.X} -> ? placeholders + variable paths, in order."""
    refs = []

    def sub(m):
        refs.append(pega_ref(m.group(1)) or ident(m.group(1)))
        return "?"
    return re.sub(r"\{\s*((?:Param\.|\.)?[A-Za-z_][A-Za-z0-9_.]*)\s*\}", sub, sql), refs


def _worker(ctx, pega, kind, name, task_name, id_base):
    it, t = ctx.new_item(pega, None, "no_ootb", task_name, id_base)
    ctx.external(it, t, kind, name)
    advice = ADVICE.get(kind.upper(), "Implement the worker for topic %s." % t.topic)
    t.comments.append("No Camunda 7 connector: external task. " + advice)
    it["notes"].append(advice)
    it["complete"] = False
    it["unresolved"].append("implement an External Task Client worker for topic %r" % t.topic)
    return it, t


def map_no_ootb(ctx, c, kind):
    it, t = _worker(ctx, ctx.pega_ref(c), kind, short_name(c), short_name(c), short_name(c))
    if c["summary"].get("url"):
        t.inp("endpoint", juel_text(c["summary"]["url"]))
        ctx.field(it, "endpoint", c["summary"]["url"], "endpoint (worker input)", c["summary"]["url"], "copied")
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)


def map_sql(ctx, c, match=None):
    P, name = c["properties"], short_name(c)
    stmts = [(op, P[k]) for op, k in STATEMENT_PROPS if isinstance(P.get(k), str) and P[k].strip()]
    for op, sql in (stmts or [("SQL", None)]):
        it, t = _worker(ctx, ctx.pega_ref(c), "sql", "%s_%s" % (name, op), "%s %s" % (name, op), "%s_%s" % (name, op))
        it["notes"].append("Connect-SQL property names are unverified (no SQL connector in the reference archive).")
        ctx.unresolved(it, t, "database connection: Pega uses a Data-Admin-DB-Name; configure the worker's DataSource")
        if sql:
            query, refs = sql_parameters(sql)
            t.inp("sql", juel_text(query))
            for r in refs:
                ctx.need(it, r)
            if refs:
                t.inp("sqlParameters", Value.script("[%s]" % ", ".join(groovy_var(r) for r in refs)))
            t.inp("returnsRows", "true" if op == "Browse" or sql.lstrip().lower().startswith("select") else "false")
            ctx.field(it, "%s SQL" % op, sql, "sql / sqlParameters (worker inputs)", query,
                      "Pega {.Prop} -> ? + parameter list in order")
        else:
            ctx.unresolved(it, t, "SQL statement not found in the rule")
        ctx.finish(it, t)


def map_kafka(ctx):
    for k in ctx.cats.get("kafka_configs", []):
        it, t = _worker(ctx, ctx.pega_ref(k), "kafka", k["name"], "Publish via %s" % k["name"], "Kafka_" + k["name"])
        f, servers = first(k["properties"], "pyBootstrapServers", "pyHostPortList", "pyBrokers", "pyHost")
        if isinstance(servers, list):
            servers = ",".join("%s:%s" % (x.get("pyHost"), x.get("pyPort")) if isinstance(x, dict) else str(x) for x in servers)
        if servers:
            t.inp("bootstrapServers", juel_text(servers))
            ctx.field(it, f, servers, "bootstrapServers (worker input)", servers, "copied")
        else:
            ctx.unresolved(it, t, "bootstrap servers (Pega property names unverified: read them from the rule form)")
        ctx.unresolved(it, t, "topic: Pega sets it on each Kafka data set rule, not on Data-Admin-Kafka")
        ctx.finish(it, t)


def map_mcp(ctx, c, match=None):
    it, t = _worker(ctx, ctx.pega_ref(c), "mcp", short_name(c), short_name(c), short_name(c))
    ctx.unresolved(it, t, "MCP server URL, transport and tool selection: read them from the Connect MCP rule form")
    ctx.finish(it, t)


def map_genai_worker(ctx, c, provider, model_id):
    it, t = _worker(ctx, ctx.pega_ref(c), "genai", short_name(c), "%s (GenAI)" % short_name(c), short_name(c))
    t.inp("provider", juel_text(provider))
    if model_id:
        t.inp("model", juel_text(model_id))
    ctx.field(it, "pyProvider / pyModelId", {"provider": provider, "model": model_id}, "provider / model (worker inputs)",
              None, "copied")
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
