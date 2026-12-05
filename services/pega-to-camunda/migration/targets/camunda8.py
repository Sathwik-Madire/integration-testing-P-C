"""The Camunda 8 targets (8.9 and 8.10): the processes, forms and decisions, a Spring Boot application that deploys them and runs the job
worker stubs, and a test that checks every process with the Zeebe model library's validators."""

from __future__ import annotations

import json
from pathlib import Path

from ..conditions import to_feel
from .bpmn import (Dialect, Element, Graph, Names, case_process, file_stem, flow_process, free_job_type, job_types,
                   prepare_dmn, readme_findings, sla_job_type, sla_marks, stub_comment, to_xml, with_current_operator, write_connectors,
                   write_records, xml_element)
from .common import form_js, java_name, java_string, write, write_json

ZEEBE = "http://camunda.org/schema/zeebe/1.0"
# client and Spring Boot versions per target; each starter is paired with the Spring Boot version its own POM is built with.
# 8.9.19 matches the engine the generated project was verified on (any 8.9 patch works with it: change camunda.version).
# The HTTP client versions are the starter's own: Spring Boot manages older ones, and the client then fails to start.
VERSIONS = {
    "camunda8-8.9": {"camunda": "8.9.19", "spring_boot": "4.0.8", "platform": "8.9.0", "httpclient5": "5.6.4", "httpcore5": "5.4.3",
                     "validators": "ZeebeDesignTimeValidators.VALIDATORS"},
    # getValidators() gives new instances of the validators that keep state between elements
    "camunda8-8.10": {"camunda": "8.10.12", "spring_boot": "4.1.3", "platform": "8.10.0", "httpclient5": "5.6.5", "httpcore5": "5.4.4",
                      "validators": "ZeebeDesignTimeValidators.getValidators()"},
}
# names FEEL reads as something else unless they are written between backticks
_FEEL_WORDS = {"and", "or", "not", "if", "then", "else", "for", "in", "return", "some", "every", "satisfies", "instance", "of",
               "function", "between", "true", "false", "null", "external"}
_DEFAULTS = {"string": '""', "number": "0", "boolean": "false", "list": "[]"}


def _zeebe(tag: str, attributes: dict | None = None, children: list | None = None):
    return xml_element(ZEEBE, tag, attributes, children)


def _name(variable: str) -> str:
    return f"`{variable}`" if variable in _FEEL_WORDS else variable


def _value(value: tuple) -> str:
    """The FEEL (without ``=``) of an assignment value."""
    kind = value[0]
    if kind == "literal":
        return json.dumps(value[1], ensure_ascii=False)
    if kind == "var":
        return _name(value[1])
    if kind == "previous":
        return 'if previousStage = null or previousStage = "" then nextStage else previousStage'
    if kind == "any":
        return " or ".join(f"{_name(v)} = true" for v in value[1])
    if kind == "pick":
        out = _name(value[2])
        for flag, variable in reversed(value[1]):
            out = f"if {_name(flag)} = true then {_name(variable)} else {out}"
        return out
    raise ValueError(f"unknown value {value!r}")


def _mappings(outputs: list[tuple[str, str]]):
    """``[(FEEL without =, target variable)]`` as output mappings; they are applied in this order."""
    return _zeebe("ioMapping", children=[_zeebe("output", {"source": f"={source}", "target": target}) for source, target in outputs])


def _script(outputs: list[tuple[str, str]]) -> list:
    # With output mappings the script result stays local; only the mapped variables reach the process.
    return [_zeebe("script", {"expression": "=true", "resultVariable": "assigned"}), _mappings(outputs)]


def _mapping_block(graph: Graph, hint: str, name: str, outputs: list[tuple[str, str]], **extra) -> Element:
    """An assignment in the case process: an empty subprocess with output mappings. Zeebe refuses to deploy a loop that has no wait
    state but contains a script task, and the stage router closes such loops (a stage with nothing to wait for)."""
    inner = Graph(graph.used)
    element = graph.add("subProcess", hint, name, graph=inner, extensions=[_mappings(outputs)], **extra)
    inner.connect(inner.add("startEvent", f"{element.id}_in"), inner.add("endEvent", f"{element.id}_out"))
    return element


