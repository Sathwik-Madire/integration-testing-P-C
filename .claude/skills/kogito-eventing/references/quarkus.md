# Messaging on Quarkus

Signals need none of this. Verified on Kogito 10.2.0 and Quarkus 3.27.2 with the upstream `process-kafka-quickstart-quarkus` project built standalone and a `@QuarkusTest` using the in-memory connector. A deployed application points the same channels at a real Kafka broker.

## Dependencies

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-quarkus-messaging</artifactId>
</dependency>
<dependency>
  <groupId>io.quarkus</groupId>
  <artifactId>quarkus-messaging-kafka</artifactId>
</dependency>
```

Add `org.kie:kie-addons-quarkus-events-process` only if process, task and variable events must also be published (upstream `process-quarkus-example`, `events` profile). Test-only: `io.smallrye.reactive:smallrye-reactive-messaging-in-memory`, `org.awaitility:awaitility`, and `io.cloudevents:cloudevents-json-jackson` (a standalone pom has no managed version for it; the project resolves `cloudevents-api` 3.0.0, so the verified test used `cloudevents-json-jackson` 3.0.0 to stay on the same line).

## Properties (from the upstream quickstart)

```properties
kafka.bootstrap.servers=<host>:<port>
kogito.addon.messaging.incoming.defaultName=travellers
mp.messaging.incoming.travellers.connector=smallrye-kafka
mp.messaging.incoming.travellers.value.deserializer=org.apache.kafka.common.serialization.StringDeserializer
mp.messaging.outgoing.kogito_outgoing_stream.connector=smallrye-kafka
mp.messaging.outgoing.kogito_outgoing_stream.topic=processedtravellers
mp.messaging.outgoing.kogito_outgoing_stream.value.serializer=org.apache.kafka.common.serialization.StringSerializer
```

The incoming channel here is `travellers` because `kogito.addon.messaging.incoming.defaultName` renames the default channel (`kogito_incoming_stream`); the outgoing default channel is `kogito_outgoing_stream`. Supply the broker address through the environment (`KAFKA_BOOTSTRAP_SERVERS`), not the file.

## Message payload

A CloudEvent in JSON with `type` equal to the BPMN message name (`travellers`) and `data` holding the payload. The test in `kogito-testing` builds one with `CloudEventBuilder.v1()`.
