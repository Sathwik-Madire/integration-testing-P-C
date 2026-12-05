# OpenRewrite recipes (optional first pass)

Official recipes: `camunda/camunda-7-to-8-migration-tooling`, folder `code-conversion/recipes`. The README says they are WIP and "work out of the box only in simple scenarios". Use them as a deterministic first diff, never as proof the migration is complete; compile success does not confirm behaviour.

## When they help or hurt (from the recipes README)
| Effect | Where |
|---|---|
| Helps | repeated, supported, mostly syntactic changes; a deterministic first diff |
| Can hurt | semantic or mixed delegate/client code; generated scaffolding, TODOs and names need cleanup |
| Neutral | business behaviour, eventual consistency, transaction boundaries, validation |

Ask in `c7-intake` (code approach). Default is AI-first with the patterns of this skill; choose recipes only for large, regular codebases.

## Recipe names (verified in `META-INF/rewrite/*.yml`, 2026-11-10)
`io.camunda.migration.code.recipes.` + `AllClientRecipes` (engine API call sites), `AllDelegateRecipes` (JavaDelegates), `AllExternalWorkerRecipes` (external task workers), `MigrateApplicationPropertiesRecipe` (`camunda.bpm.*` to `camunda.client.*`), `ValidateCamundaClientConfigurationRecipe`. Each family also has `...PrepareRecipes`, `...MigrateRecipes`, `...CleanupRecipes` stages. Dependency recipes live under `sharedRecipes`.

## Prerequisites (official docs, `migration-tooling/code-conversion`, 8.10 source, read 2026-11-10)
- A Maven-based Java project under version control (Gradle is supported through OpenRewrite's own documentation; the docs give no Gradle snippet). Work on a COPY: `projects/<slug>/app/`, never `c7-source/`.
- The recipes artifact `io.camunda:camunda-7-to-8-code-conversion-recipes` "requires access to the Camunda Enterprise Maven repository" (docs). Without that access use the AI-first path of this skill. A release jar also exists on GitHub (`fetch_converter.py --component recipes --confirm-download`); how to put it on the plugin classpath is not documented: UNVERIFIED.
- Java: the docs state no limit. The recipes module itself is built with a JDK 21 to 25 (its enforcer rule), so use a JDK in that range for the OpenRewrite phase. Check with `java -version`; never install Java for the user.

## Procedure (the documented one)
1. Ask the user before running (the plugin edits files). Add this plugin to the copy's `pom.xml`; the plugin and recipes versions come from the official docs page for the project's target (the recipes version is the `diagramConverter` release of the target's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`); include only the recipe families the project needs:
```xml
<plugin>
  <groupId>org.openrewrite.maven</groupId>
  <artifactId>rewrite-maven-plugin</artifactId>
  <version><!-- rewrite plugin version from the docs page --></version>
  <configuration>
    <activeRecipes>
      <recipe>io.camunda.migration.code.recipes.AllClientRecipes</recipe>          <!-- code that calls the Camunda API -->
      <recipe>io.camunda.migration.code.recipes.AllDelegateRecipes</recipe>        <!-- Java delegates and execution listeners -->
      <recipe>io.camunda.migration.code.recipes.AllExternalWorkerRecipes</recipe>  <!-- external task workers -->
    </activeRecipes>
    <skipMavenParsing>false</skipMavenParsing>
  </configuration>
  <dependencies>
    <dependency>
      <groupId>io.camunda</groupId>
      <artifactId>camunda-7-to-8-code-conversion-recipes</artifactId>
      <version><!-- recipes version --></version>
    </dependency>
  </dependencies>
</plugin>
```
2. Run `mvn rewrite:run` in the copy. (There is no documented `-Drewrite.recipeArtifactCoordinates` form: do not invent one.)
3. Review the diff class by class against the source: job type, inputs, outputs, exception behaviour; run the transaction and idempotency check of this skill on each delegate. The docs say the recipes do not migrate test harnesses, test deployments or timers in tests.
4. Anything the recipes left (TODO comments, `org.camunda.bpm` imports) goes through the normal steps of this skill; record `recipe-assisted` and the recipe names in `MIGRATION_REPORT.md`.
5. Run `code_gate.py` and `dead_code.py` as usual: recipe output has no special standing.