class Camunda8(Dialect):
    prefix = "zeebe"
    namespace = ZEEBE
    platform = "Camunda Cloud"

    def __init__(self, platform_version: str, sla_job: str, operator_job: str = "record-current-operator"):
        self.platform_version, self.sla_job, self.operator_job = platform_version, sla_job, operator_job

    def condition(self, tree: list) -> str:
        return "=" + to_feel(tree)

    def initialise(self, graph: Graph, start: Element, case: dict) -> Element:
        reset = {"currentStage": '""', "previousStage": '""', "nextStage": json.dumps(case["initial_stage"]), "stageJump": "false"}
        outputs = [(reset.get(v["name"]) or
                    f"if {_name(v['name'])} = null then {_DEFAULTS.get(v['type'], _DEFAULTS['string'])} else {_name(v['name'])}",
                    v["name"]) for v in case["variables"]]
        element = _mapping_block(graph, "initialise", "Initialise case data", outputs,
                                 documentation="Gives every case variable a value; a value the starter passes is kept.")
        graph.connect(start, element)
        return element

    def assign(self, graph: Graph, hint: str, name: str, assignments: list) -> Element:
        return graph.add("scriptTask", hint, name, extensions=_script([(_value(value), variable) for variable, value in assignments]))

    def stage_assign(self, graph: Graph, hint: str, name: str, assignments: list) -> Element:
        return _mapping_block(graph, hint, name, [(_value(value), variable) for variable, value in assignments])

    def user_task(self, graph: Graph, node: dict, operator: str | None) -> Element:
        element = graph.add("userTask", node["id"], node["name"])
        assignment = node["assignment"]
        kind, value = assignment["type"], assignment.get("value")
        to: dict[str, str] = {}
        if kind == "work_queue" and value:
            to["candidateGroups"] = str(value)
        elif kind == "user" and value:
            to["assignee"] = str(value)
        elif kind in ("case_creator", "current_user", "property"):
            variable = _name(str(value) if kind == "property" and value else "caseCreator")
            to["assignee"] = f'=if {variable} = null then "" else string({variable})'
            if kind == "current_user":
                to["assignee"] = (f'=if {operator} != null and {operator} != "" then {operator} '
                                  f'else if {variable} = null then "" else string({variable})')
        element.extensions = [_zeebe("userTask")]
        if operator:  # the engine tells no process who completed a task; a listener job records the assignee at completion
            listener = _zeebe("taskListener", {"eventType": "completing", "type": self.operator_job})
            element.extensions.append(_zeebe("taskListeners", children=[listener]))
        if to:
            element.extensions.append(_zeebe("assignmentDefinition", to))
        element.extensions.append(_zeebe("formDefinition", {"formId": node["form"], "bindingType": "latest"}))
        notes = [f"Actions: {', '.join(a['label'] for a in node.get('actions') or [])}."]
        if kind == "current_user":
            notes.append("Current operator: whoever completed the previous user task of the case, else the case creator.")
        if kind == "custom_router":
            notes.append(f"Pega custom router {value!r}: assign this task.")
        element.documentation = " ".join(notes)
        return element

    def service_task(self, graph: Graph, hint: str, name: str, job_type: str) -> Element:
        return graph.add("serviceTask", hint, name, extensions=[_zeebe("taskDefinition", {"type": job_type})])

    def sla_task(self, graph: Graph, hint: str, sla: dict, event: str) -> Element:
        headers = [_zeebe("header", {"key": key, "value": value})
                   for key, value in (("slaName", sla["name"]), ("slaScope", sla["scope"]), ("slaEvent", event))]
        return graph.add("serviceTask", hint, f"Notify: {sla['name']} {event.replace('_', ' ')}", extensions=[
            _zeebe("taskDefinition", {"type": self.sla_job}), _zeebe("taskHeaders", children=headers)])

    def call(self, graph: Graph, hint: str, name: str, flow_id: str, outputs: list | None) -> Element:
        extensions = [_zeebe("calledElement", {"processId": flow_id,
                                               "propagateAllChildVariables": "true" if outputs is None else "false"})]
        if outputs:
            extensions.append(_mappings([(_name(source), target) for source, target in outputs]))
        return graph.add("callActivity", hint, name, extensions=extensions)


