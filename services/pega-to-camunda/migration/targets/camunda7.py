"""The Camunda 7.24 target: a Spring Boot application with an embedded engine, the processes, forms and decisions, delegate stubs and a
test that runs every case to its end on an in-memory database."""

from __future__ import annotations

from pathlib import Path

from ..case_model import comment_safe
from ..conditions import to_juel
from .bpmn import (Dialect, Element, Graph, Names, case_process, engine_test_plan, file_stem, flow_process, job_types,
                   prepare_dmn, readme_findings, sla_job_type, sla_marks, stub_comment, to_xml, with_current_operator, write_connectors,
                   write_records, xml_element)
from .common import form_js, java_name, java_string, write, write_json

CAMUNDA = "http://camunda.org/schema/1.0/bpmn"
CAMUNDA_VERSION = "7.24.0"
SPRING_BOOT_VERSION = "3.5.5"  # the version Camunda 7.24.0 is built and tested with
HISTORY_TIME_TO_LIVE = 180


def _camunda(tag: str, attributes: dict | None = None, children: list | None = None):
    return xml_element(CAMUNDA, tag, attributes, children)


def _a(name: str) -> str:
    return f"{{{CAMUNDA}}}{name}"


def _literal(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return "'" + str(value).replace("\\", "\\\\").replace("'", "\\'") + "'"


def _read(variable: str) -> str:
    return f"execution.getVariable({_literal(variable)})"


def _value(value: tuple) -> str:
    """The JUEL of an assignment value."""
    kind = value[0]
    if kind == "literal":
        return _literal(value[1])
    if kind == "var":
        return _read(value[1])
    if kind == "previous":
        return f"empty {_read('previousStage')} ? {_read('nextStage')} : {_read('previousStage')}"
    if kind == "any":
        return " || ".join(f"{_read(v)} == true" for v in value[1])
    if kind == "pick":
        out = _read(value[2])
        for flag, variable in reversed(value[1]):
            out = f"({_read(flag)} == true ? {_read(variable)} : {out})"
        return out
    raise ValueError(f"unknown value {value!r}")


def _static_or_literal(text: str) -> str:
    """A fixed assignee or group; written as an expression only when the text would otherwise be read as one."""
    return f"${{{_literal(text)}}}" if "${" in text or "#{" in text else text


class Camunda7(Dialect):
    prefix = "camunda"
    namespace = CAMUNDA
    platform = "Camunda Platform"
    platform_version = CAMUNDA_VERSION
    process_attributes = {_a("historyTimeToLive"): str(HISTORY_TIME_TO_LIVE)}

    def __init__(self, delegates: dict[str, str], case_beans: dict[str, str], sla_job: str):
        self.delegates, self.case_beans, self.sla_job = delegates, case_beans, sla_job

    def condition(self, tree: list) -> str:
        return to_juel(tree)

    def initialise(self, graph: Graph, start: Element, case: dict) -> Element:
        start.attrs[_a("initiator")] = "caseCreator"
        start.extensions.append(_camunda("executionListener", {"event": "start",
                                                               "delegateExpression": f"${{{self.case_beans[case['process_id']]}}}"}))
        return start

    def assign(self, graph: Graph, hint: str, name: str, assignments: list) -> Element:
        element = graph.add("task", hint, name)
        element.extensions = [_camunda("executionListener", {
            "event": "start", "expression": f"${{execution.setVariable({_literal(variable)}, {_value(value)})}}"})
            for variable, value in assignments]
        return element

    def user_task(self, graph: Graph, node: dict, operator: str | None) -> Element:
        element = graph.add("userTask", node["id"], node["name"])
        element.attrs = {_a("formRef"): node["form"], _a("formRefBinding"): "latest"}
        assignment = node["assignment"]
        kind, value = assignment["type"], assignment.get("value")
        if kind == "work_queue" and value:
            element.attrs[_a("candidateGroups")] = _static_or_literal(str(value))
        elif kind == "user" and value:
            element.attrs[_a("assignee")] = _static_or_literal(str(value))
        elif kind in ("case_creator", "current_user", "property"):
            variable = str(value) if kind == "property" and value else "caseCreator"
            assignee = f"empty {_read(variable)} ? null : {_read(variable)}"
            if kind == "current_user":
                assignee = f"not empty {_read(operator)} ? {_read(operator)} : ({assignee})"
            element.attrs[_a("assignee")] = f"${{{assignee}}}"
        if operator:  # who completes it: the authenticated user, without authentication the task's assignee
            completer = (f"not empty authenticatedUserId ? authenticatedUserId : "
                         f"(not empty task.assignee ? task.assignee : {_read(operator)})")
            element.extensions = [_camunda("taskListener", {
                "event": "complete", "expression": f"${{execution.setVariable({_literal(operator)}, {completer})}}"})]
        notes = [f"Actions: {', '.join(a['label'] for a in node.get('actions') or [])}."]
        if kind == "current_user":
            notes.append("Current operator: whoever completed the previous user task of the case, else the case creator.")
        if kind == "custom_router":
            notes.append(f"Pega custom router {value!r}: assign this task.")
        element.documentation = " ".join(notes)
        return element

    def service_task(self, graph: Graph, hint: str, name: str, job_type: str) -> Element:
        element = graph.add("serviceTask", hint, name)
        element.attrs = {_a("delegateExpression"): f"${{{self.delegates[job_type]}}}"}
        return element

    def sla_task(self, graph: Graph, hint: str, sla: dict, event: str) -> Element:
        element = graph.add("serviceTask", hint, f"Notify: {sla['name']} {event.replace('_', ' ')}")
        element.attrs = {_a("delegateExpression"): f"${{{self.delegates[self.sla_job]}}}"}
        parameters = [_camunda("inputParameter", {"name": name}) for name in ("slaName", "slaScope", "slaEvent")]
        for parameter, text in zip(parameters, (sla["name"], sla["scope"], event)):
            parameter.text = _static_or_literal(str(text))
        element.extensions = [_camunda("inputOutput", children=parameters)]
        return element

    def call(self, graph: Graph, hint: str, name: str, flow_id: str, outputs: list | None) -> Element:
        element = graph.add("callActivity", hint, name, attrs={"calledElement": flow_id})
        element.extensions = [_camunda("in", {"businessKey": "#{execution.processBusinessKey}"}), _camunda("in", {"variables": "all"})]
        if outputs is None:
            element.extensions.append(_camunda("out", {"variables": "all"}))
        else:
            element.extensions += [_camunda("out", {"source": source, "target": target}) for source, target in outputs]
        return element


# --------------------------------------------------------------------------- Java

_DEFAULTS = {"string": '""', "number": "0", "boolean": "false", "list": 'Spin.JSON("[]")'}


def _case_start_base(package: str) -> str:
    return f"""package {package}.cases;

import java.util.LinkedHashMap;
import java.util.Map;
import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.ExecutionListener;

/** Gives every case variable a value when a case starts, so that no condition reads a missing variable. */
public abstract class CaseStartListener implements ExecutionListener {{

    protected abstract String initialStage();

    protected abstract void defaults(Map<String, Object> values);

    @Override
    public void notify(DelegateExecution execution) {{
        Map<String, Object> values = new LinkedHashMap<>();
        defaults(values);
        values.forEach((name, value) -> {{
            if (execution.getVariable(name) == null) {{
                execution.setVariable(name, value);
            }}
        }});
        execution.setVariable("currentStage", "");
        execution.setVariable("previousStage", "");
        execution.setVariable("nextStage", initialStage());
        execution.setVariable("stageJump", false);
    }}
}}
"""


def _case_start(package: str, class_name: str, bean: str, case: dict) -> str:
    lines = "\n".join(f"        values.put({java_string(v['name'])}, {_DEFAULTS.get(v['type'], _DEFAULTS['string'])});"
                      for v in case["variables"])
    spin = "\nimport org.camunda.spin.Spin;" if any(v["type"] == "list" for v in case["variables"]) else ""
    return f"""package {package}.cases;

import java.util.Map;{spin}
import org.springframework.stereotype.Component;

/** Start of the case "{comment_safe(case['name'])}". A value the starter passes is kept; the stage variables are always reset. */
@Component("{bean}")
public class {class_name} extends CaseStartListener {{

    @Override
    protected String initialStage() {{
        return {java_string(case['initial_stage'])};
    }}

    @Override
    protected void defaults(Map<String, Object> values) {{
{lines}
    }}
}}
"""


def _delegate(package: str, class_name: str, bean: str, service: dict) -> str:
    comment = "\n".join("        " + line for line in stub_comment(service).splitlines())
    return f"""package {package}.delegate;

import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component("{bean}")
public class {class_name} implements JavaDelegate {{

    private static final Logger LOG = LoggerFactory.getLogger({class_name}.class);

    @Override
    public void execute(DelegateExecution execution) {{
{comment}
        LOG.info("Stub for Pega step {{}} in {{}}: nothing was done", {java_string(service['pega_name'])},
                execution.getCurrentActivityId());
    }}
}}
"""


def _sla_delegate(package: str, class_name: str, bean: str) -> str:
    return f"""package {package}.delegate;

import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/** Runs when a service level timer fires. TODO send the notification and run the Pega escalation actions. */
@Component("{bean}")
public class {class_name} implements JavaDelegate {{

    private static final Logger LOG = LoggerFactory.getLogger({class_name}.class);

    @Override
    public void execute(DelegateExecution execution) {{
        LOG.warn("Service level {{}} ({{}}) reached its {{}} for case {{}}", execution.getVariable("slaName"),
                execution.getVariable("slaScope"), execution.getVariable("slaEvent"), execution.getProcessBusinessKey());
    }}
}}
"""


def _test(package: str) -> str:
    return r"""package PACKAGE;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.DynamicTest.dynamicTest;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Stream;
import org.camunda.bpm.engine.FormService;
import org.camunda.bpm.engine.HistoryService;
import org.camunda.bpm.engine.IdentityService;
import org.camunda.bpm.engine.ManagementService;
import org.camunda.bpm.engine.RepositoryService;
import org.camunda.bpm.engine.RuntimeService;
import org.camunda.bpm.engine.TaskService;
import org.camunda.bpm.engine.runtime.Job;
import org.camunda.bpm.engine.runtime.ProcessInstance;
import org.camunda.bpm.engine.task.Task;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

/**
 * Boots the application on an in-memory H2 database, so everything under src/main/resources is deployed, then runs the cases: every
 * user task is completed (choices come from case-test-plan.json) until the case ends. Timers only fire when a test fires them.
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:case-test;DB_CLOSE_DELAY=-1",
        "camunda.bpm.job-execution.enabled=false"})
class CaseLifecycleTest {

    private static final int MAX_STEPS = 200;
    private static final JsonNode PLAN = readPlan();

    @Autowired RepositoryService repository;
    @Autowired RuntimeService runtime;
    @Autowired TaskService tasks;
    @Autowired HistoryService history;
    @Autowired ManagementService management;
    @Autowired FormService forms;
    @Autowired IdentityService identity;

    private record Run(String id, Set<String> visited) {
    }

    @Test
    void everyProcessDecisionAndFormIsDeployed() {
        for (JsonNode process : PLAN.get("processes")) {
            assertEquals(1, repository.createProcessDefinitionQuery().processDefinitionKey(process.asText()).latestVersion().count(),
                    "process " + process.asText());
        }
        for (JsonNode decision : PLAN.get("decisions")) {
            assertEquals(1, repository.createDecisionDefinitionQuery().decisionDefinitionKey(decision.asText()).latestVersion().count(),
                    "decision " + decision.asText());
        }
        Set<String> resources = new HashSet<>();
        repository.createDeploymentQuery().list()
                .forEach(deployment -> resources.addAll(repository.getDeploymentResourceNames(deployment.getId())));
        for (JsonNode form : PLAN.get("forms")) {
            assertTrue(resources.stream().anyMatch(name -> name.endsWith(form.asText())), "form file " + form.asText());
        }
    }

    @Test
    void workQueuesAndOperatorsCanBeCreated() {
        for (JsonNode group : PLAN.get("groups")) {
            identity.saveGroup(identity.newGroup(group.asText()));
            identity.deleteGroup(group.asText());
        }
        for (JsonNode user : PLAN.get("users")) {
            identity.saveUser(identity.newUser(user.asText()));
            identity.deleteUser(user.asText());
        }
    }

    @TestFactory
    Stream<DynamicTest> everyCaseRunsToItsEnd() {
        return stream(PLAN.get("cases")).map(item -> {
            String caseId = item.get("processId").asText();
            return dynamicTest(caseId, () -> run(caseId, Map.of(), false));
        });
    }

    /** Tries every choice of every task a case reaches, building on the choices that led there. */
    @Test
    void everyChoiceStillLetsTheCaseEnd() {
        for (JsonNode item : PLAN.get("cases")) {
            String caseId = item.get("processId").asText();
            Deque<Map<String, Integer>> todo = new ArrayDeque<>(List.of(Map.of()));
            Set<String> queued = new HashSet<>();
            while (!todo.isEmpty()) {
                Map<String, Integer> choices = todo.poll();
                Run result = assertDoesNotThrow(() -> run(caseId, choices, false), caseId + " with choices " + choices);
                for (String task : result.visited()) {
                    JsonNode plan = PLAN.get("choices").get(task);
                    if (plan == null) {
                        continue;
                    }
                    plan.get("variables").fields().forEachRemaining(variable -> {
                        String pick = task + "#" + variable.getKey();
                        for (int index = 1; index < variable.getValue().size(); index++) {
                            if (queued.add(pick + "=" + index)) {
                                Map<String, Integer> next = new HashMap<>(choices);
                                next.put(pick, index);
                                todo.add(next);
                            }
                        }
                    });
                }
            }
        }
    }

    @TestFactory
    Stream<DynamicTest> serviceLevelTimersFireWithoutBlockingTheCase() {
        return stream(PLAN.get("cases")).filter(item -> item.get("hasServiceLevel").asBoolean()).map(item -> {
            String caseId = item.get("processId").asText();
            return dynamicTest(caseId, () -> {
                Run result = run(caseId, Map.of(), true);
                for (JsonNode notification : item.get("caseNotifications")) {
                    long fired = history.createHistoricActivityInstanceQuery().processInstanceId(result.id())
                            .activityId(notification.asText()).finished().count();
                    // a case with no user task ends before any timer can fire
                    assertEquals(result.visited().isEmpty() ? 0 : 1, fired, notification.asText());
                }
            });
        });
    }

    private Run run(String caseId, Map<String, Integer> firstChoice, boolean fireTimers) {
        String businessKey = caseId + "-" + UUID.randomUUID();
        ProcessInstance instance = runtime.startProcessInstanceByKey(caseId, businessKey, Map.of("caseCreator", "tester"));
        Map<String, Integer> visits = new HashMap<>();
        for (int step = 0; ; step++) {
            assertTrue(step < MAX_STEPS, caseId + " did not end after " + MAX_STEPS + " tasks: " + visits);
            if (fireTimers) {
                fireTimers();
            }
            List<Task> open = tasks.createTaskQuery().processInstanceBusinessKey(businessKey).list();
            if (open.isEmpty()) {
                break;
            }
            Task task = open.get(0);
            String definition = repository.getProcessDefinition(task.getProcessDefinitionId()).getKey() + "/"
                    + task.getTaskDefinitionKey();
            assertNotNull(forms.getDeployedTaskForm(task.getId()), "form of " + definition);
            int visit = visits.merge(definition, 1, Integer::sum) - 1;
            Map<String, Object> values = new HashMap<>();
            JsonNode plan = PLAN.get("choices").get(definition);
            if (plan != null) {
                plan.get("variables").fields().forEachRemaining(variable -> {
                    int first = firstChoice.getOrDefault(definition + "#" + variable.getKey(), 0);
                    JsonNode options = variable.getValue();
                    values.put(variable.getKey(), value(options.get((first + visit) % options.size())));
                });
            }
            tasks.complete(task.getId(), values);
        }
        assertNotNull(history.createHistoricProcessInstanceQuery().processInstanceId(instance.getId()).singleResult().getEndTime(),
                caseId + " is still running without an open task");
        assertEquals(0, runtime.createProcessInstanceQuery().processInstanceBusinessKey(businessKey).count(), "processes left running");
        assertEquals(0, runtime.createIncidentQuery().count(), "incidents");
        assertEquals(0, management.createJobQuery().count(), "timers or jobs left after the case ended");
        assertEquals("END", historicValue(instance.getId(), "nextStage"), "the case ends through the stage router");
        assertEquals("tester", historicValue(instance.getId(), "caseCreator"));
        return new Run(instance.getId(), visits.keySet());
    }

    private void fireTimers() {
        for (int fired = 0; fired < MAX_STEPS; fired++) {
            List<Job> timers = management.createJobQuery().timers().listPage(0, 1);
            if (timers.isEmpty()) {
                return;
            }
            management.executeJob(timers.get(0).getId());
        }
    }

    private Object historicValue(String processInstanceId, String name) {
        return history.createHistoricVariableInstanceQuery().processInstanceId(processInstanceId).variableName(name).singleResult()
                .getValue();
    }

    private static Object value(JsonNode node) {
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        if (node.isNumber()) {
            return node.numberValue();
        }
        return node.isNull() ? null : node.asText();
    }

    private static Stream<JsonNode> stream(JsonNode array) {
        List<JsonNode> items = new ArrayList<>();
        array.forEach(items::add);
        return items.stream();
    }

    private static JsonNode readPlan() {
        try (InputStream in = CaseLifecycleTest.class.getResourceAsStream("/case-test-plan.json")) {
            return new ObjectMapper().readTree(in);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }
}
""".replace("PACKAGE", package)


# --------------------------------------------------------------------------- project files

def _pom(slug: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>{SPRING_BOOT_VERSION}</version>
        <relativePath/>
    </parent>

    <groupId>com.migrated</groupId>
    <artifactId>{slug}-camunda7</artifactId>
    <version>1.0.0-SNAPSHOT</version>

    <properties>
        <java.version>17</java.version>
        <camunda.version>{CAMUNDA_VERSION}</camunda.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.camunda.bpm</groupId>
                <artifactId>camunda-bom</artifactId>
                <version>${{camunda.version}}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <dependency>
            <groupId>org.camunda.bpm.springboot</groupId>
            <artifactId>camunda-bpm-spring-boot-starter-webapp</artifactId>
            <version>${{camunda.version}}</version>
        </dependency>
        <dependency>
            <groupId>org.camunda.bpm.springboot</groupId>
            <artifactId>camunda-bpm-spring-boot-starter-rest</artifactId>
            <version>${{camunda.version}}</version>
        </dependency>
        <dependency>
            <groupId>org.camunda.bpm</groupId>
            <artifactId>camunda-engine-plugin-spin</artifactId>
        </dependency>
        <dependency>
            <groupId>org.camunda.spin</groupId>
            <artifactId>camunda-spin-dataformat-json-jackson</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>com.h2database</groupId>
            <artifactId>h2</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
"""


def _application_yaml(slug: str) -> str:
    return f"""spring:
  application:
    name: {slug}
  datasource:
    url: ${{DB_URL:jdbc:h2:file:./camunda-h2/process-engine;DB_CLOSE_ON_EXIT=FALSE}}
    username: ${{DB_USER:sa}}
    password: ${{DB_PASSWORD:}}

server:
  # Local use only: the REST API has no authentication. Secure it before listening on another address.
  address: ${{SERVER_ADDRESS:127.0.0.1}}
  port: ${{SERVER_PORT:8080}}

camunda:
  bpm:
    # No account is built in. Set CAMUNDA_BPM_ADMINUSER_ID and CAMUNDA_BPM_ADMINUSER_PASSWORD to create an administrator at start.
    filter:
      create: All tasks
    deployment-resource-pattern:
      - classpath*:bpmn/*.bpmn
      - classpath*:forms/*.form
      - classpath*:dmn/*.dmn
    generic-properties:
      properties:
        # Pega work queue and operator ids contain characters such as @ and .
        general-resource-whitelist-pattern: "[^/\\\\\\\\]+"
"""


def _readme(model: dict, slug: str, held_back: list) -> str:
    lines = [f"# {model['application']['name']} on Camunda {CAMUNDA_VERSION}", "",
             f"A Spring Boot {SPRING_BOOT_VERSION} application with an embedded Camunda 7 engine, generated from a Pega export. "
             "`MIGRATION.md` states how each Pega element was carried over.", "",
             "## Build and test", "", "Needs Java 17 or later and Maven.", "", "```", "mvn package", "```", "",
             "The test starts the application on an in-memory H2 database and runs every case to its end.", "",
             "## Run", "", "```", f"java -jar target/{slug}-camunda7-1.0.0-SNAPSHOT.jar", "```", "",
             "No account is built in. Before the first start set `CAMUNDA_BPM_ADMINUSER_ID` and `CAMUNDA_BPM_ADMINUSER_PASSWORD` to "
             "create your administrator. `SERVER_PORT`, `SERVER_ADDRESS`, `DB_URL`, `DB_USER` and `DB_PASSWORD` override the local defaults. "
             "Cockpit, Tasklist and Admin: http://localhost:8080/camunda. "
             "The REST API at http://localhost:8080/engine-rest has no authentication, so the server listens on localhost only. "
             "Data is kept in `./camunda-h2`.", "",
             "## Start a case", "", "In Tasklist choose *Start process*, or use the REST API:", ""]
    for case in model["cases"]:
        lines += [f"**{case['name']}**", "", "```",
                  f"curl -X POST http://localhost:8080/engine-rest/process-definition/key/{case['process_id']}/start "
                  "-H \"Content-Type: application/json\" -d \"{\\\"businessKey\\\":\\\"CASE-1\\\",\\\"variables\\\":"
                  "{\\\"caseCreator\\\":{\\\"value\\\":\\\"alice\\\",\\\"type\\\":\\\"String\\\"}}}\"", "```", ""]
    lines += ["Give each case a business key: the processes it calls receive it, so it finds all tasks of one case "
              "(`GET /engine-rest/task?processInstanceBusinessKey=CASE-1`).", ""]
    lines += readme_findings(model, held_back)
    lines += ["- Timers run on the engine's job executor."]
    return "\n".join(lines) + "\n"


def generate(model: dict, root: Path, target: str) -> None:
    model = with_current_operator(model)
    slug = model["application"]["slug"]
    package = model["application"]["java_package"]
    source = f"src/main/java/{package.replace('.', '/')}"
    resources = "src/main/resources"
    sla_job = sla_job_type(model)

    class_names = Names(("CaseStartListener",))
    delegates: dict[str, str] = {}
    for service in job_types(model):
        class_name = class_names.new(java_name(service["job_type"]) + "Delegate")
        delegates[service["job_type"]] = class_name[0].lower() + class_name[1:]
        write(root, f"{source}/delegate/{class_name}.java", _delegate(package, class_name, delegates[service["job_type"]], service))
    if any(sla_marks(s) for c in model["cases"] for s in
           [c.get("sla")] + [x.get("sla") for x in c["stages"]] + [n.get("sla") for f in c["flows"] for n in f["nodes"]]):
        class_name = class_names.new(java_name(sla_job) + "Delegate")
        delegates[sla_job] = class_name[0].lower() + class_name[1:]
        write(root, f"{source}/delegate/{class_name}.java", _sla_delegate(package, class_name, delegates[sla_job]))
    case_beans: dict[str, str] = {}
    for case in model["cases"]:
        class_name = class_names.new(java_name(case["key"]) + "CaseStart")
        case_beans[case["process_id"]] = class_name[0].lower() + class_name[1:]
        write(root, f"{source}/cases/{class_name}.java", _case_start(package, class_name, case_beans[case["process_id"]], case))
    write(root, f"{source}/cases/CaseStartListener.java", _case_start_base(package))

    dialect = Camunda7(delegates, case_beans, sla_job)
    files = Names()
    for case in model["cases"]:
        write(root, f"{resources}/bpmn/{file_stem(case['process_id'], files)}.bpmn",
              to_xml(case["process_id"], case["name"], case_process(model, case, dialect), dialect))
        for flow in case["flows"]:
            write(root, f"{resources}/bpmn/{file_stem(flow['id'], files)}.bpmn",
                  to_xml(flow["id"], str(flow.get("label") or flow.get("name") or flow["id"]),
                         flow_process(model, case, flow, dialect), dialect))
    form_files = []
    form_names = Names()
    for form in model["forms"]:
        name = f"{file_stem(form['id'], form_names)}.form"
        form_files.append(name)
        write_json(root, f"{resources}/forms/{name}", form_js(form, "Camunda Platform", CAMUNDA_VERSION))
    deployable, held_back = prepare_dmn(model, HISTORY_TIME_TO_LIVE)
    for file, text in deployable:
        write(root, f"{resources}/dmn/{file}", text)
    for file, text in held_back:
        write(root, f"not-deployed/dmn/{file}", text)

    write(root, f"{source}/Application.java", f"""package {package};

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class Application {{

    public static void main(String[] args) {{
        SpringApplication.run(Application.class, args);
    }}
}}
""")
    write_records(model, root, source, package)
    write_connectors(model, root, source, package)
    write(root, f"{resources}/application.yaml", _application_yaml(slug))
    write(root, "pom.xml", _pom(slug))
    write(root, "README.md", _readme(model, slug, held_back))
    write(root, ".gitignore", "target/\ncamunda-h2/\n")
    write_json(root, "src/test/resources/case-test-plan.json", engine_test_plan(model, deployable, form_files))
    write(root, f"src/test/java/{package.replace('.', '/')}/CaseLifecycleTest.java", _test(package))
