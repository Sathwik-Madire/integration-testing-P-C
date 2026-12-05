---
name: new-springboot-app
license: Proprietary
compatibility: Requires Maven and the JDK the project's version row names.
description: Scaffolds or repairs the Spring Boot base of a Camunda 8 backend: pom.xml with the Camunda starter, application.yaml camunda.client, @Deployment class. Use when the backend pom or application.yaml is missing or the build fails. Not for controllers (use new-api) or workers (use camunda-job-workers).
argument-hint: "[process name and worker/task types needed]"
---

# New Spring Boot App: Camunda 8 foundation

Builds the foundation in `projects/<project-slug>/backend/`: dependencies, configuration, deployment, bootstrap. Read `camunda-dev-guide.md` and `lang-java.md` in `.claude/docs/` first.

Ownership: `new-api` owns controllers, DTOs, the WebClient, CORS and the web-client and validation dependencies; `camunda-job-workers` owns worker code; `new-database` owns JPA, Flyway and their dependencies (persistence additions to the application class: [references/optional-config.md](references/optional-config.md)). Do not generate any of those here.

If the project has `.agents/generation-state.json`, this is the `backend-implementation` stage: run `check-gate --stage backend-implementation` first (needs an approved `backend-plan`), `start` before scaffolding and `complete --summary "..."` after. A change to already-complete code needs the user's approval of a diff, then `record-revision`.

$ARGUMENTS

## Steps

1. Run the gate check above when the project has state.
2. Read the project's version row (the stack source of truth is `.claude/standards/camunda-implementation.md`, section "Spring Boot - Version Compatibility"): `engine.js status --project projects/<slug> --json` gives `engineVersion`, `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` gives the row. Resolve every placeholder below from it. A `null` field is not confirmed: verify it with `camunda-docs` or record an explicit assumption.
3. Write `pom.xml`, `src/main/resources/application.yaml` and `Application.java` from the templates below.
4. Compile: `mvn -q -DskipTests compile` in `projects/<project-slug>/backend`. On an error fix the cause (repository block, versions, imports) and compile again until it exits 0.
5. Add the REST layer with `new-api` and the workers with `camunda-job-workers` (only when the BPMN has service tasks), compiling again after each.
6. Start the app (`mvn spring-boot:run` with the local Camunda 8 Run from `.claude/docs/env-c8run.md` running) and confirm the process definition is deployed; if it is not, read the startup log and `/fix-error`.

## Layout

Base package and the packages below follow `.claude/standards/camunda-implementation.md` and `.claude/standards/camunda-artifacts.md` (Project Directory Layout).

```text
backend/
  pom.xml
  src/main/java/<base-package>/
    Application.java
    workers/ services/ api/ models/ repositories/    (created by the skills that own them)
  src/main/resources/application.yaml
```

The approved BPMN, DMN and forms stay in `projects/<project-slug>/resources/` (single source, never duplicated into `src/main/resources`); the pom copies them onto the classpath.

## pom.xml

Placeholders in capitals are replaced from the version row, never left in and never typed from memory:

| Placeholder | Take from |
|---|---|
| `SPRING_BOOT_VERSION` | row `springBoot`; a range such as `3.4.x` means the latest patch of that minor, looked up in Maven Central |
| `JAVA_VERSION` | row `java` (for a range, the major of the installed JDK that satisfies it) |
| `STARTER_ARTIFACT_ID`, `STARTER_VERSION` | row `starter` (`8.N.x` = latest 8.N patch, declared explicitly) |
| `WEB_STARTER` | `spring-boot-starter-web` on Spring Boot 3, `spring-boot-starter-webmvc` on Spring Boot 4 |