# --------------------------------------------------------------------------- Java

def _worker(package: str, class_name: str, service: dict) -> str:
    comment = "\n".join("        " + line for line in stub_comment(service).splitlines())
    return f"""package {package}.worker;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.api.response.ActivatedJob;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class {class_name} {{

    private static final Logger LOG = LoggerFactory.getLogger({class_name}.class);

    /** Completes the job when it returns; return a map to set process variables. */
    @JobWorker(type = {java_string(service['job_type'])})
    public void handle(ActivatedJob job) {{
{comment}
        LOG.info("Stub for Pega step {{}} in {{}}: nothing was done", {java_string(service['pega_name'])}, job.getElementId());
    }}
}}
"""


def _sla_worker(package: str, class_name: str, job_type: str) -> str:
    return f"""package {package}.worker;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.api.response.ActivatedJob;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/** Runs when a service level timer fires. TODO send the notification and run the Pega escalation actions. */
@Component
public class {class_name} {{

    private static final Logger LOG = LoggerFactory.getLogger({class_name}.class);

    @JobWorker(type = {java_string(job_type)})
    public void handle(ActivatedJob job) {{
        LOG.warn("Service level {{}} ({{}}) reached its {{}} for process instance {{}}", job.getCustomHeaders().get("slaName"),
                job.getCustomHeaders().get("slaScope"), job.getCustomHeaders().get("slaEvent"), job.getProcessInstanceKey());
    }}
}}
"""


def _operator_worker(package: str, class_name: str, job_type: str, variable: str) -> str:
    return f"""package {package}.worker;

import io.camunda.client.CamundaClient;
import io.camunda.client.annotation.JobWorker;
import io.camunda.client.api.response.ActivatedJob;
import java.util.Map;
import org.springframework.stereotype.Component;

/**
 * A user task listener that remembers who completes each task, for the tasks Pega routes to the current operator. The completer is
 * the task's assignee at completion, so assign (claim) a task before completing it. A task cannot complete while this worker is down.
 */
@Component
public class {class_name} {{

    private final CamundaClient client;

    public {class_name}(CamundaClient client) {{
        this.client = client;
    }}

    @JobWorker(type = {java_string(job_type)})
    public void handle(ActivatedJob job) {{
        String assignee = job.getUserTask() == null ? null : job.getUserTask().getAssignee();
        if (assignee != null && !assignee.isBlank()) {{
            // on the process instance: the engine refuses a change to the user task itself while it is completing
            client.newSetVariablesCommand(job.getProcessInstanceKey())
                    .variables(Map.of({java_string(variable)}, assignee))
                    .send()
                    .join();
        }}
    }}
}}
"""


