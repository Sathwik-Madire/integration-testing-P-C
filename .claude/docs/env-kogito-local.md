# Kogito (Local)

The Kogito application is the runtime. Nothing else has to be installed or started.

Requirements: JDK 17+ and Maven 3.9.6+ (versions in `.claude/standards/kogito-implementation.md`). Check with `java -version` and `mvn -v`.

## Run

| Runtime | Dev run | Package and run |
|---------|---------|-----------------|
| Quarkus | `mvn clean compile quarkus:dev` (live reload, debug port 5005) | `mvn clean package`, then `java -jar target/quarkus-app/quarkus-run.jar` |
| Spring Boot | `mvn clean compile spring-boot:run` | `mvn clean package`, then `java -jar target/<artifactId>-<version>.jar` |

Tests: `mvn verify` runs every test. Example-style `*IT.java` classes run only under `verify` (failsafe); `*Test.java` classes also run under `mvn test`.

## Endpoints (app on port 8090)

| Purpose | Quarkus | Spring Boot |
|---------|---------|-------------|
| Start process | `POST /<processId>` | `POST /<processId>` |
| Get, delete instance | `GET`, `DELETE /<processId>/{id}` | same |
| Instance tasks | `GET /<processId>/{id}/tasks` | same |
| Input schema | `GET /<processId>/schema` | same |
| Health | `/q/health` | `/actuator/health` |
| OpenAPI | `/q/openapi` | `/v3/api-docs` |
| Swagger UI | `/q/swagger-ui/` | `/swagger-ui/index.html` |
| Dev UI | `/q/dev-ui/` (dev mode only) | none |
| Process management | `GET /management/processes` | `GET /management/processes/` (trailing slash required) |

Example: `curl -X POST http://localhost:8090/scripts -H 'Content-Type: application/json' -d '{"name":"john"}'` returns the instance with its final variables when the process completes without waiting.

## Persistence

In-memory by default, so instances are lost when the app stops. Restart-surviving state is opt-in (filesystem add-on; see `kogito-persistence`). Nothing external is required.

## Windows notes

- Keep project paths short. Deep example trees exceed the 260-character limit, so unpack them at a short path.
- Stop a stuck app by the process listening on its port; do not kill unrelated `java` processes.

## Editor

VS Code extension "Apache KIE Kogito Bundle" (`kie-group.vscode-extension-kogito-bundle`) edits BPMN and DMN. It is optional: skills author BPMN as raw XML.
