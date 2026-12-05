# Kogito on Spring Boot

Dependency: `org.jbpm:jbpm-spring-boot-starter`, with `spring-boot-starter-parent` as the parent and `org.kie.kogito:kogito-spring-boot-bom` imported (see `.claude/standards/kogito-implementation.md`).

```java
@Component
public class StoreTravellerService {
    public boolean storeTraveller(Traveller traveller) { return true; }
}
```

A BPMN service task calls the bean by `drools:serviceinterface` (class) and `drools:serviceoperation` (method). Beans are Spring beans (`@Component`, `@Service`); inject them with `@Autowired`.

Main class: `@SpringBootApplication(scanBasePackages = { "org.kie.kogito.**", "<app package>", "<bpmn package>.**" })`. Do not name it `Application`: Kogito generates a bean with that name and startup fails.

Tests:
```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, classes = OrdersApplication.class)
class OrdersProcessTest {
    @Autowired @Qualifier("orders") Process<? extends Model> orders;
}
```

Config: `src/main/resources/application.properties` (`server.port=8090`).
Build: the `kogito-maven-plugin` `generateModel` goal generates the process code, and `spring-boot-maven-plugin` `repackage` builds the jar.
Dev run: `mvn clean compile spring-boot:run`. Health `/actuator/health`, OpenAPI `/v3/api-docs`, Swagger UI `/swagger-ui/index.html`.

Scaffold: `new-kogito-app` with `references/spring-boot.md`.
