"""queueproc_c8_9_kafka.py - the "kafka" entry of a Pega Queue Processor on Camunda 8.9 (design B: the queue is a Kafka topic).

Pega backs every queue processor with Kafka (a stream node), so the counterpart is one topic per queue processor:

  producer   Queue-For-Processing  ->  one Kafka record on topic pega.queue.<Name>: key = item id, value = JSON
             {"itemId": ..., "messageId": <unique per queued item>, "processAt": <delayed only>, ...the queued data}
  consumer   the Kafka Consumer connector (element template io.camunda.connectors.inbound.KafkaMessageStart.v1, version 7,
             camunda/connectors tag 8.9.23) on the MESSAGE start event of the queue's process
  work       the same timer (delayed) + job-worker task as the "message" entry (queueproc_c8_9_bpmn.py)

What the connector guarantees, and how each property is set so that Pega's behaviour holds (docs.camunda.io Kafka connector page):
  * offsets are committed by hand after the connector handed the record to Zeebe, NOT when the work is done: Kafka never
    retries the work, the job does (retries = Pega max attempts, backoff by the worker, no attempt left = incident = broken queue);
  * a record that Zeebe could not take (broker down) is not committed and is read again: the message id makes the second
    delivery a duplicate that Zeebe drops (messageIdExpression + messageTtl), so one record = one instance;
  * the consumer group id is set explicitly (an empty one is generated from an internal key that can change on upgrade and
    replays the topic);
  * autoOffsetReset=earliest: a record produced before the connector first started is still processed (a Pega queue is durable);
  * a record that is not a JSON object with an itemId matches no activation condition; consumeUnmatchedEvents=true commits and skips
    it instead of stopping the subscription. The guard has to be exact: any record whose FEEL expressions then fail (for example
    a JSON array, whose "value.itemId" is a list) is retried for ever, the connector is DOWN and every record behind it in
    that partition waits.
"""
import json
import re

TEMPLATE_ID = "io.camunda.connectors.inbound.KafkaMessageStart.v1"
TEMPLATE_VERSION = 7
PRODUCER_TEMPLATE_ID = "io.camunda.connectors.KAFKA.v1"
PRODUCER_TEMPLATE_VERSION = 6
SOURCE_TAG = "camunda/connectors 8.9.23 (connectors/kafka/element-templates)"

DEFAULTS = {
    "bootstrap": "{{secrets.PEGA_KAFKA_BOOTSTRAP_SERVERS}}",
    "auth": "credentials",
    "username": "{{secrets.PEGA_KAFKA_USERNAME}}",
    "password": "{{secrets.PEGA_KAFKA_PASSWORD}}",
    "properties": None,
    "topic_prefix": "pega.queue.",
    "group_prefix": "pega-qp-",
    "dedupe_ttl": "PT1H",
    "auto_offset_reset": "earliest",
}
# an item with a missing messageId (a producer outside this toolkit) falls back to its item id
MESSAGE_ID_EXPRESSION = '=if value.messageId instance of string then value.messageId else string(value.itemId)'
# Only a JSON object with a text or numeric itemId is an item. The guard must be exact: a record whose message id expression fails is
# retried for ever and blocks its partition (found live: a JSON array passed "value.itemId != null" because a path on a list is a list).
ACTIVATION_CONDITION = "=value instance of context and (value.itemId instance of string or value.itemId instance of number)"
RESULT_EXPRESSION = "=value"


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def options(**given):
    """The Kafka settings: defaults overridden by what the caller gave (None keeps the default)."""
    o = dict(DEFAULTS)
    o.update({k: v for k, v in given.items() if v is not None})
    if o["auth"] not in ("credentials", "custom"):
        raise ValueError("--kafka-auth must be credentials or custom (got %r)" % o["auth"])
    if o["auth"] == "custom" and not o["properties"]:
        raise ValueError("--kafka-auth custom needs --kafka-properties (the consumer properties as JSON, e.g. "
                         "'{\"security.protocol\": \"SASL_SSL\", ...}')")
    if o["properties"]:
        try:
            parsed = json.loads(o["properties"]) if isinstance(o["properties"], str) else dict(o["properties"])
            if not isinstance(parsed, dict):
                raise TypeError
        except (ValueError, TypeError):
            raise ValueError("--kafka-properties must be a JSON object")
    if not re.fullmatch(r"P(T\d+[HMS])+|P\d+D(T\d+[HMS])*", str(o["dedupe_ttl"])):
        raise ValueError("--kafka-dedupe-ttl must be an ISO-8601 duration such as PT1H (got %r)" % o["dedupe_ttl"])
    return o


def topic(name, o):
    return o["topic_prefix"] + ident(name)


def group_id(name, o):
    return o["group_prefix"] + ident(name).lower()


def feel_json(props):
    d = json.loads(props) if isinstance(props, str) else dict(props)
    return "=" + json.dumps(d, sort_keys=True)


