# Messaging on Spring Boot

Signals need none of this. Verified on Kogito 10.2.0 and Spring Boot 3.5.10 with the upstream `process-kafka-quickstart-springboot` project built standalone and a test using `@EmbeddedKafka`. A deployed application points the same settings at a real Kafka broker.

## Dependencies

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-springboot-messaging</artifactId>
</dependency>
<dependency>
  <groupId>org.springframework.kafka</groupId>
  <artifactId>spring-kafka</artifactId>
</dependency>
```

Add `org.kie:kie-addons-springboot-events-process-kafka` only if process, task and variable events must also be published. Test-only: `org.springframework.kafka:spring-kafka-test` (the embedded broker) and `io.cloudevents:cloudevents-json-jackson:3.0.0` (a standalone pom has no managed version; 3.0.0 matches the `cloudevents-api` Kogito pulls in).

## Properties (from the upstream quickstart)

```properties
spring.kafka.bootstrap-servers=<host>:<port>
spring.kafka.consumer.group-id=travellers-group
spring.kafka.consumer.auto-offset-reset=earliest
kogito.addon.cloudevents.kafka.kogito_incoming_stream=travellers
kogito.addon.cloudevents.kafka.kogito_outgoing_stream=processedtravellers
```

The last two map Kogito's default channels to the topics. Supply the broker address through the environment (`SPRING_KAFKA_BOOTSTRAP_SERVERS`), not the file.

## Component scan

The upstream quickstart application class scans `"org.kie.kogito.**"`, `"org.kie.kogito.tests.**"` and `"org.drools.project.model.**"`. The last package holds the code generated for the project's DRL rules; a Spring Boot application that uses a `.drl` file needs it in `scanBasePackages` (`kogito-decisions`).

## Message payload

A CloudEvent in JSON with `type` equal to the BPMN message name (`travellers`) and `data` holding the payload.
