"""kafka_producer.py - queue one Pega item on the Kafka topic of a queue processor (the Queue-For-Processing counterpart of the kafka entry).

Generated beside the handlers by queueproc_c7_24_map.py --entry kafka (source: tools/c7_24_tools/queueproc_c7_24_kafka_producer.py).

    send(topic, item_id, data, process_at=None, dedupe=False)

writes one record: key = item id, value = JSON {"itemId", "messageId", "processAt" (delayed only), ...data}. Each call is a new
item (a fresh messageId), as in Pega; with dedupe=True the messageId is the item id, so a repeated id is dropped by Zeebe while
the connector's message TTL lasts.

Transport (the Python standard library has no Kafka client), first one that is available:
  1. environment PEGA_KAFKA_PRODUCE_CMD: a command that reads  <key><TAB><json>  lines on stdin, for example
     kafka-console-producer --bootstrap-server host:9092 --topic {topic} --property parse.key=true --property key.separator=<TAB>
     ({topic} is replaced);
  2. the kafka-python package (pip install kafka-python), bootstrap servers from PEGA_KAFKA_BOOTSTRAP (default localhost:9092);
  3. the confluent-kafka package, same environment variable.
Extra client settings (security) for 2 and 3: PEGA_KAFKA_CLIENT_PROPERTIES = JSON object.
"""
import datetime as dt
import json
import os
import shlex
import subprocess
import uuid


def record(item_id, data=None, process_at=None, dedupe=False):
    v = dict(data or {})
    v["itemId"] = str(item_id)
    v["messageId"] = str(item_id) if dedupe else "%s:%s" % (item_id, uuid.uuid4().hex)
    if process_at is not None:
        try:
            dt.datetime.fromisoformat(str(process_at).replace("Z", "+00:00"))
        except ValueError:
            raise ValueError("process_at must be an ISO-8601 date-time, e.g. 2026-12-01T10:00:00Z (got %r)" % (process_at,))
        v["processAt"] = str(process_at)
    return str(item_id), json.dumps(v, separators=(",", ":"))


def send(topic, item_id, data=None, process_at=None, dedupe=False):
    key, value = record(item_id, data, process_at, dedupe)
    cmd = os.environ.get("PEGA_KAFKA_PRODUCE_CMD")
    if cmd:
        argv = [a.replace("{topic}", topic) for a in shlex.split(cmd)]
        r = subprocess.run(argv, input=("%s\t%s\n" % (key, value)).encode("utf-8"), capture_output=True, timeout=60)
        if r.returncode != 0:
            raise RuntimeError("PEGA_KAFKA_PRODUCE_CMD failed (%s): %s" % (r.returncode, r.stderr.decode("utf-8", "replace")[-400:]))
        return key
    servers = os.environ.get("PEGA_KAFKA_BOOTSTRAP", "localhost:9092")
    extra = json.loads(os.environ.get("PEGA_KAFKA_CLIENT_PROPERTIES", "{}"))
    try:
        from kafka import KafkaProducer  # kafka-python
        p = KafkaProducer(bootstrap_servers=servers.split(","), acks="all", **extra)
        p.send(topic, key=key.encode("utf-8"), value=value.encode("utf-8")).get(timeout=30)
        p.close()
        return key
    except ImportError:
        pass
    try:
        from confluent_kafka import Producer
        p = Producer({"bootstrap.servers": servers, "acks": "all", **extra})
        p.produce(topic, key=key, value=value)
        if p.flush(30) > 0:
            raise RuntimeError("the record was not delivered within 30 s")
        return key
    except ImportError:
        raise RuntimeError("no Kafka transport: set PEGA_KAFKA_PRODUCE_CMD, or install kafka-python or confluent-kafka")
