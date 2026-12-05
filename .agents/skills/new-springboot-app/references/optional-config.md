# Optional configuration

Read only when one of the two situations below applies. Each section names its trigger.

## JPA auditing in the application class (trigger: `has.persistence=true`)

The `new-database` stage owns the persistence layer and adds the `spring-boot-starter-data-jpa` dependency. Only after that dependency is in the pom, change `Application.java` as below; without it the class does not compile. Keep the `@Deployment` annotation from `SKILL.md`.

```java
package <base-package>;

import io.camunda.client.annotation.Deployment;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.data.auditing.DateTimeProvider;
import org.springframework.data.jpa.repository.config.EnableJpaAuditing;

import java.time.OffsetDateTime;
import java.util.Optional;

@SpringBootApplication
@EnableJpaAuditing(dateTimeProviderRef = "offsetDateTimeProvider")
@Deployment(resources = {"classpath*:/*.bpmn", "classpath*:/*.dmn", "classpath*:/*.form"})
public class Application {

    public static void main(String[] args) {
        SpringApplication.run(Application.class, args);
    }

    // Spring's default provider returns LocalDateTime, which Hibernate cannot convert to the
    // OffsetDateTime of @CreatedDate / @LastModifiedDate: InvalidDataAccessApiUsageException at runtime.
    @Bean
    public DateTimeProvider offsetDateTimeProvider() {
        return () -> Optional.of(OffsetDateTime.now());
    }
}
```

When the entities use `Instant` or `LocalDateTime` for audit fields, drop `dateTimeProviderRef`, the bean and its imports, and use plain `@EnableJpaAuditing`.

## ObjectMapper bean missing on Spring Boot 4 (trigger: `required a bean of type ObjectMapper that could not be found`)

Spring Boot 4 does not guarantee a `com.fasterxml.jackson.databind.ObjectMapper` bean for constructor injection. Declare one in its own configuration class, not in a class `new-api` owns:

```java
package <base-package>.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class JacksonConfig {

    @Bean
    @ConditionalOnMissingBean
    public ObjectMapper objectMapper() {
        return new ObjectMapper()
                .registerModule(new JavaTimeModule())
                .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
    }
}
```

Add `com.fasterxml.jackson.datatype:jackson-datatype-jsr310` to the pom (the `JavaTimeModule` is needed for `OffsetDateTime` and `LocalDateTime`). If the parent does not manage its version, use the Jackson version `mvn dependency:tree` shows for `jackson-databind`. Compile afterwards with `mvn -q -DskipTests compile`.
