"""queueproc_c7_24_kafka.py - the Kafka entry of a Pega Queue Processor on Camunda 7.24 (design B: the queue is a Kafka topic).

Camunda 7 has no Kafka connector, so the consumer is generated code: a Spring Boot service (kafka-consumer/, queueproc_c7_24_app.py)
that reads one topic per queue processor and starts the queue's process by message through the engine REST API.

  producer   Queue-For-Processing  ->  one Kafka record on topic pega.queue.<Name>: key = item id, value = JSON
             {"itemId": ..., "messageId": <unique per queued item>, "processAt": <delayed only>, ...the queued data}
  consumer   Spring Kafka, one container per queue, consumer group pega-qp-<name>, manual acknowledgement: the offset is committed
             only after the engine accepted the item (POST /engine-rest/message answered 2xx). An engine that is down means no
             commit: the record is read again (retry with a growing wait, never skipped).
  duplicate  the business key of the instance is the record's messageId. A record read twice (a restart before the commit, a
             rebalance) finds the instance of its first delivery (running, or finished while history is kept) and is acknowledged
             without starting a second one; the in-memory window of the consumer answers first (--kafka-dedupe-ttl).
  malformed  a record that is not a JSON object with an itemId cannot be processed by any retry: it is sent to <topic>.DLT and the
             consumer goes on (Camunda 8's connector skips it; here nothing is lost).
  work       the same timer (delayed) + external task as every Camunda 7 queue: queueproc_c7_24_bpmn.py

Camunda 7 facts that shape this (docs.camunda.org/manual/7.24):
  * a message start event name must be unique across the deployed definitions; a new version replaces the subscription;
  * the engine never decrements external task retries: the worker does (queueproc_c7_24_worker.py);
  * timers fire only while the job executor runs (embedded engines: jobExecutorActivate=true);
  * since 7.20 a process definition needs camunda:historyTimeToLive unless the engine allows none (--history-ttl, default P30D).
"""
import json
import re

DEFAULTS = {
    "bootstrap": "${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}",
    "properties": None,
    "topic_prefix": "pega.queue.",
    "group_prefix": "pega-qp-",
    "dedupe_ttl": "PT1H",
    "engine_rest": "${ENGINE_REST_URL:http://localhost:8080/engine-rest}",
    "history_ttl": "P30D",
    "auto_offset_reset": "earliest",
    "java_package": "com.example.pega.queue",
}


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def options(**given):
    o = dict(DEFAULTS)
    o.update({k: v for k, v in given.items() if v is not None})
    if o["properties"]:
        try:
            parsed = json.loads(o["properties"]) if isinstance(o["properties"], str) else dict(o["properties"])
            if not isinstance(parsed, dict):
                raise TypeError
            o["properties"] = parsed
        except (ValueError, TypeError):
            raise ValueError("--kafka-properties must be a JSON object")
    if not re.fullmatch(r"P(T\d+[HMS])+|P\d+D(T\d+[HMS])*", str(o["dedupe_ttl"])):
        raise ValueError("--kafka-dedupe-ttl must be an ISO-8601 duration such as PT1H (got %r)" % o["dedupe_ttl"])
    if not re.fullmatch(r"P\d+D", str(o["history_ttl"])) and str(o["history_ttl"]) != "none":
        raise ValueError("--history-ttl must be a number of days such as P30D, or none (got %r)" % o["history_ttl"])
    if not re.fullmatch(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*", str(o["java_package"])):
        raise ValueError("--java-package must be a Java package name (got %r)" % o["java_package"])
    return o


def topic(name, o):
    return o["topic_prefix"] + ident(name)


def group_id(name, o):
    return o["group_prefix"] + ident(name).lower()


def seconds(iso):
    m = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", iso)
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + s


def worker_entry(name, o):
    return {"topic": topic(name, o), "group_id": group_id(name, o), "bootstrap": o["bootstrap"],
            "dedupe_window_seconds": seconds(o["dedupe_ttl"]), "auto_offset_reset": o["auto_offset_reset"],
            "dead_letter_topic": topic(name, o) + ".DLT",
            "record": {"key": "itemId", "value": ["itemId", "messageId", "processAt (delayed)", "<the queued data>"]}}


def producer_doc(name, delayed, o):
    t = topic(name, o)
    value = {"itemId": "<item id>", "messageId": "<unique per queued item; = itemId to make a repeated id a duplicate>"}
    if delayed:
        value["processAt"] = "<ISO-8601 date-time the item may be processed from; missing = now>"
    value["...the queued data"] = "<each field becomes a process variable and a property of the activity's primary page>"
    return {
        "queue_processor": name, "topic": t, "key": "the item id", "value": value,
        "ordering": "records with the same key stay in order inside a partition; parallelism comes from the topic's partitions "
                    "(create the topic with at least as many partitions as external task threads x nodes)",
        "python": "kafka_producer.send(%r, item_id, {...}, process_at=None, dedupe=False)  # kafka_producer.py, generated beside the handlers" % t,
        "console": "kafka-console-producer --bootstrap-server <servers> --topic %s --property parse.key=true "
                   "--property key.separator=<TAB>   then type  <itemId><TAB>{\"itemId\":\"<itemId>\",\"messageId\":\"<unique>\"%s}" % (
                       t, ',"processAt":"2026-12-01T10:00:00Z"' if delayed else ""),
        "java": "producer.send(new ProducerRecord<>(%r, itemId, objectMapper.writeValueAsString(value)));  // kafka-clients, "
                "StringSerializer for key and value" % t,
    }
