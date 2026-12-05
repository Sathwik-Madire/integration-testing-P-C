# Testing on Spring Boot

Verified on Kogito 10.2.0 and Spring Boot 3.5.10 with `mvn -B clean test` (both tests passed).

## Dependencies

Already in the `new-kogito-app` scaffold: `spring-boot-starter-test` and `io.rest-assured:rest-assured`, both test scope.

## Process API test

```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, classes = OrdersApplication.class)
public class OrdersTest {

    @Autowired
    @Qualifier("orders")
    Process<? extends Model> orders;

    // ... the test body from SKILL.md
}
```

Imports: `org.springframework.boot.test.context.SpringBootTest`, `org.springframework.beans.factory.annotation.Autowired`, `org.springframework.beans.factory.annotation.Qualifier`, `org.kie.kogito.Model`, `org.kie.kogito.process.Process`, `org.kie.kogito.process.ProcessInstance`. The `@Qualifier` value is the BPMN process `id`. `classes` is the application class, which must scan `org.kie.kogito.**` and the BPMN package (`new-kogito-app`).

## REST test

With a random port, tell RestAssured where the server is:

```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, classes = OrdersApplication.class)
public class WaiterRestTest {

    @LocalServerPort
    int port;

    @BeforeEach
    void setUp() {
        RestAssured.port = port;
    }

    // ... the given()...post("/waiter") test from SKILL.md
}
```

Imports: `org.springframework.boot.test.web.server.LocalServerPort`, `io.restassured.RestAssured`, `org.junit.jupiter.api.BeforeEach`.

## Notes

- The upstream Spring Boot tests add `@DirtiesContext(classMode = ClassMode.AFTER_EACH_TEST_METHOD)` so each method starts with a fresh in-memory task store; add it when tests share user tasks.

## Message flow test (embedded Kafka)

Verified with the upstream Kafka quickstart on Spring Boot 3.5.10. Test dependencies: `org.springframework.kafka:spring-kafka-test` and `io.cloudevents:cloudevents-json-jackson:3.0.0`. The broker runs inside the test JVM; no Docker or installed Kafka is involved.

```java
@SpringBootTest(classes = QuickstartApplication.class,
        properties = { "spring.kafka.bootstrap-servers=${spring.embedded.kafka.brokers}" })
@EmbeddedKafka(partitions = 1, topics = { "travellers", "processedtravellers" })
public class MessagingTest {

    @Autowired EmbeddedKafkaBroker broker;
    @Autowired KafkaTemplate<String, String> template;
    @Autowired ObjectMapper mapper;

    @Test
    public void startMessageRunsTheProcessAndEndMessageIsEmitted() throws Exception {
        Map<String, Object> props = KafkaTestUtils.consumerProps("verify", "true", broker);
        props.put("auto.offset.reset", "earliest");
        try (Consumer<String, String> consumer = new DefaultKafkaConsumerFactory<>(props, new StringDeserializer(), new StringDeserializer()).createConsumer()) {
            broker.consumeFromAnEmbeddedTopic(consumer, "processedtravellers");

            String event = mapper.writeValueAsString(CloudEventBuilder.v1()
                    .withId(UUID.randomUUID().toString())
                    .withSource(URI.create(""))
                    .withType("travellers")                   // the start message name in the BPMN
                    .withTime(OffsetDateTime.now())
                    .withData(mapper.writeValueAsString(traveller).getBytes())
                    .build());
            template.send("travellers", event).get();

            ConsumerRecord<String, String> record = KafkaTestUtils.getSingleRecord(consumer, "processedtravellers", Duration.ofSeconds(20));
            JsonNode out = mapper.readTree(record.value());     // out.get("data") is the payload
        }
    }
}
```

The topic names are the ones mapped in `kogito.addon.cloudevents.kafka.*` (`kogito-eventing`). The `ObjectMapper` bean comes from Spring Boot's JSON auto-configuration.
