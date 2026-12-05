# CPT setup

Prerequisites and one-time test-harness scaffold for `camunda-process-test-spring`.

## Contents

- Prerequisites
- No Docker: run against local C8 Run
- Readiness preflight (first run)
- CPT dependency
- Scaffold layout
- Node.js project layout
- Filename hygiene

## Prerequisites

- A JDK. The official CPT getting-started pages for 8.9 and 8.10 require Java 17 or later for the Spring Boot starter (the Java client alone: 8 or later); the supported-environments page for 8.10 lists the Spring Boot starter as OpenJDK 17+ and the connector runtime as a narrower range. Build with the `java` field of the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; when it is null, keep the JDK the project's `pom.xml` already targets. Confirm any other value on the docs for the project's version, never from memory.
- Maven
- Docker runtime (required for the managed runtime, which runs Zeebe in a Testcontainers container), or the local Camunda 8 Run cluster (next section)

See **camunda-development** for installing these locally.

> Testcontainers pulls the matching Camunda image automatically on first run (~500MB). On 8.10 that image is `camunda/camunda`; `camunda/zeebe` was removed. Do not pre-pull a `latest` tag — it may not match the CPT version on the classpath.

## No Docker: run against local C8 Run

The default (managed) runtime needs Docker. When the project already uses the local Camunda 8 Run cluster, point CPT at it instead; no container is started. Put the settings in a test profile (`src/test/resources/application-cpt.yaml`, activated with `@ActiveProfiles("cpt")`), not in a test `application.yaml`, which would replace the application's own file. Check the property names against the docs of the CPT version on the classpath. Take the REST and gRPC addresses from `.claude/docs/env-c8run.md`, and the monitoring and connectors addresses from the "API endpoints" that `c8run` prints on start (they depend on the installed version). Read them into the placeholders below:

```yaml
camunda:
  process-test:
    runtime-mode: remote
    remote:
      client:
        rest-address: ${CAMUNDA_REST_ADDRESS:<REST address>}
        grpc-address: ${CAMUNDA_GRPC_ADDRESS:<gRPC address>}
      camunda-monitoring-api-address: ${CAMUNDA_MONITORING_ADDRESS:<monitoring address>}
      connectors-rest-api-address: ${CAMUNDA_CONNECTORS_ADDRESS:<connectors address>}
```

Confirm the cluster answers first: `c8ctl get topology` answers (or `<REST address>/v2/topology` returns `200`) (monitoring: `<monitoring address>/actuator/health`). Tests then run against that shared cluster, so every test starts its own instance and asserts on that instance only.