```xml
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>SPRING_BOOT_VERSION</version>
  <relativePath/>
</parent>

<properties>
  <java.version>JAVA_VERSION</java.version>
  <camunda.version>STARTER_VERSION</camunda.version>
  <!-- Spring Boot 4 only: HTTP client pins, see the rules below
  <httpclient5.version>HTTPCLIENT5_VERSION</httpclient5.version>
  <httpcore5.version>HTTPCORE5_VERSION</httpcore5.version>
  <httpcore5-h2.version>HTTPCORE5_VERSION</httpcore5-h2.version> -->
</properties>

<repositories>
  <repository>
    <id>camunda-nexus</id>
    <url>https://artifacts.camunda.com/artifactory/releases/</url>
  </repository>
</repositories>
<pluginRepositories>
  <pluginRepository>
    <id>camunda-nexus</id>
    <url>https://artifacts.camunda.com/artifactory/releases/</url>
  </pluginRepository>
</pluginRepositories>

<dependencies>
  <dependency>
    <groupId>io.camunda</groupId>
    <artifactId>STARTER_ARTIFACT_ID</artifactId>
    <version>${camunda.version}</version>
  </dependency>
  <dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>WEB_STARTER</artifactId>
  </dependency>
  <dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-test</artifactId>
    <scope>test</scope>
  </dependency>
</dependencies>

<build>
  <resources>
    <resource><directory>src/main/resources</directory></resource>
    <resource><directory>../database/schema</directory><targetPath>db/migration</targetPath></resource>
    <resource>
      <directory>../resources</directory>
      <includes><include>*.bpmn</include><include>*.dmn</include><include>*.form</include></includes>
    </resource>
  </resources>
  <plugins>
    <plugin>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin>
  </plugins>
</build>
```

Rules:

- `io.camunda` artifacts are not on Maven Central: without the Nexus repository blocks the build fails with "artifact not found".
- No Camunda BOM import (`.claude/standards/camunda-implementation.md`, "No BOM"): it pulls Spring Boot classes of a newer version than the parent and fails at startup with `ClassNotFoundException`.
- Parent and starter always come from the same row; never bump only one. An existing project keeps its stack until the person approves a move.
- On Spring Boot 4, uncomment the HTTP client block and take the values from the row's `migration` block (`httpclient5`, `httpcore5`): the Camunda client rejects the older versions Spring Boot 4 manages, and the app fails at start with `NoSuchMethodError`. When the row has `null` there, resolve them with `mvn dependency:tree` and note the assumption.
- The process-test dependency is added in Stage 8 (`.claude/skills/camunda-process-test`, `stage-8-verify.md`); the starter does not need to equal the cluster patch version.

## application.yaml

For the `camunda-spring-boot-starter` artifact (8.8 and later); for a row whose starter is `spring-boot-starter-camunda-sdk` (8.6, 8.7) verify the property names with `camunda-docs` first.

```yaml
server:
  port: <APP_PORT>              # a free port other than the Camunda 8 Run REST port; the value new-api and the frontend's API base URL use

camunda:
  client:
    mode: self-managed          # kebab-case
    grpc-address: <gRPC address with scheme, from .claude/docs/env-c8run.md>
    rest-address: <REST address without /v2, from .claude/docs/env-c8run.md>
    auth:
      method: none              # local Camunda 8 Run only (no login, see the implementation standard); for any other cluster use method: oidc with client-id, client-secret and issuer-url read from ${CAMUNDA_...} environment variables
```

- `mode: selfManaged` and `mode: simple` fail with `No enum constant ClientMode`.
- `grpc-address` and `rest-address` are direct children of `camunda.client`; `zeebe.gateway-url`, `zeebe.base-url` and a nested `zeebe:` block are stale spellings.
- Camunda SaaS: `.claude/docs/env-saas.md`.
- Custom properties for the REST layer (`camunda-rest.base-url`) belong to `new-api`.

## Application.java

```java
package <base-package>;

import io.camunda.client.annotation.Deployment;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
@Deployment(resources = {"classpath*:/*.bpmn", "classpath*:/*.dmn", "classpath*:/*.form"})
public class Application {

    public static void main(String[] args) {
        SpringApplication.run(Application.class, args);
    }
}
```

- Deployment happens only through `@Deployment` (or an explicit deploy); the classpath is not scanned on its own.
- One array entry per resource type, and only for types that exist in `resources/`; never join two patterns with a comma inside one string (it resolves to nothing).
- The annotation package above is for the 8.8 and later starter; for 8.6 and 8.7 confirm it with `camunda-docs`.
- The baseline has no persistence code; JPA auditing and the Boot 4 `ObjectMapper` fix are in [references/optional-config.md](references/optional-config.md), read only when the symptom or the persistence stage applies.
