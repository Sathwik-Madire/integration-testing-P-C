# Service tasks on Spring Boot

Verified on Kogito 10.2.0 and Spring Boot 3.5.10.

## Bean

A Spring bean. Use `@Component` (or `@Service`); inject collaborators through the constructor or `@Autowired`. The class is referenced by its fully qualified name in the BPMN `drools:serviceinterface`. It must be inside the component scan: the application class scans `org.kie.kogito.**` plus the application package (`new-kogito-app`).

```java
package org.acme.wb;

import org.springframework.stereotype.Component;

@Component
public class StockService {

    public boolean reserve(Order order) {
        return order.getAmount() <= 100;
    }
}
```

Domain classes (`Order`) are plain classes with a no-argument constructor and getters and setters, in `src/main/java`.

## Script helper

A script task can call a static method. Spring Boot applications log through SLF4J:

```java
public class Audit {
    private static final Logger LOG = LoggerFactory.getLogger(Audit.class);   // org.slf4j
    public static void log(String text) { LOG.info("AUDIT " + text); }
}
```

## Work item handler registration

Register the handler in a `@Component` subclass of `DefaultWorkItemHandlerConfig`, by the task name used in `drools:taskName`:

```java
import org.kie.kogito.process.impl.DefaultWorkItemHandlerConfig;
import org.springframework.stereotype.Component;

@Component
public class CustomWorkItemHandlerConfig extends DefaultWorkItemHandlerConfig {

    {
        register("CustomTask", new CustomTaskWorkItemHandler());
    }
}
```

The handler class itself has no framework annotation (see `SKILL.md`). Use one such config class and register every handler in its initializer block, as the upstream Quarkus example does.

## Notes

- The only differences from Quarkus are the bean and config annotations, the logger, and the test annotation (`kogito-testing`). The BPMN and the handler class are identical.
- A Spring Boot app cannot start with no process at all (`new-kogito-app`).
