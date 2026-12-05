# Kogito Implementation Standard

Authoritative conventions for Kogito (Apache KIE) projects. Skills cite this standard; they do not restate it. This is the only place versions are pinned.

## Versions (verified 2026-10-19)

| Item | Value |
|------|-------|
| Kogito / Apache KIE | 10.2.0 (Maven Central `release`) |
| JDK | 17 minimum (`maven.compiler.release=17`); runs on 21 |
| Maven | 3.9.6+ |
| Quarkus | 3.27.2 (`io.quarkus:quarkus-bom`) |
| Spring Boot | 3.5.10 (`spring-boot-starter-parent`) |
| Application port | 8090 (keeps a Camunda C8 Run on 8080 free) |

The template poms in `.claude/skills/new-kogito-app/references/` hold `{{tokens}}`, not versions: this table is the only place a version, the JDK release or the port is written, and the skill fills the tokens from it. After changing a row, run the scaffold verification in `new-kogito-app` once for each runtime.

Check for a newer release before changing a pin: `curl -s https://repo1.maven.org/maven2/org/kie/kogito/kogito-bom/maven-metadata.xml | grep "<release>"`. Move Kogito, Quarkus and Spring Boot together, since each Kogito release targets one Quarkus and one Spring Boot version.

## Runtime selection

Quarkus and Spring Boot are both supported and neither is the default.

1. If the project already has a `pom.xml`, detect the runtime: `io.quarkus:quarkus-bom` or `quarkus-maven-plugin` means Quarkus; `spring-boot-starter-parent` or `spring-boot-maven-plugin` means Spring Boot.
2. Otherwise take it from the user's requirement.
3. If still unclear, ask the user one question before generating anything.

Shared guidance lives in each skill's `SKILL.md`. Runtime-specific code, annotations and config keys live in that skill's `references/quarkus.md` and `references/spring-boot.md`. Load only the one for the chosen runtime.

## Self-contained runtime

The Kogito application is the runtime, the way C8 Run is for Camunda. No skill step, prerequisite or verification gate may require Docker, a message broker, Data Index or a standalone Jobs Service. Persistence is in-memory unless a requirement says otherwise. A relational database (PostgreSQL) is an opt-in for durable state, including durable timers and user tasks, which run inside the application; its connection details come from environment variables and are never hardcoded. Messaging is tested with an in-memory connector (Quarkus) or an embedded broker (Spring Boot), so no installed broker is needed to verify it.

## Coordinates

| | Quarkus | Spring Boot |
|---|---|---|
| BOMs | `io.quarkus:quarkus-bom`, `org.kie.kogito:kogito-bom` | `spring-boot-starter-parent`, `org.kie.kogito:kogito-spring-boot-bom` |
| Runtime | `org.jbpm:jbpm-with-drools-quarkus` | `org.jbpm:jbpm-spring-boot-starter` |
| Process management | `org.kie:kie-addons-quarkus-process-management` | `org.kie:kie-addons-springboot-process-management` |
| Build plugin | `io.quarkus:quarkus-maven-plugin` (goal `build`) | `org.kie.kogito:kogito-maven-plugin` (goal `generateModel`) and `spring-boot-maven-plugin` (goal `repackage`) |
| Run | `mvn clean compile quarkus:dev` | `mvn clean compile spring-boot:run` |
| Tests | `@QuarkusTest` | `@SpringBootTest` |

`org.jbpm:jbpm-with-drools-spring-boot-starter` also exists for Spring Boot projects that use rules.

Add-ons verified on 10.2.0 (all versions come from the imported Kogito BOM):

| Need | Quarkus | Spring Boot |
|---|---|---|
| DMN and DRL rule units | bundled in `jbpm-with-drools-quarkus` | `org.drools:drools-decisions-spring-boot-starter` and `org.drools:drools-rules-spring-boot-starter` |
| Filesystem persistence | `org.kie:kie-addons-quarkus-persistence-filesystem` | `org.kie:kie-addons-springboot-persistence-filesystem` |
| JDBC persistence (PostgreSQL) | `org.kie:kie-addons-quarkus-persistence-jdbc`, `io.quarkus:quarkus-jdbc-postgresql`, `io.quarkus:quarkus-agroal` | `org.kie:kie-addons-springboot-persistence-jdbc`, `org.postgresql:postgresql`, `org.springframework.boot:spring-boot-starter-jdbc` |
| Durable timers (with JDBC) | `org.kie:kogito-addons-quarkus-embedded-jobs`, `org.kie:kogito-addons-quarkus-embedded-jobs-jpa` | `org.kie:kogito-addons-springboot-embedded-jobs`, `org.kie:kogito-addons-springboot-embedded-jobs-jpa` (JDBC URL needs `?stringtype=unspecified`) |
| Durable user tasks (with JDBC) | `org.jbpm:jbpm-addons-quarkus-usertask-storage-jpa` | `org.jbpm:jbpm-addons-springboot-usertask-storage-jpa` (needs scanning of `org.jbpm.usertask.jpa.springboot` and `@EnableJpaRepositories`) |
| Messaging (CloudEvents over a connector) | `org.kie:kie-addons-quarkus-messaging`, `io.quarkus:quarkus-messaging-kafka` | `org.kie:kie-addons-springboot-messaging`, `org.springframework.kafka:spring-kafka` |

## Project conventions

- BPMN, DMN and DRL files go under `src/main/resources/`. Kogito generates the process classes and REST endpoints at build time (`target/generated-sources/kogito`).
- Process validation and code generation run in the `package` phase (Spring Boot: from `process-classes`). `mvn compile` does not validate BPMN, so use `mvn -B clean package -DskipTests` to check a model.
- Each process `id` becomes the REST base path (`id="orders"` gives `POST /orders`).
- The `drools:packageName` of each process is the Java package of its generated code.
- The application port is the one in the table above, so a Camunda C8 Run on 8080 never collides. Other skills show `8090` in examples; read the port from this table, or from the project, instead of copying it.
- Base package: the project slug without hyphens (`it-support-ticket-triage` gives `itsupporttickettriage`), directly under `src/main/java` and `src/test/java`; never `com` or an organization segment.
- Never name the Spring Boot main class `Application`. Kogito generates `org.kie.kogito.app.Application`, and the duplicate bean name fails context startup. Use a project-specific name such as `OrdersApplication`.
- Spring Boot component scanning must include `org.kie.kogito.**` and the `drools:packageName` of every process: `@SpringBootApplication(scanBasePackages = { "org.kie.kogito.**", "<app package>", "<bpmn package>.**" })`.
- Do not copy the `999-SNAPSHOT` version from the upstream examples repository. Use the pinned release.

## Security

`security-preflight.md` applies with the Kogito reading: expressions are Java, Drools or DMN FEEL as the model says (never `camunda:`/Zeebe FEEL rules), there are no job types (BP-07 and JW rows read as service-task bean, work item handler and REST work item rules), no script task unless the plan decides it, no secret in a model or `application.properties` committed to the repository, and every REST work item target and handler class is named in the plan.