def _test(package: str, validators: str) -> str:
    return r"""package PACKAGE;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.DynamicTest.dynamicTest;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.camunda.client.annotation.JobWorker;
import io.camunda.zeebe.model.bpmn.Bpmn;
import io.camunda.zeebe.model.bpmn.BpmnModelInstance;
import io.camunda.zeebe.model.bpmn.instance.FlowNode;
import io.camunda.zeebe.model.bpmn.instance.Process;
import io.camunda.zeebe.model.bpmn.instance.SequenceFlow;
import io.camunda.zeebe.model.bpmn.instance.bpmndi.BpmnEdge;
import io.camunda.zeebe.model.bpmn.instance.bpmndi.BpmnShape;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeCalledElement;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeFormDefinition;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeTaskDefinition;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeTaskListener;
import io.camunda.zeebe.model.bpmn.validation.zeebe.ZeebeDesignTimeValidators;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;
import org.camunda.bpm.model.xml.validation.ValidationResultType;
import org.camunda.bpm.model.xml.validation.ValidationResults;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.springframework.core.io.Resource;
import org.springframework.core.io.support.PathMatchingResourcePatternResolver;

/** Checks the models without an engine: schema, the Zeebe validators, the diagrams, and that every reference has a target. */
class ProcessModelTest {

    private static Map<String, BpmnModelInstance> models() throws IOException {
        Map<String, BpmnModelInstance> models = new LinkedHashMap<>();
        for (Resource resource : new PathMatchingResourcePatternResolver().getResources("classpath*:bpmn/*.bpmn")) {
            try (InputStream in = resource.getInputStream()) {
                models.put(resource.getFilename(), Bpmn.readModelFromStream(in));
            }
        }
        assertFalse(models.isEmpty(), "no BPMN files found");
        return models;
    }

    @TestFactory
    Stream<DynamicTest> everyProcessPassesTheZeebeValidators() throws IOException {
        return models().entrySet().stream().map(entry -> dynamicTest(entry.getKey(), () -> {
            Bpmn.validateModel(entry.getValue());
            ValidationResults results = entry.getValue().validate(VALIDATORS);
            List<String> errors = new ArrayList<>();
            results.getResults().forEach((element, found) -> found.stream()
                    .filter(result -> result.getType() == ValidationResultType.ERROR)
                    .forEach(result -> errors.add(element.getAttributeValue("id") + ": " + result.getMessage())));
            assertEquals(List.of(), errors);
        }));
    }

    @TestFactory
    Stream<DynamicTest> everyElementIsInTheDiagram() throws IOException {
        return models().entrySet().stream().map(entry -> dynamicTest(entry.getKey(), () -> {
            BpmnModelInstance model = entry.getValue();
            Set<String> drawn = new HashSet<>();
            model.getModelElementsByType(BpmnShape.class).forEach(shape -> drawn.add(shape.getBpmnElement().getAttributeValue("id")));
            model.getModelElementsByType(BpmnEdge.class).forEach(edge -> drawn.add(edge.getBpmnElement().getAttributeValue("id")));
            model.getModelElementsByType(FlowNode.class).forEach(node -> assertEquals(true, drawn.contains(node.getId()), node.getId()));
            model.getModelElementsByType(SequenceFlow.class).forEach(flow -> assertEquals(true, drawn.contains(flow.getId()), flow.getId()));
        }));
    }

    @Test
    void everyCalledProcessFormAndJobTypeExists() throws Exception {
        Map<String, BpmnModelInstance> models = models();
        Set<String> processes = new HashSet<>();
        models.values().forEach(model -> model.getModelElementsByType(Process.class).forEach(p -> processes.add(p.getId())));
        ObjectMapper json = new ObjectMapper();
        Set<String> forms = new HashSet<>();
        for (Resource resource : new PathMatchingResourcePatternResolver().getResources("classpath*:forms/*.form")) {
            try (InputStream in = resource.getInputStream()) {
                forms.add(json.readTree(in).get("id").asText());
            }
        }
        Set<String> workers = new HashSet<>();
        try (InputStream in = getClass().getResourceAsStream("/workers.json")) {
            for (var name : json.readTree(in)) {
                for (Method method : Class.forName(name.asText()).getDeclaredMethods()) {
                    JobWorker worker = method.getAnnotation(JobWorker.class);
                    if (worker != null) {
                        workers.add(worker.type());
                    }
                }
            }
        }
        models.forEach((file, model) -> {
            model.getModelElementsByType(ZeebeCalledElement.class)
                    .forEach(e -> assertEquals(true, processes.contains(e.getProcessId()), file + " calls " + e.getProcessId()));
            model.getModelElementsByType(ZeebeFormDefinition.class)
                    .forEach(e -> assertEquals(true, forms.contains(e.getFormId()), file + " uses form " + e.getFormId()));
            model.getModelElementsByType(ZeebeTaskDefinition.class)
                    .forEach(e -> assertEquals(true, workers.contains(e.getType()), file + " has no worker for " + e.getType()));
            model.getModelElementsByType(ZeebeTaskListener.class)
                    .forEach(e -> assertEquals(true, workers.contains(e.getType()), file + " has no worker for " + e.getType()));
        });
    }
}
""".replace("PACKAGE", package).replace("validate(VALIDATORS)", f"validate({validators})")