def consumer(name, o):
    """The element-template properties of the Kafka Consumer message start event, in the template's order."""
    p = [("inbound.type", "io.camunda:connector-kafka-inbound:1"), ("authenticationType", o["auth"])]
    if o["auth"] == "credentials":
        p += [("authentication.username", o["username"]), ("authentication.password", o["password"])]
    p += [("topic.bootstrapServers", o["bootstrap"]), ("topic.topicName", topic(name, o)), ("groupId", group_id(name, o))]
    if o["properties"]:
        p.append(("additionalProperties", feel_json(o["properties"])))
    p += [("autoOffsetReset", o["auto_offset_reset"]), ("schemaStrategy.type", "noSchema"),
          ("activationCondition", ACTIVATION_CONDITION), ("consumeUnmatchedEvents", "true"),
          ("correlationRequired", "notRequired"), ("messageIdExpression", MESSAGE_ID_EXPRESSION),
          ("messageTtl", o["dedupe_ttl"]), ("deduplicationModeManualFlag", "false"), ("deduplicationMode", "AUTO"),
          ("resultExpression", RESULT_EXPRESSION)]
    return {"template_id": TEMPLATE_ID, "template_version": TEMPLATE_VERSION, "properties": p}


def worker_entry(name, o):
    """What worker-config.json records about the Kafka entry of a queue."""
    return {"topic": topic(name, o), "group_id": group_id(name, o), "bootstrap": o["bootstrap"],
            "message_ttl": o["dedupe_ttl"], "auto_offset_reset": o["auto_offset_reset"],
            "record": {"key": "itemId", "value": ["itemId", "messageId", "processAt (delayed)", "<the queued data>"]}}


def producer_task_xml(name, o, indent="  "):
    """A Kafka Producer connector service task for a BPMN process that queues an item (Queue-For-Processing in a flow)."""
    t = topic(name, o)
    inputs = [("authentication.username", o["username"]), ("authentication.password", o["password"])] if o["auth"] == "credentials" else []
    inputs += [("topic.bootstrapServers", o["bootstrap"]), ("topic.topicName", t)]
    if o["properties"]:
        inputs.append(("additionalProperties", feel_json(o["properties"])))
    inputs += [("schemaStrategy.type", "noSchema"), ("message.key", "=itemId"),
               ("message.value", '={itemId: itemId, messageId: itemId + "-" + string(now()), processAt: processAt}')]
    rows = "\n".join('%s    <zeebe:input source="%s" target="%s" />' % (indent, s.replace("&", "&amp;").replace('"', "&quot;"), k)
                     for k, s in inputs)
    return ('<bpmn:serviceTask id="Queue_%s" name="Queue item on %s" zeebe:modelerTemplate="%s" zeebe:modelerTemplateVersion="%d">\n'
            '%s  <bpmn:extensionElements>\n%s  <zeebe:taskDefinition type="io.camunda:connector-kafka:1" retries="3" />\n'
            '%s  <zeebe:ioMapping>\n%s\n%s  </zeebe:ioMapping>\n%s  <zeebe:taskHeaders>\n'
            '%s    <zeebe:header key="retryBackoff" value="PT0S" />\n%s  </zeebe:taskHeaders>\n%s  </bpmn:extensionElements>\n'
            '</bpmn:serviceTask>' % (ident(name), t, PRODUCER_TEMPLATE_ID, PRODUCER_TEMPLATE_VERSION, indent, indent, indent,
                                    rows, indent, indent, indent, indent, indent))


def producer_doc(name, delayed, o):
    """producers/<Name>.json: every way to queue an item on this queue's topic."""
    t = topic(name, o)
    value = {"itemId": "<item id>", "messageId": "<unique per queued item; = itemId to make a repeated id a duplicate>"}
    if delayed:
        value["processAt"] = "<ISO-8601 date-time the item may be processed from; missing = now>"
    value["...the queued data"] = "<each field becomes a process variable and a property of the activity's primary page>"
    return {
        "queue_processor": name, "topic": t, "key": "the item id", "value": value,
        "ordering": "records with the same key stay in order inside a partition; parallelism comes from the topic's partitions "
                    "(create the topic with at least as many partitions as threads x nodes)",
        "python": "kafka_producer.send(%r, item_id, {...}, process_at=None, dedupe=False)  # kafka_producer.py, generated beside the handlers" % t,
        "console": "kafka-console-producer --bootstrap-server <servers> --topic %s --property parse.key=true "
                   "--property key.separator=<TAB>   then type  <itemId><TAB>{\"itemId\":\"<itemId>\",\"messageId\":\"<unique>\"%s}" % (
                       t, ',"processAt":"2026-12-01T10:00:00Z"' if delayed else ""),
        "java": "producer.send(new ProducerRecord<>(%r, itemId, objectMapper.writeValueAsString(value)));  // kafka-clients, "
                "StringSerializer for key and value" % t,
        "bpmn_service_task": producer_task_xml(name, o),
    }
