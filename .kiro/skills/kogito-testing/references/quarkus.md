# Testing on Quarkus

Verified on Kogito 10.2.0 and Quarkus 3.27.2 with `mvn -B clean test` (both tests passed).

## Dependencies

Already in the `new-kogito-app` scaffold: `io.quarkus:quarkus-junit5` and `io.rest-assured:rest-assured`, both test scope.

## Process API test

```java
@QuarkusTest
public class OrdersTest {

    @Named("orders")
    @Inject
    Process<? extends Model> orders;

    // ... the test body from SKILL.md
}
```

Imports: `io.quarkus.test.junit.QuarkusTest`, `jakarta.inject.Inject`, `jakarta.inject.Named`, `org.kie.kogito.Model`, `org.kie.kogito.process.Process`, `org.kie.kogito.process.ProcessInstance`. The `@Named` value is the BPMN process `id`.

## REST test

`@QuarkusTest` starts the application and points RestAssured at it, so no port setup is needed:

```java
@QuarkusTest
public class WaiterRestTest {
    @Test
    public void signalResumesTheInstance() { /* given()...post("/waiter") as in SKILL.md */ }
}
```

The scaffold sets `quarkus.http.test-port=0`, so tests use a free port.

## Message flow test (in-memory connector)

Verified with the upstream Kafka quickstart on Quarkus 3.27.2. Test dependencies: `io.smallrye.reactive:smallrye-reactive-messaging-in-memory`, `org.awaitility:awaitility`, `io.cloudevents:cloudevents-json-jackson` (3.0.0).

A test resource switches the channels to the in-memory connector:

```java
public class InMemoryMessagingResource implements QuarkusTestResourceLifecycleManager {

    @Override
    public Map<String, String> start() {
        Map<String, String> properties = new HashMap<>();
        properties.putAll(InMemoryConnector.switchIncomingChannelsToInMemory("travellers"));
        properties.putAll(InMemoryConnector.switchOutgoingChannelsToInMemory("kogito_outgoing_stream"));
        return properties;
    }

    @Override
    public void stop() {
        InMemoryConnector.clear();
    }
}
```

The test sends a CloudEvent and waits for the end message:

```java
@QuarkusTest
@QuarkusTestResource(InMemoryMessagingResource.class)
public class MessagingTest {

    @Inject @Any InMemoryConnector connector;

    @Test
    public void startMessageRunsTheProcessAndEndMessageIsEmitted() throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        mapper.registerModule(JsonFormat.getCloudEventJacksonModule());
        InMemorySource<String> incoming = connector.source("travellers");
        InMemorySink<String> outgoing = connector.sink("kogito_outgoing_stream");

        String event = mapper.writeValueAsString(CloudEventBuilder.v1()
                .withId(UUID.randomUUID().toString())
                .withSource(URI.create(""))
                .withType("travellers")                       // the start message name in the BPMN
                .withTime(OffsetDateTime.now())
                .withData(mapper.writeValueAsString(traveller).getBytes())
                .build());
        incoming.send(event);

        await().atMost(Duration.ofSeconds(10)).until(() -> outgoing.received().size() == 1);
        JsonNode out = mapper.readTree(outgoing.received().get(0).getPayload());   // out.get("data") is the payload
    }
}
```

The channel names are the ones in the application's messaging properties (`kogito-eventing`).
