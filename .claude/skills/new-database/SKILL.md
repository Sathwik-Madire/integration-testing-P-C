---
name: new-database
license: Proprietary
description: "Designs and implements PostgreSQL persistence for a Camunda 8 app: tables with a process_instance_key column, Flyway migrations, JPA entities, repositories. Use when a project needs tables, migrations, entities or repositories. Not for REST endpoints (use new-api)."
argument-hint: "[persistence requirements or schema name]"
---

# Database Design and Implementation

$ARGUMENTS

Camunda keeps its own process data; this skill covers the application's own tables. When `has.persistence=false`, both database stages are skipped with reason `no-persistence`. Read `.claude/standards/camunda-implementation.md` ("Flyway", "JPA") for naming and rules and `camunda-artifacts.md` for class and package locations; this file does not repeat them.

## Stage 5: design

1. Tables in `database/schema/V*.sql` (the person's own) are fixed: never redesign them. Map business entities and requirement steps (`graph_query.py ... steps`) to tables, columns and keys.
2. Every row that belongs to a business process stores the process instance key as an indexed column. The engine returns keys as strings, so keep it a string column:
   ```sql
   -- shape only
   CREATE TABLE <entity> (id UUID PRIMARY KEY, process_instance_key VARCHAR(32) NOT NULL, status VARCHAR(32) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
   CREATE INDEX idx_<entity>_process_instance_key ON <entity> (process_instance_key);
   ```
3. Write the design to `projects/<project-slug>/docs/<slug>-db-design-v1.md` (tables, keys, indexes, which worker or endpoint reads and writes each), register it with `engine.js` as `db-design`, and wait for approval.

## Stage 6: implement

0. Never copy `database/schema/V*.sql`: the pom maps it into `db/migration`. Build entities from it; new tables continue at the next version.
1. Flyway: add the Flyway dependencies the project's Spring Boot version needs, set the properties of the standards section "Flyway" in `application.yaml`, and put migrations in `projects/<project-slug>/backend/src/main/resources/db/migration/` as `V<n>__<description>.sql`. A migration that has been applied is never edited: add a new version.
2. Entities in `models/`, repositories in `repositories/`, as the JPA standards section says. The datasource URL and credentials come from environment-backed properties, never from literals in committed files.
3. Only job workers touch the database; the BPMN model never does. A worker wraps its writes in one transaction and is idempotent, because a job can be retried (key the write on `process_instance_key` plus the business key, or upsert).
4. Validate and repeat:
   - Run the repository and migration tests (`spring-boot-testing`: Testcontainers PostgreSQL, no H2): `mvn -q test` in the backend applies every migration to an empty database.
   - Fix a failure in a new migration or the entity mapping, then rerun until green.
5. Complete Stage 6 through `engine.js` only after the migrations apply cleanly and the tests pass.