def _start_test(package: str) -> str:
    return f"""package {package};

import static org.junit.jupiter.api.Assertions.assertNotNull;

import io.camunda.client.CamundaClient;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

/** The application context starts with this classpath. Nothing is deployed and no worker polls, so no engine is needed. */
@SpringBootTest(properties = {{"camunda.client.deployment.enabled=false", "camunda.client.worker.defaults.enabled=false"}})
class ApplicationStartsTest {{

    @Autowired CamundaClient client;

    @Test
    void theApplicationStarts() {{
        assertNotNull(client);
    }}
}}
"""


# --------------------------------------------------------------------------- project files

def _pom(slug: str, target: str, version: dict) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>{version['spring_boot']}</version>
        <relativePath/>
    </parent>

    <groupId>com.migrated</groupId>
    <artifactId>{slug}-{target.replace('.', '-')}</artifactId>
    <version>1.0.0-SNAPSHOT</version>

    <properties>
        <java.version>21</java.version>
        <camunda.version>{version['camunda']}</camunda.version>
        <!-- the versions camunda-spring-boot-starter {version['camunda']} is built with; update them together with camunda.version -->
        <httpclient5.version>{version['httpclient5']}</httpclient5.version>
        <httpcore5.version>{version['httpcore5']}</httpcore5.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>io.camunda</groupId>
            <artifactId>camunda-spring-boot-starter</artifactId>
            <version>${{camunda.version}}</version>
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
  main:
    # there is no web server: keep running so the job workers can work
    keep-alive: true

