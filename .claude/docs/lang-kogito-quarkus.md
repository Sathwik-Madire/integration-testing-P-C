# Kogito on Quarkus

Dependency: `org.jbpm:jbpm-with-drools-quarkus`, with `io.quarkus:quarkus-bom` and `org.kie.kogito:kogito-bom` imported (see `.claude/standards/kogito-implementation.md`).

```java
@ApplicationScoped
public class StoreTravellerService {
    public boolean storeTraveller(Traveller traveller) { return true; }
}
```

A BPMN service task calls the bean by `drools:serviceinterface` (class) and `drools:serviceoperation` (method). Beans are plain CDI (`@ApplicationScoped`); inject them with `@Inject`.

Tests:
```java
@QuarkusTest
class OrdersProcessTest {
    @Inject @Named("orders") Process<? extends Model> orders;
}
```

Config: `src/main/resources/application.properties` (`quarkus.*` keys; `quarkus.http.port=8090`).
Build: the `quarkus-maven-plugin` `build` goal generates the process code. Generated sources are under `target/generated-sources/kogito`.
Dev mode: `mvn clean compile quarkus:dev`. Health `/q/health`, OpenAPI `/q/openapi`, Swagger UI `/q/swagger-ui/`.

Scaffold: `new-kogito-app` with `references/quarkus.md`.