- **Deploying**: on 8.8 the test class deploys the approved resources itself before each test (`client.newDeployResourceCommand().addResourceFromClasspath(...)`; identical resources do not create a new version); `@TestDeployment` exists from 8.9. The resources must be on the test classpath (the project's `pom.xml` maps `../resources/*.bpmn` and `*.dmn` into it).
- **Spring context**: `@SpringBootTest(classes = Application.class, webEnvironment = NONE)` plus `@CamundaSpringProcessTest` starts the real workers against the cluster. Mock the ports behind them with `@MockBean` (Spring Boot 3) or `@MockitoBean` (Boot 4).
- **Connectors**: a connector runtime attached to the cluster takes the connector jobs the test wants to mock. Stop it for the run and restart it afterwards (see `brd-driven-tests.md`).
- **Coverage**: the report lands in `target/coverage-report/` as in the managed runtime.

## Readiness preflight (first run)

Run this quick check before scaffolding:

```bash
# Java runtime
java -version

# Maven (prefer wrapper when present)
./mvnw -version 2>/dev/null || mvn -version

# Docker runtime
docker info --format '{{.ServerVersion}}'
```

If Docker is not running, start your runtime (Docker Desktop, OrbStack, or Rancher Desktop) and re-run `docker info --format '{{.ServerVersion}}'`.

If Java or Maven resolves in an interactive shell but fails in non-interactive runs, check tool-manager shims (`asdf`/`mise`) and set the project toolchain explicitly (for example via `.tool-versions`) before running CPT.

## CPT dependency

Required entry in the project (or test harness) `pom.xml`:

```xml
<properties>
  <java.version>21</java.version>
  <camunda.version><!-- the project's Camunda version, the same property as the starter --></camunda.version>
</properties>

<dependencies>
  <dependency>
    <groupId>io.camunda</groupId>
    <artifactId>camunda-process-test-spring</artifactId>
    <version>${camunda.version}</version>
    <scope>test</scope>
  </dependency>
  <dependency>
    <groupId>org.junit.jupiter</groupId>
    <artifactId>junit-jupiter</artifactId>
    <scope>test</scope>
  </dependency>
</dependencies>
```

The version is the project's Camunda version from `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`, never written from memory. The instruction-based `.test.json` format (`CREATE_PROCESS_INSTANCE`, `COMPLETE_JOB`, ...) requires 8.9; on 8.8 write Java tests (`test-context.md`). On an 8.10 cluster use CPT 8.10.x: it provides the 8.10 JSON schema (`CONDITIONAL_BEHAVIOR`, judge and similarity assertions) and is needed for processes that use 8.10-only BPMN features (job priority, `cancel`/`beforeAll` listeners, `camunda.secrets.*`). Keep 8.9.x on an 8.9 cluster. Do not add `excludedGroups` or a surefire profile that skips the process tests.

### CPT artifact by Spring Boot line (8.10)

| Project's Spring Boot | CPT artifact | Starter it pairs with |
|---|---|---|
| 4.1.x (CPT 8.10 default) | `camunda-process-test-spring` | `camunda-spring-boot-starter` 8.10.x |
| 3.5.x | `camunda-process-test-spring-boot-3` | `camunda-spring-boot-3-starter` 8.10.x |
| No Spring | `camunda-process-test-java` | `camunda-client-java` 8.10.x |

Zeebe Process Test (`zeebe-process-test-*`) is removed in 8.10; migrate any remaining ZPT tests to CPT.

**Existing project stack.** The application's stack comes from the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. A separate CPT test harness module may use the table above. Do not move an existing application's Spring Boot version just to adopt CPT 8.10; that is a stack change that needs approval.

### Spring Boot 4.x pin (CPT 8.9.x / 8.10.x)

CPT 8.9.x ships against Spring Boot 4.0.x, and CPT 8.10.x against Spring Boot 4.1.x. If the project already imports `spring-boot-dependencies` (e.g. via a parent BOM), pin the Spring Boot version of the CPT line explicitly or omit the BOM:

```xml
<properties>
  <spring-boot.version><Spring Boot patch of the CPT line></spring-boot.version>
</properties>
```

The mismatch surfaces as `NoClassDefFoundError` on `AdditionalPathsMapper` or `HealthEndpointConfiguration` when the Spring `ApplicationContext` starts — it looks like a code problem but is purely a dependency-resolution issue. CPT 8.8.x ran against Spring Boot 3.x; do not carry a 3.x pin forward when upgrading.

## Scaffold layout

```
src/
  main/resources/
    processes/                        # BPMN, DMN, .form lives here
  test/
    java/io/camunda/tests/
      ProcessTest.java                # JUnit runner
      TestApplication.java            # @SpringBootApplication for tests
    resources/
      scenarios/
        <processId>.test.json         # one file per process
```

### `ProcessTest.java`

```java
package io.camunda.tests;

import io.camunda.process.test.api.CamundaSpringProcessTest;
import io.camunda.process.test.api.TestDeployment;
import io.camunda.process.test.api.testCases.TestCase;
import io.camunda.process.test.api.testCases.TestCaseRunner;
import io.camunda.process.test.api.testCases.TestCaseSource;
import org.junit.jupiter.params.ParameterizedTest;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest
@CamundaSpringProcessTest
@TestDeployment(resources = {
    "processes/expense-approval.bpmn",
    "processes/approval-routing.dmn",
    "processes/manager-review.form"
})
public class ProcessTest {

    @Autowired
    private TestCaseRunner testCaseRunner;

    @ParameterizedTest(name = "{0}")
    @TestCaseSource(directory = "/scenarios")
    void shouldPass(final TestCase testCase, final String fileName) {
        testCaseRunner.run(testCase);
    }
}
```

Notes:

- `@TestDeployment` paths are **classpath-relative**. Do **not** prefix with `classpath:` — CPT adds it internally; the prefix causes `FileNotFoundException`.
- Every BPMN, DMN, and form file referenced by the process under test must be listed. A missing `.form` produces a `FORM_NOT_FOUND` incident at runtime.
- `@TestCaseSource(directory = "/scenarios")` is classpath-relative — leading slash, regardless of the Java package.

### `TestApplication.java`

```java
package io.camunda.tests;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TestApplication {
    public static void main(String[] args) {
        SpringApplication.run(TestApplication.class, args);
    }
}
```

Required so `@SpringBootTest` has an application context to load.

## Node.js project layout

If the project root has `package.json` but no `pom.xml`, scaffold a sibling `test/` directory holding its own `pom.xml`. The test harness reads BPMN / DMN / form files from the parent project via a `<testResource>` mapping:

```xml
<testResources>
  <testResource>
    <directory>src/test/resources</directory>
    <excludes><exclude>scenarios/**</exclude></excludes>
  </testResource>
  <testResource>
    <directory>../resources</directory>
    <targetPath>processes</targetPath>
    <includes>
      <include>**/*.bpmn</include>
      <include>**/*.dmn</include>
      <include>**/*.form</include>
    </includes>
  </testResource>
</testResources>
```

Confirm the scaffold by running `mvn test-compile` from `test/`.

## Filename hygiene

Spaces in BPMN filenames work in Java strings and `<include>` tags but break shell scripts and glob patterns. Rename spaces to hyphens before adding to `@TestDeployment`.
