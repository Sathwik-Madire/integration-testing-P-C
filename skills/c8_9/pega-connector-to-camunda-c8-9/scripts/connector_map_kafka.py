"""connector_map_kafka.py - Data-Admin-Kafka (+ Kafka data sets) -> Camunda 8 Kafka Producer connector.

Template io.camunda.connectors.KAFKA.v1, job type io.camunda:connector-kafka:1. Match is partial: Pega keeps the
cluster on Data-Admin-Kafka and the topic on each Kafka data set rule.

Pega field                         -> Kafka Producer input
  bootstrap servers / host list       topic.bootstrapServers
  credentials                         authentication.username/password -> {{secrets.KAFKA_<NAME>_*}}
  data set topic                      topic.topicName (unresolved: on the data set rule)
The reference archive holds no Kafka instance, so the Pega property names are candidates.
"""
from connector_map_common import first, secret, secret_name


def map_kafka(ctx):
    for k in ctx.cats.get("kafka_configs", []):
        P = k["properties"]
        it, t = ctx.new_item(ctx.pega_ref(k), "kafka", "partial", "Publish via %s" % k["name"], "Kafka_" + k["name"])
        if not it["camunda"]:
            ctx.finish(it, t)
            continue
        f, servers = first(P, "pyBootstrapServers", "pyHostPortList", "pyBrokers", "pyHost")
        if isinstance(servers, list):
            servers = ",".join("%s:%s" % (x.get("pyHost"), x.get("pyPort")) if isinstance(x, dict) else str(x) for x in servers)
        if servers:
            t.inp("topic.bootstrapServers", servers)
            ctx.field(it, f, servers, "topic.bootstrapServers", servers, "copied")
        else:
            ctx.unresolved(it, t, "bootstrap servers (Pega property names unverified: read them from the rule form)")
        key = secret_name("KAFKA", k["name"])
        t.inp("authentication.username", secret(key, "USERNAME"))
        t.inp("authentication.password", secret(key, "PASSWORD"))
        it["secrets"] += [secret_name(key, "USERNAME"), secret_name(key, "PASSWORD")]
        ctx.unresolved(it, t, "topic: Pega sets it on each Kafka data set rule, not on Data-Admin-Kafka")
        it["notes"].append("Create one task per data set that publishes; the message value maps from the data set's page.")
        ctx.finish(it, t)
