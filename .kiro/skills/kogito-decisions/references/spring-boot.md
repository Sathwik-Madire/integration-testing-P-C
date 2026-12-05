# Decisions on Spring Boot

Verified on Kogito 10.2.0 and Spring Boot 3.5.10 through the upstream `process-decisions-springboot` and `process-business-rules-springboot` examples (both build and pass).

## Dependencies

Spring Boot needs one extra starter per mechanism, both with group `org.drools` and the version managed by `kogito-spring-boot-bom`:

| Mechanism | Dependency |
|---|---|
| DMN decisions | `org.drools:drools-decisions-spring-boot-starter` |
| DRL rule units | `org.drools:drools-rules-spring-boot-starter` |

```xml
<dependency>
  <groupId>org.drools</groupId>
  <artifactId>drools-decisions-spring-boot-starter</artifactId>
</dependency>
```

Both artifacts exist on Maven Central at 10.2.0. The decisions starter was also verified with a hand-written DMN model (`dmn-example.md`); a DMN-only project needed no extra component scanning. Alternatively `org.jbpm:jbpm-with-drools-spring-boot-starter` bundles the rules support (not run here).

## Tests

The upstream tests are `@SpringBootTest` REST tests with RestAssured. Component scanning must include the BPMN and rule-unit packages (`new-kogito-app`), otherwise the rule unit class is not found:

```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, classes = OrdersApplication.class)
public class TrafficProcessIT { ... }
```

The class is named `*IT`, so it runs under `mvn verify`.

## DRL on Spring Boot

The upstream Spring Boot applications that use a `.drl` file also scan the package of the generated rule code: `scanBasePackages = { "org.kie.kogito.**", "<app package>", "org.drools.project.model.**" }` (the messaging quickstart does this; it builds and passes on 10.2.0 here). Add `org.drools.project.model.**` when you add rules.
