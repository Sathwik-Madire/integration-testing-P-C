# CPT setup for the generated app (camunda-process-test-spring)

For anything not listed here use the `camunda-process-test` skill (`references/setup.md`, `authoring.md`) or the `camunda-docs` skill. Related files: `.claude/skills/c8-worker-app/references/pom-template.xml`, `.claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py`, `.claude/standards/migration-implementation.md` section 8.

## 1. Dependencies (already in the app pom from `c8-worker-app`)

```xml
<properties><camunda.version><!-- processTestVersion of the target's row, written by generate_app.py --></camunda.version></properties>
<!-- Spring Boot parent and Java: springBoot and java of the same row -->
<dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-test</artifactId><scope>test</scope></dependency>
<dependency><groupId>io.camunda</groupId><artifactId>camunda-process-test-spring</artifactId><version>${camunda.version}</version><scope>test</scope></dependency>
```

Check: `grep -n "camunda-process-test-spring" projects/<slug>/app/pom.xml` shows `${camunda.version}`, and that property equals `processTestVersion` of the target's `migration` block in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. Remove the C7 test artifacts (`camunda-bpm-assert`, `camunda-bpm-junit5`, `camunda-bpm-spring-boot-starter-test`, `camunda-platform-scenario-runner`) once their tests are replaced. Never pin a Spring Boot version in the app: the row's `springBoot` must match the CPT artifact (`NoClassDefFoundError` at context start means a mismatched Boot version).

## 2. Test class shape (what `gen_cpt_tests.py` writes)

`projects/<slug>/app/src/test/java/<pkg>/<ProcessIdPascal>ScenarioTest.java`:

- `@SpringBootTest` + `@CamundaSpringProcessTest` on the class; `@Autowired CamundaClient client` and `CamundaProcessTestContext context`.
- `@TestDeployment(resources = {"camunda/<file>.bpmn", ...})`: classpath-relative, no `classpath:` prefix. `generate_app.py` copies `projects/<slug>/resources/*` to `app/src/main/resources/camunda/`; an app scaffolded by hand from the pom template may copy models to `bpmn/` (then use `bpmn/<file>`). Use the directory that exists: `ls projects/<slug>/app/src/main/resources`.
- Assertions: `CamundaAssert.assertThat(pi)` with `isCompleted`, `hasCompletedElements`, `hasActiveElements`, `hasVariable(name, value)`, `hasVariableNames`. Qualify AssertJ as `Assertions.assertThat` to avoid clashing with the static import.

## 3. Runtime (local Camunda 8 Run, no Docker), real workers

- Runtime is the local Camunda 8 Run cluster in remote mode. The app carries `src/test/resources/application-cpt.yaml` (template: `.claude/skills/c8-worker-app/references/application-cpt-template.yaml`) and its pom sets `spring.profiles.active=cpt` for surefire. No container is started; Docker is never checked. Preflight: `<rest-address>/v2/topology` answers; otherwise start Camunda 8 Run (skill `start`) or report `cpt: not run`.
- Time-based tests need the cluster's controlled clock (`zeebe.clock.controlled: true`). CPT deletes all data between tests: never point it at a shared cluster. Property names beyond the template: check with `camunda-docs`.
- The app's own `@JobWorker` beans are active in the CPT Spring context: generated scenario tests run the real workers, nothing is mocked. Worker output variables appear only once the worker is ported; a stub echoes only its `stubOutputs`.
- Replace one worker with a mock: `camunda.client.worker.override.<jobType>.enabled=false` in `@SpringBootTest(properties=...)` plus `context.mockJobWorker("<jobType>").thenComplete(vars)`. To keep the worker and mock its collaborator use `@MockitoBean`.
- A failing assertion waits out the assertion timeout (about 15-20 s with overhead) before failing. Never add `Thread.sleep`; the generator's `wait` step is only for real workers' asynchronous effects.
- Time: `context.increaseTime(Duration)` jumps the runtime clock (timer boundary and catch events, SLA timers). Keep such scenarios in their own `*-scenarios-cpt-only.json` fixture (step `wait-time`), because the C7 baseline runner cannot execute them.

## 4. How `gen_cpt_tests.py` derives expectations

1. Scenarios = `bindings.testScenarios[]` merged by `scenarioId` with each `--scenarios <json>` (later wins). Steps: `complete-user-task`, `claim-user-task`, `publish-message`, `wait {seconds}`, `wait-time {duration, elementId?}`.
2. Expected end events: `expectedEndEventIds`, else `baseline[scenarioId].endEvents`.
3. Expected variables: `expectedVariables` (exact), else baseline variables minus `baselineIgnore`; names in `baselineIgnoreValue` are asserted present only.
4. The baseline file comes from `python .claude/skills/c7-test-to-cpt/scripts/c7_baseline.py --project projects/<slug> [--rest <url>] [--out <file>]`, which runs the scenarios against the C7 app. Never edit an expected value to make a test pass.
5. Waivers: an end event no scenario reaches is an ERROR in `migration_check.py` (direction 9) unless `bindings.scenarioWaivers[]` has `{"elementId": "End_X", "reason": "<non-empty>"}`.
6. A process with no scenario gets a warning and a bindings open item `OI-cpt-<processId>`.

## 5. Run and record

```
python .claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py --project projects/<slug> [--scenarios tests/fixtures/<name>-scenarios.json] [--scenarios tests/fixtures/<name>-scenarios-cpt-only.json] [--baseline <baseline.json>]
python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project projects/<slug> --skip quality_gate,bpmnlint,parity,code_gate,dead_code,runtime
```

`run_checks.py` records the `cpt` check through `evidence.record` as `mvn -q test` in `projects/<slug>/app` (Maven from `ORKEST_MVN`, PATH or `.tools/maven`); never hand-write evidence. Run `mvn -q test` directly only to iterate. Expected: exit 0, one passing `@Test` per scenario.