camunda:
  client:
    # A local Camunda 8 Run with its defaults (API without authentication). Configure authentication for any other cluster.
    mode: self-managed
    grpc-address: ${{CAMUNDA_GRPC_ADDRESS:http://localhost:26500}}
    rest-address: ${{CAMUNDA_REST_ADDRESS:http://localhost:8080}}
    auth:
      method: none
"""


def _readme(model: dict, slug: str, target: str, version: dict, held_back: list) -> str:
    minor = version["platform"][:-2]
    jar = f"target/{slug}-{target.replace('.', '-')}-1.0.0-SNAPSHOT.jar"
    lines = [f"# {model['application']['name']} on Camunda {minor}", "",
             f"Processes, forms and decisions for Camunda {minor}, with a Spring Boot {version['spring_boot']} application "
             f"(Camunda client {version['camunda']}) that deploys them and runs the job workers. Generated from a Pega export; "
             "`MIGRATION.md` states how each Pega element was carried over.", "",
             "## Build and test", "", "Needs Java 21 or later and Maven.", "", "```", "mvn package", "```", "",
             "The tests check every process with the Zeebe model validators, that each called process, form and job type exists, "
             "and that the application context starts. They do not start an engine.", "",
             "## Run", "",
             f"1. Start a Camunda {minor} cluster, for example Camunda 8 Run (`c8run start`, stop it with `c8run stop`).",
             f"2. `java -jar {jar}`: deploys everything under `src/main/resources` and starts the workers. Leave it running.",
             "3. Open Tasklist at http://localhost:8080/tasklist and Operate at http://localhost:8080/operate "
             "(Camunda 8 Run: user `demo`, password `demo`).", "",
             "## Start a case", "", "In Tasklist choose the process, or use the REST API:", ""]
    for case in model["cases"]:
        lines += [f"**{case['name']}**", "", "```",
                  "curl -X POST http://localhost:8080/v2/process-instances -H \"Content-Type: application/json\" -d "
                  f"\"{{\\\"processDefinitionId\\\":\\\"{case['process_id']}\\\",\\\"variables\\\":"
                  "{\\\"caseCreator\\\":\\\"alice\\\"}}\"", "```", ""]
    lines += ["Pass `caseCreator` (the user id of the starter): tasks routed to the creator are assigned to it.", ""]
    if any(c.get("operator_variable") for c in model["cases"]):
        lines += ["Keep the application running while people work: a task listener it serves records who completes each task (the "
                  "assignee at completion), and a task does not complete until that listener job is done. Over the REST API, assign a "
                  "task before completing it, or the current operator stays as it was.", ""]
    lines += readme_findings(model, held_back)
    lines += ["- The engine refuses to deploy some loops that never wait (no user task, job or timer). The stage router is built to "
              "pass that check; a Pega flow with such a loop needs a step that waits."]
    return "\n".join(lines) + "\n"


def generate(model: dict, root: Path, target: str) -> None:
    model = with_current_operator(model)
    version = VERSIONS[target]
    slug = model["application"]["slug"]
    package = model["application"]["java_package"]
    source = f"src/main/java/{package.replace('.', '/')}"
    resources = "src/main/resources"
    sla_job = sla_job_type(model)
    operator_job = free_job_type(model, "record-current-operator")

    class_names = Names()
    workers = []
    for service in job_types(model):
        class_name = class_names.new(java_name(service["job_type"]) + "Worker")
        workers.append(f"{package}.worker.{class_name}")
        write(root, f"{source}/worker/{class_name}.java", _worker(package, class_name, service))
    if any(sla_marks(s) for c in model["cases"] for s in
           [c.get("sla")] + [x.get("sla") for x in c["stages"]] + [n.get("sla") for f in c["flows"] for n in f["nodes"]]):
        class_name = class_names.new(java_name(sla_job) + "Worker")
        workers.append(f"{package}.worker.{class_name}")
        write(root, f"{source}/worker/{class_name}.java", _sla_worker(package, class_name, sla_job))

    operator = next((c["operator_variable"] for c in model["cases"] if c.get("operator_variable")), None)
    if operator:
        class_name = class_names.new(java_name(operator_job) + "Worker")
        workers.append(f"{package}.worker.{class_name}")
        write(root, f"{source}/worker/{class_name}.java", _operator_worker(package, class_name, operator_job, operator))

    dialect = Camunda8(version["platform"], sla_job, operator_job)
    files = Names()
    for case in model["cases"]:
        write(root, f"{resources}/bpmn/{file_stem(case['process_id'], files)}.bpmn",
              to_xml(case["process_id"], case["name"], case_process(model, case, dialect), dialect))
        for flow in case["flows"]:
            write(root, f"{resources}/bpmn/{file_stem(flow['id'], files)}.bpmn",
                  to_xml(flow["id"], str(flow.get("label") or flow.get("name") or flow["id"]),
                         flow_process(model, case, flow, dialect), dialect))
    form_names = Names()
    for form in model["forms"]:
        write_json(root, f"{resources}/forms/{file_stem(form['id'], form_names)}.form",
                   form_js(form, "Camunda Cloud", version["platform"]))
    deployable, held_back = prepare_dmn(model, None)
    for file, text in deployable:
        write(root, f"{resources}/dmn/{file}", text)
    for file, text in held_back:
        write(root, f"not-deployed/dmn/{file}", text)

    # a pattern that matches nothing fails the start, so only the folders that have files are named
    patterns = [p for p, present in (("classpath*:/bpmn/*.bpmn", model["cases"]), ("classpath*:/forms/*.form", model["forms"]),
                                     ("classpath*:/dmn/*.dmn", deployable)) if present]
    annotation = (f"@Deployment(resources = {{{', '.join(java_string(p) for p in patterns)}}})\n" if patterns else "")
    imports = "import io.camunda.client.annotation.Deployment;\n" if patterns else ""
    write(root, f"{source}/Application.java", f"""package {package};

{imports}import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
{annotation}public class Application {{

    public static void main(String[] args) {{
        SpringApplication.run(Application.class, args);
    }}
}}
""")
    write_records(model, root, source, package)
    write_connectors(model, root, source, package)
    write(root, f"{resources}/application.yaml", _application_yaml(slug))
    write(root, "pom.xml", _pom(slug, target, version))
    write(root, "README.md", _readme(model, slug, target, version, held_back))
    write(root, ".gitignore", "target/\n")
    write_json(root, "src/test/resources/workers.json", workers)
    write(root, f"src/test/java/{package.replace('.', '/')}/ProcessModelTest.java", _test(package, version["validators"]))
    write(root, f"src/test/java/{package.replace('.', '/')}/ApplicationStartsTest.java", _start_test(package))
