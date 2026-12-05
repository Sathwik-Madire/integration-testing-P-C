# Spring Boot + Camunda 7: minimal host application

Read this at Stage 4 when the backend skeleton is created. In the Orkest pipeline
the versions are the `camunda7` row of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`
(see `.claude/standards/camunda7-implementation.md`).

## Contents

- Version pairing (check before writing the pom)
- Dependencies (Maven)
- `src/main/resources/application.yaml`
- Frontend on another origin?
- Where the process files go (auto-deploy)
- Application entry point
- Run, deploy, smoke-test
- Standalone engine (not for running the app's process)
- Out of scope here

## Version pairing (check before writing the pom)

Each Camunda 7 minor release supports specific Spring Boot minors, and the pairing
moves every release — **verify it in Camunda's "Spring Boot version compatibility"
docs table for the chosen starter version; don't guess from memory.** Stable rules:

- Camunda 7.20+ supports Spring Boot 3 (Jakarta, Java 17+); 7.19 and older are
  Spring Boot 2.x (`javax`, Java 11+). Never mix a Spring Boot 3 app with a 7.19-or-older starter.
- Prefer the latest 7.x patch release your Spring Boot line is listed for.

If unsure, look at the project's existing `pom.xml`/`build.gradle` first; for a
new project, ask or state the pair you assumed. Never mix a Spring Boot 3 app with
a 7.19-or-older starter (`javax` vs `jakarta`).

## Dependencies (Maven)

```xml
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.camunda.bpm</groupId>
      <artifactId>camunda-bom</artifactId>
      <version>${camunda.version}</version>
      <scope>import</scope><type>pom</type>
    </dependency>
  </dependencies>
</dependencyManagement>

<dependencies>
  <dependency><groupId>org.camunda.bpm.springboot</groupId>
    <artifactId>camunda-bpm-spring-boot-starter-rest</artifactId></dependency>   <!-- engine + /engine-rest -->
  <dependency><groupId>org.camunda.bpm.springboot</groupId>
    <artifactId>camunda-bpm-spring-boot-starter-webapp</artifactId></dependency> <!-- Cockpit/Tasklist/Admin -->
  <dependency><groupId>com.h2database</groupId><artifactId>h2</artifactId></dependency>  <!-- dev only -->

  <!-- tests -->
  <dependency><groupId>org.camunda.bpm.assert</groupId>
    <artifactId>camunda-bpm-assert</artifactId><scope>test</scope></dependency>
  <dependency><groupId>org.camunda.bpm.extension</groupId>
    <artifactId>camunda-bpm-junit5</artifactId><scope>test</scope></dependency>
</dependencies>
```

Variants: `camunda-bpm-spring-boot-starter` (engine only),
`camunda-bpm-spring-boot-starter-external-task-client` (for *workers* in a separate
app; it talks to the engine over REST and does not embed one).

## `src/main/resources/application.yaml`

```yaml
spring:
  datasource:                       # replace H2 with PostgreSQL/etc. for anything real
    url: jdbc:h2:file:./camunda-h2-db;DB_CLOSE_ON_EXIT=FALSE
    username: sa
    password: sa

camunda.bpm:
  admin-user: { id: demo, password: demo }   # dev only — never ship defaults
  history-level: full
  database.schema-update: true
  generic-properties:
    properties:
      historyTimeToLive: P30D           # engine default so models without a TTL still deploy
      enforceHistoryTimeToLive: true    # 7.20+: reject deployments with no TTL
  # job-execution.deployment-aware: true   # multi-node: only run jobs for locally deployed definitions
```

## Frontend on another origin?
If the UI is a separate dev server/SPA, add CORS (`references/cors.md`, `.claude/skills/camunda7-development/assets/CorsConfig.template.java`)
and the `app.cors.allowed-origins` property. A UI served from this app's `static/` folder needs none.

## Where the process files go (auto-deploy)

Everything under `src/main/resources/` matching `*.bpmn`, `*.dmn`, `*.form`
(and `*.cmmn`) is deployed at startup. Keep them together:

```
src/main/resources/
  application.yaml
  processes/order.bpmn        # <- the skill's output
  processes/risk.dmn
  forms/loanReview.form       # formRef="loanReview" resolves by form id/file name
```

Restrict/relocate the scan with `META-INF/processes.xml` only if needed.

## Application entry point

```java
@SpringBootApplication
public class Application {
    public static void main(String[] args) { SpringApplication.run(Application.class, args); }
}
```

Delegates referenced as `${beanName}` must be Spring beans with that exact name:
`@Component("beanName")` on a class implementing `JavaDelegate`.

## Run, deploy, smoke-test

```bash
mvn spring-boot:run           # engine REST at http://localhost:8080/engine-rest
node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs smoke http://localhost:8080/engine-rest \
     src/main/resources/processes/order.bpmn --user demo:demo --var amount=100 --cleanup
```

`smoke` deploys the files, starts the process by key, and reports **incidents**
(unresolved beans, bad JUEL, failing delegates). Exit 1 = something is wrong. A
process parked at an external-task or user task with no incident is healthy.

## Standalone engine (not for running the app's process)

A standalone Camunda 7 Run is a separate engine with its own database. It cannot run this application's process (the delegate beans live in the app). A person installs it; the pipeline pulls no image and downloads nothing. Use it, if Studio names one, only to deploy a bean-free model.

## Out of scope here

REST controllers, persistence, security configuration and the frontend belong to the stages and skills that own them (`new-api`, `new-database`, `new-react-app`).
