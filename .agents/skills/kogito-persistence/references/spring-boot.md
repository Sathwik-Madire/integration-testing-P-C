# Persistence on Spring Boot

Verified on Kogito 10.2.0, Spring Boot 3.5.10, and PostgreSQL 17.4 (a local installation, no containers).

## Filesystem

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-springboot-persistence-filesystem</artifactId>
</dependency>
```

```properties
kogito.persistence.filesystem.path=target/kogito-instances
```

The version comes from the imported `kogito-spring-boot-bom`. The add-on's factory reads `kogito.persistence.filesystem.path` (default `/tmp`).

## JDBC with PostgreSQL

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-springboot-persistence-jdbc</artifactId>
</dependency>
<dependency>
  <groupId>org.postgresql</groupId>
  <artifactId>postgresql</artifactId>
</dependency>
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-jdbc</artifactId>
</dependency>
```

`application.properties` carries only non-secret settings:

```properties
kogito.persistence.type=jdbc
kie.flyway.enabled=true
spring.flyway.enabled=false
```

`kie.flyway.enabled=true` lets Kogito create its own schema; `spring.flyway.enabled=false` keeps Spring's Flyway from running (the upstream `process-postgresql-persistence-springboot` example sets both).

Supply the connection when starting the app, through the environment (Spring maps these variables to `spring.datasource.*`):

```
SPRING_DATASOURCE_URL=jdbc:postgresql://<host>:<port>/<database>
SPRING_DATASOURCE_USERNAME=<user>
SPRING_DATASOURCE_PASSWORD=<password>
```

## Durable timers and user tasks (JDBC setup)

Verified against a fresh PostgreSQL 17 database. Add to the JDBC dependencies above:

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kogito-addons-springboot-embedded-jobs</artifactId>
</dependency>
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kogito-addons-springboot-embedded-jobs-jpa</artifactId>
</dependency>
<dependency>
  <groupId>org.jbpm</groupId>
  <artifactId>jbpm-addons-springboot-usertask-storage-jpa</artifactId>
</dependency>
```

Two Spring-specific settings are required; without them the add-ons fail or are silently ignored:

1. **Scan the user task add-on and its repositories.** Its beans live in `org.jbpm.usertask.jpa.springboot`, outside the scaffold's scan, so without this Kogito keeps the in-memory task store and `jbpm_user_tasks` stays empty even though the tables exist:

   ```java
   @SpringBootApplication(scanBasePackages = { "org.kie.kogito.**", "<app package>", "org.jbpm.usertask.jpa.springboot.**" })
   @EnableJpaRepositories("org.jbpm.usertask.jpa.springboot.repository")
   public class OrdersApplication { ... }
   ```

   The embedded-jobs classes sit under `org.kie.kogito`, which the scaffold already scans.

2. **Add `?stringtype=unspecified` to the JDBC URL.** The jobs table stores JSON in a `jsonb` column; without the parameter the first timer fails with `column "recipient" is of type jsonb but expression is of type character varying` (HTTP 500 or 400 on the start request). Supply it through the environment:

   ```
   SPRING_DATASOURCE_URL=jdbc:postgresql://<host>:<port>/<database>?stringtype=unspecified
   ```

Properties used in the verified setup: `kogito.persistence.type=jdbc`, `kie.flyway.enabled=true`, `spring.flyway.enabled=false`.

Observed: after the settings above, a task created before a restart was listed, claimed and completed afterwards (the process continued), and a 30-second boundary timer fired after a restart.

## Notes

- The application class must still scan `org.kie.kogito.**` and the BPMN package (`new-kogito-app`); persistence adds beans that live under `org.kie.kogito`.
- Rebuild with `mvn -B clean package -DskipTests` after adding a dependency.
