# Persistence on Quarkus

Verified on Kogito 10.2.0, Quarkus 3.27.2, and PostgreSQL 17.4 (a local installation, no containers).

## Filesystem

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-quarkus-persistence-filesystem</artifactId>
</dependency>
```

```properties
kogito.persistence.filesystem.path=target/kogito-instances
```

The version comes from the imported `kogito-bom`. The add-on's factory reads `kogito.persistence.filesystem.path` (default `/tmp`).

## JDBC with PostgreSQL

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kie-addons-quarkus-persistence-jdbc</artifactId>
</dependency>
<dependency>
  <groupId>io.quarkus</groupId>
  <artifactId>quarkus-jdbc-postgresql</artifactId>
</dependency>
<dependency>
  <groupId>io.quarkus</groupId>
  <artifactId>quarkus-agroal</artifactId>
</dependency>
```

`application.properties` carries only non-secret settings:

```properties
kogito.persistence.type=jdbc
quarkus.datasource.db-kind=postgresql
kie.flyway.enabled=true
```

Supply the connection when starting the app, through the environment (Quarkus maps these variables to `quarkus.datasource.*`):

```
QUARKUS_DATASOURCE_JDBC_URL=jdbc:postgresql://<host>:<port>/<database>
QUARKUS_DATASOURCE_USERNAME=<user>
QUARKUS_DATASOURCE_PASSWORD=<password>
```

`quarkus.datasource.db-kind` is a build-time setting, so keep it in the file. The upstream `process-postgresql-persistence-quarkus` example adds `%dev.quarkus.kogito.devservices.enabled=false` and a dev-services image for containers; neither applies when you use an existing database.

## Durable timers and user tasks (JDBC setup)

Verified against a fresh PostgreSQL 17 database: add these to the JDBC dependencies above.

```xml
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kogito-addons-quarkus-embedded-jobs</artifactId>
</dependency>
<dependency>
  <groupId>org.kie</groupId>
  <artifactId>kogito-addons-quarkus-embedded-jobs-jpa</artifactId>
</dependency>
<dependency>
  <groupId>org.jbpm</groupId>
  <artifactId>jbpm-addons-quarkus-usertask-storage-jpa</artifactId>
</dependency>
```

Properties used in the verified setup:

```properties
kogito.persistence.type=jdbc
quarkus.datasource.db-kind=postgresql
kie.flyway.enabled=true
quarkus.flyway.migrate-at-start=true
```

Flyway then created the `job_details` table (a scheduled timer is a row with `status` `SCHEDULED` and a `fire_time`), the `jbpm_user_tasks*` tables, and the runtime tables. The upstream `process-usertasks-timer-quarkus` example uses the same add-ons; its other settings (Kafka, Data Index, a separate Jobs Service URL) are not needed for this.

Observed: a 30-second boundary timer fired after a restart both while the app was running and, for a timer that expired during downtime, at the next start. A user task created before a restart was listed afterwards.

## Notes

- After adding a dependency, rebuild with `mvn -B clean package -DskipTests` and restart the app.
- The health endpoint `/q/health` gains a "Database connections health check" entry once a datasource is configured.
