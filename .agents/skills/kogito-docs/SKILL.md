---
name: kogito-docs
license: Proprietary
description: |
  Looks up Kogito (Apache KIE) docs, examples and Maven Central artifact coordinates on kie.apache.org. Use whenever a Kogito specific (BPMN attributes, add-on names, config keys, versions) must be verified. Not for authoring BPMN (use kogito-bpmn) or Camunda 8 questions (use camunda-docs).
---

# Kogito Docs Lookup

Kogito has no search API, MCP server or `llms.txt`. Use these three sources instead. Pin the version to the one in `.claude/standards/kogito-implementation.md` (10.2.x at the time of writing) and never search `1.x` or `kiegroup` material.

| Source | Best for | How |
|---|---|---|
| **Docs page** (`kie.apache.org/docs/<version>/kogito/`) | Documented behavior, config keys, concepts | Fetch once, search the text |
| **Examples repo** (`apache/incubator-kie-kogito-examples`, branch `<major>.<minor>.x`) | Known-good BPMN, poms, tests | Read the example the person provides |
| **Maven Central** | Does an artifact or version exist? What is the latest release? | request the pom or `maven-metadata.xml` |

When a question has a code answer, prefer the example over the prose: examples are built and tested upstream.

## Docs page

Each version is one very large page (about 1.5 MB, over 12,000 lines of text). **Never read it whole into context.** Convert it to text in a temp directory outside the repo, then search it.

Fetch `https://kie.apache.org/docs/<version>/kogito/` (for example version `10.2.x`) with your web fetch tool and ask it only for the section you need, or save the HTML to a temp folder outside the repo, turn it into plain text and search that file with your file search tool (read only the matching lines).

Search flow:

1. Search for a canonical term (artifact id, property key, element name) and read only the matching section.
2. The first lines of the text are the table of contents with section numbers, so searching for `3.4` locates a chapter.
3. If nothing matches, try the product term (for example `Jobs Service`, `Data Index`, `process management add-on`) before concluding the docs do not cover it.
4. Re-fetch only when the version changes; the cache is disposable.

Other documentation trees exist under `docs/<version>/` (`drools`, `sonataflow`, `optaplanner`). SonataFlow is a separate product and out of scope for these skills.

## Examples

Do not download the examples repository. Ask the person to place the one example you need (for example `process-scripts-quarkus` of the Apache KIE `incubator-kie-kogito-examples` release 10.2.x) at a short path, because deep example paths exceed the Windows path limit, then read it from there.

Layout: `kogito-quarkus-examples/<name>` and `kogito-springboot-examples/<name>`. Matching examples exist for both runtimes, for example `process-scripts-quarkus` and `process-scripts-springboot`.

| Need | Example |
|---|---|
| Minimal process, script tasks | `process-scripts-*` |
| Java service tasks (CDI/Spring beans) | `process-service-calls-quarkus` |
| User tasks, `UserTasks` test | `process-usertasks-quarkus` |
| Custom work item handler, error handling | `process-error-handling` |
| Timers | `process-timer-quarkus`, `process-usertasks-timer-quarkus` |
| Saga, compensation | `process-saga-quarkus` |
| REST work item | `process-rest-workitem-quarkus` |
| DMN or rules from a process | `process-decisions-quarkus`, `process-business-rules-quarkus` |

**Do not copy the example poms as-is.** The branch pins `kogito.bom.version` and `version.org.kie.kogito` to `999-SNAPSHOT`, which no repository serves. Build an example unchanged with `mvn clean verify -Dkogito.bom.version=<release> -Dversion.org.kie.kogito=<release>`, or take its dependencies into a project that uses the pinned release.

## Maven Central

Request these addresses with your web fetch tool or any HTTP client you may use:

- Latest release: `https://repo1.maven.org/maven2/org/kie/kogito/kogito-bom/maven-metadata.xml`, read the `<release>` line.
- Does an artifact exist at the pinned version? Request `https://repo1.maven.org/maven2/org/kie/kie-addons-quarkus-persistence-filesystem/10.2.0/kie-addons-quarkus-persistence-filesystem-10.2.0.pom` (200 = yes).

Group ids: `org.kie.kogito` (BOMs, API), `org.kie` (add-ons, `kie-addons-<runtime>-*`), `org.jbpm` (process engine, `jbpm-with-drools-quarkus`, `jbpm-spring-boot-starter`). Replace the group with `/` separators in the URL.

## Stale material to reject

- Coordinates `org.kie.kogito:kogito-quarkus-*` and images or repos under `kiegroup`: Kogito 1.x.
- Examples branches `1.x` or `quarkus-3.2LTS`.
- Classic GWT BPMN and DMN editors, removed in 10.2.
- Infinispan persistence is deprecated; do not recommend it.
- `startProcess()` on the Drools API: use the generated process classes.
- Tutorials that drive user tasks through `WorkItem`: the 10.x user task API is `UserTasks`.

## Cross-References

- `kogito-bpmn`: author BPMN once the markup is confirmed here.
- `new-kogito-app`: scaffold a project with the verified poms.
- `.claude/standards/kogito-implementation.md`: pinned versions and coordinates.
