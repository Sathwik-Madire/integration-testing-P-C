---
name: new-kogito-app
license: Proprietary
compatibility: Requires Java 17+ and Maven.
description: |
  Scaffolds a Kogito (Apache KIE) BPMN application on Quarkus or Spring Boot: pom, runtime config, package layout. Use when starting a Kogito project, choosing a runtime or fixing a build or startup failure. Not for the process (use kogito-bpmn) or Camunda 8 projects (use new-springboot-app).
argument-hint: "[application name, base package, and runtime (quarkus|spring-boot) if known]"
---

# New Kogito App

Generate the project foundation only. The application runs on its own with `mvn`; no Docker, database or broker is needed. Do not generate real processes, beans or UI here: `kogito-bpmn`, `kogito-service-tasks` and `new-react-app` own those.

$ARGUMENTS

## Prerequisites

- JDK 17+ and Maven 3.9.6+: confirm with `java -version` and `mvn -v`.
- Read `.claude/standards/kogito-implementation.md` (pinned versions, coordinates, conventions) and `.claude/docs/env-kogito-local.md`.

## Cross-References

- `kogito-docs`: verify any attribute, artifact or property before using it.
- `kogito-bpmn`: author the first process, which Spring Boot needs before it can start.
- `kogito-testing`: process tests, when the project asks for them.
- `kogito-persistence`: restart-surviving state.

## Instructions

### 1. Choose the runtime

Follow "Runtime selection" in the standard: detect from an existing `pom.xml`, otherwise take it from the user's requirement, otherwise ask one question. Never assume a default. Then load only the matching reference:

- Quarkus: [references/quarkus.md](references/quarkus.md)
- Spring Boot: [references/spring-boot.md](references/spring-boot.md)

### 2. Collect inputs

The reference templates contain `{{tokens}}` and no project-specific literal. Fill every token before writing a file, and refuse to guess a value that has no source:

| Token | Source |
|---|---|
| `{{artifactId}}` | The project slug, lowercase kebab-case (from the BRD title or the existing project, never a sample name) |
| `{{groupId}}` | The user's or organization's group id. Ask if the project does not already have one. |
| `{{basePackage}}` | Default derived from the slug, never typed: the slug lowercased with hyphens removed, directly under `src/main/java` (slug `billing-service` gives `billingservice`). Never `com` or an organization segment. |
| `{{basePackagePath}}` | `{{basePackage}}` with dots replaced by `/` |
| `{{applicationClass}}` | PascalCase of the slug plus `Application` (Spring Boot only). Never plain `Application`. |
| `{{port}}` | The application port in `.claude/standards/kogito-implementation.md`, unless the user names another |
| `{{kogitoVersion}}`, `{{quarkusVersion}}`, `{{springBootVersion}}`, `{{javaRelease}}` | The version table in `.claude/standards/kogito-implementation.md` (Kogito, Quarkus, Spring Boot, and the JDK row's `maven.compiler.release`) |

After filling, search the generated files for `{{`: any hit is an unfilled token.

### 3. Generate

Create the layout below and fill each file from the chosen reference. Do not add a process, test or bean here: the first process comes from `kogito-bpmn`.

```
pom.xml
src/main/java/{{basePackagePath}}/{{applicationClass}}.java   (Spring Boot only)
src/main/resources/application.properties
src/main/resources/                                   (BPMN, DMN and DRL files go here later)
```

Every process added later must set `drools:packageName` to a package that component scanning covers (the Spring Boot application class scans `{{basePackage}}`).

### 4. Verify

1. `mvn -B clean package` ends in `BUILD SUCCESS`.
2. Quarkus: run `mvn clean compile quarkus:dev` and wait until a request to `http://localhost:<port>/q/health` answers `"status":"UP"`.
   Spring Boot: stop here. The app cannot start until the first BPMN exists (no `Processes` bean is generated otherwise), so run it after `kogito-bpmn` adds a process.
3. Stop the app by the process listening on its port. Report any step that failed with its output; do not claim success from the build alone.

### Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `ConflictingBeanDefinitionException ... 'application'` (Spring Boot) | Main class is named `Application`; Kogito generates `org.kie.kogito.app.Application` | Rename the main class (for example `OrdersApplication`) |
| `No qualifying bean of type 'org.kie.kogito.process.Processes'` (Spring Boot) | No BPMN in `src/main/resources`, so nothing was generated | Add the first process with `kogito-bpmn` |
| `NoSuchBeanDefinitionException` for a `Process` bean (Spring Boot) | Scan packages miss `org.kie.kogito.**` or the BPMN `drools:packageName` | Fix `scanBasePackages` |
| Dependency `...:999-SNAPSHOT` not found | Poms copied from the upstream examples repository | Use the pinned release versions from the standard |
| No `POST /<processId>` endpoint | BPMN not under `src/main/resources`, `isExecutable` missing, or generation did not run | Check the file location and run `mvn -B clean package -DskipTests` (generation runs in `package`, not `compile`) |

## Security note

The generated app has no login, by owner decision (2026-10-23): it is a developer-only local baseline. The process-management add-on (`/management/processes`) can abort or modify instances without authentication; this is accepted on the condition that the app runs on localhost only and is never exposed beyond the developer's machine.

## References

- [references/quarkus.md](references/quarkus.md): pom, properties and run commands for Quarkus.
- [references/spring-boot.md](references/spring-boot.md): pom, application class, properties and run commands for Spring Boot.
