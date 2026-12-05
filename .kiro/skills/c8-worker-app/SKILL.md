---
name: c8-worker-app
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema, and the Java and Maven versions of the target row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json.
description: Scaffolds or converts projects/SLUG/app, the Camunda 8 Spring Boot app that deploys resources/ and hosts workers. Use when /migrate-c7-to-c8 code migration has BPMN-only input or a C7 Spring Boot app. Not for worker logic (use c7-delegate-to-worker) or BRD builds (use new-springboot-app).
argument-hint: "<slug>"
---

# Camunda 8 worker app

## When to use this skill

Use this skill in the code-migration stage of /migrate-c7-to-c8 when the C7 input had no Java project (BPMN-only), when a C7 Spring Boot app must become a C8 app, or when the app skeleton fails to build or start.

Not for the worker logic (c7-delegate-to-worker), engine API call sites (c7-api-to-camundaclient) or a BRD-built app (new-springboot-app).

Goal: a compiling Spring Boot app that deploys `resources/` at startup and registers one worker per job type. Run through `/migrate-c7-to-c8` (stage rules: `migrate-pipeline`).

Inputs: `projects/<slug>/resources/*`, bindings `jobTypeBindings[]`, optional C7 project. Output: `projects/<slug>/app/`.
Standard: `.claude/standards/migration-implementation.md` (versions, layout, `camunda.client.*` keys, `@Deployment`, tests). Versions come from the `migration` block of the bindings' `meta.target` row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; never write one by hand.

Templates, read when the step names them:
- [references/pom-template.xml](references/pom-template.xml): parent, properties and dependencies of a converted app (step 2).
- [references/application-template.yaml](references/application-template.yaml): `application.yaml` with the `camunda.client.*` keys and `server.port`.
- [references/application-cpt-template.yaml](references/application-cpt-template.yaml): copy to `src/test/resources/application-cpt.yaml`; set `spring.profiles.active=cpt` for surefire in the pom. Process tests run against the local Camunda 8 Run cluster in remote mode, never Docker.

## Steps

1. **BPMN-only input.** `python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug> [--group-id <g>] [--package <p>]`.
   - It creates `pom.xml`, `Application.java` and `application.yaml` (only when absent), copies `resources/*` to `app/src/main/resources/camunda/` and writes one worker stub per `planned` or `stub` job type.
   - Manual equivalent: build `projects/<slug>/app` from the templates (`artifactId` `<slug>-app`) with a `@SpringBootApplication` class and `@Deployment(resources = {"classpath*:/camunda/*.bpmn", "classpath*:/camunda/*.dmn", "classpath*:/camunda/*.form"})`.
2. **C7 Spring Boot app.** Copy the project into `projects/<slug>/app` (never edit `c7-source`), replace the parent and dependencies per the pom template, remove `processes.xml` and `@EnableProcessApplication`, replace `camunda.bpm.*` configuration, keep package and class names.
3. **Model copy.** After any change in the models or forms stages, run `generate_app.py` again: it refreshes `camunda/` and never overwrites existing workers.
4. **Maven.** Use `ORKEST_MVN`, `mvn` on PATH, or `.tools/maven` (as `find_mvn` in `.claude/skills/c7-delegate-to-worker/scripts/code_gate.py`). Ask the user before downloading anything.
5. **Build gate.** `<mvn> -q -DskipTests -f projects/<slug>/app/pom.xml package`. Exit 0 = built. A non-zero exit prints the compiler or resolver error: fix the pom or source with `/fix-error` and rerun; after three failed rounds, record an open item and stop.
6. **Start check** (cluster up, skill `start`). The app log shows `Started` and `Starting job worker: ... with type <t>` for every job type. Worker logic: `c7-delegate-to-worker`.

## Done when

- The step 5 build exits 0.
- `python .claude/skills/c7-delegate-to-worker/scripts/code_gate.py --project projects/<slug>` exits 0 (compile, package and static checks pass for the app skeleton).
- Every file in `projects/<slug>/resources/` exists under `app/src/main/resources/camunda/`.
