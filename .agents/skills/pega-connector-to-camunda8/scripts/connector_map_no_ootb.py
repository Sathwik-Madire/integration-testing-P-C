"""connector_map_no_ootb.py - Pega connectors with no out-of-the-box Camunda 8 connector, and Connect-MCP.

Connect-JMS / MQ / File / Java / EJB / dotNet / CMIS / Cassandra / HBase / JCA / SAP / SAPJCo / BPEL have no
connector in the camunda/connectors catalog. They become a plain job-worker task (type pega.<kind>.<name>)
plus the catalog connectors that can replace them if the target system changes (match = no_ootb).
Connect-MCP maps to the MCP Remote Client connector where the catalog has it (partial).
"""
from connector_map_common import ident, short_name

NO_OOTB = {
    "JMS": (["rabbitmq", "aws_sqs", "kafka"], "No JMS connector. Re-point the destination to RabbitMQ, Amazon SQS or Kafka "
            "and use that connector, or write a custom outbound connector (Connector SDK) / job worker with your JMS client."),
    "MQ": (["kafka"], "No IBM MQ connector. Write a custom outbound connector / job worker with the IBM MQ classes for JMS "
           "(you supply the client JAR), or bridge with Kafka Connect IBM MQ and use the Kafka Producer connector."),
    "FILE": (["aws_s3", "azure_blob", "gcs"], "No file/SFTP connector. Use a job worker, or move the files to object "
             "storage and use the S3 / Azure Blob / Google Cloud Storage connector."),
    "JAVA": ([], "Re-implement the Java call as a job worker."),
    "EJB": ([], "Re-implement the EJB call as a job worker."),
    "DOTNET": ([], "Re-implement the .NET call as a job worker, or expose it over REST and use the REST connector."),
    "CMIS": ([], "No CMIS connector. Use a job worker with a CMIS client, or the REST connector against the repository's REST API."),
    "CASSANDRA": ([], "No Cassandra connector. Use a job worker with the Cassandra driver."),
    "HBASE": ([], "No HBase connector. Use a job worker with the HBase client."),
    "JCA": ([], "No JCA connector. Use a job worker."),
    "SAP": ([], "Not in the open connector catalog. Camunda offers a separate SAP integration (OData/RFC): check its "
            "availability and licensing for your version, otherwise use a job worker with SAP JCo."),
    "SAPJCO": ([], "Not in the open connector catalog. Camunda offers a separate SAP integration (OData/RFC): check its "
               "availability and licensing for your version, otherwise use a job worker with SAP JCo."),
    "BPEL": ([], "Connect-BPEL is deprecated in Pega; model the orchestration in BPMN instead."),
}


def map_no_ootb(ctx, c, kind):
    alts, advice = NO_OOTB.get(kind, ([], "Re-implement as a job worker or a custom connector (Connector SDK)."))
    it, t = ctx.new_item(ctx.pega_ref(c), None, "no_ootb", short_name(c), short_name(c))
    t.job_type = "pega.%s.%s" % (kind.lower(), ident(short_name(c)))
    t.comments.append("No out-of-the-box Camunda connector for Connect-%s. %s" % (kind, advice))
    it["notes"].append(advice)
    it["job_worker_type"] = t.job_type
    it["alternatives"] = [{"connector": a, "name": ctx.connector_name(a), "template_id": ctx.info(a)["template_id"]}
                          for a in alts if ctx.info(a)]
    it["complete"] = False
    it["unresolved"].append("implement job worker %r (or switch to one of the alternatives)" % t.job_type)
    if c["summary"].get("url"):
        ctx.field(it, "endpoint", c["summary"]["url"], "(worker configuration)", None, "move to worker configuration")
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)


def map_mcp(ctx, c, match):
    it, t = ctx.new_item(ctx.pega_ref(c), "mcp_remote", match, short_name(c), short_name(c))
    if it["camunda"]:
        ctx.unresolved(it, t, "MCP server URL, transport and tool selection: read them from the Connect MCP rule form")
    ctx.finish(it, t)
