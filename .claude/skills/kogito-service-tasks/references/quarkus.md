# Service tasks on Quarkus

Verified on Kogito 10.2.0 and Quarkus 3.27.2.

## Bean

A CDI bean. Use `@ApplicationScoped`; inject collaborators with `@Inject`. The class is referenced by its fully qualified name in the BPMN `drools:serviceinterface`.

```java
package org.acme.wb;

import jakarta.enterprise.context.ApplicationScoped;

@ApplicationScoped
public class StockService {

    public boolean reserve(Order order) {
        return order.getAmount() <= 100;
    }
}
```

Domain classes (`Order`) are plain classes with a no-argument constructor and getters and setters, in `src/main/java`.

## Script helper

A script task can call a static method, which keeps logic out of the XML (the upstream `ErrorHandlingScript` pattern). Quarkus applications log through JBoss Logging:

```java
public class Audit {
    private static final Logger LOG = Logger.getLogger(Audit.class);   // org.jboss.logging.Logger
    public static void log(String text) { LOG.info("AUDIT " + text); }
}
```

Call it from BPMN as `org.acme.wb.Audit.log("audit " + order.getId());`.

## Work item handler registration

Register the handler in an `@ApplicationScoped` subclass of `DefaultWorkItemHandlerConfig`, by the task name used in `drools:taskName`:

```java
import org.kie.kogito.process.impl.DefaultWorkItemHandlerConfig;
import jakarta.enterprise.context.ApplicationScoped;

@ApplicationScoped
public class CustomWorkItemHandlerConfig extends DefaultWorkItemHandlerConfig {

    {
        register("CustomTask", new CustomTaskWorkItemHandler());
    }
}
```

The handler class itself has no framework annotation (see `SKILL.md`). The upstream example uses one such config class and registers every handler in its initializer block; do the same.

## Notes

- `System.out.println` from scripts did not show in the application log of the packaged Quarkus app during verification; use a logger.
