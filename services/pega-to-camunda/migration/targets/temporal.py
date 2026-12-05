"""The ``temporal`` target: a Temporal Java SDK project with one workflow type per case type.

A case workflow runs the shared flow and case code (see ``javacode``) deterministically: parallel processes are ``Async`` promises,
a pending task waits in ``Workflow.await`` for a signal or update, service levels are workflow timers, and services and
notifications are activities.
"""

from __future__ import annotations

from pathlib import Path

from .common import java_string, sla_waits, write
from .javacode import JUNIT_VERSION, JavaProject

TEMPORAL_VERSION = "1.41.1"
SLF4J_VERSION = "2.0.20"


def generate(model: dict, root: Path, target: str = "temporal") -> None:
    project = JavaProject(model, Path(root))
    project.write_shared(activities=True)
    for name, body in WORKFLOW.items():
        project.java("workflow", name, body)
    project.java("workflow", "TemporalCaseRuntime", _runtime(project))
    for case in model["cases"]:
        _case_workflow(project, case)
    project.java("", "Workers", _workers(project))
    for name, body in APPLICATION.items():
        project.java("", name, body)
    project.write_test_support()
    project.java("", "TemporalHarness", HARNESS, test=True)
    project.java("", "CaseLifecycleTest", _lifecycle_test(project), test=True)
    if project.has_sla:
        project.java("", "SlaTimerTest", SLA_TEST.replace("__LONG__", str(_longest_wait(model))), test=True)
    write(project.root, "src/main/resources/simplelogger.properties", "org.slf4j.simpleLogger.defaultLogLevel=info\n")
    # The in-memory test server has no worker heartbeats; the SDK's warning about that is noise in tests.
    write(project.root, "src/test/resources/simplelogger.properties", "org.slf4j.simpleLogger.defaultLogLevel=warn\n"
          "org.slf4j.simpleLogger.log.io.temporal.internal.worker.HeartbeatManager=error\n")
    project.pom(f"{project.slug}-temporal",
                [("io.temporal", "temporal-sdk", TEMPORAL_VERSION, None),
                 ("org.slf4j", "slf4j-simple", SLF4J_VERSION, "runtime"),
                 ("io.temporal", "temporal-testing", TEMPORAL_VERSION, "test"),
                 ("org.junit.jupiter", "junit-jupiter", JUNIT_VERSION, "test")], "Main",
                management=f"""
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.junit</groupId>
        <artifactId>junit-bom</artifactId>
        <version>{JUNIT_VERSION}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
""")
    write(project.root, "README.md", _readme(project))


def _longest_wait(model: dict) -> int:
    """Seconds after which every service level of the model has run out."""
    slas = []
    for case in model["cases"]:
        slas += [case.get("sla")] + [s.get("sla") for s in case["stages"]]
        slas += [n.get("sla") for f in case["flows"] for n in f["nodes"] if n["type"] == "user_task"]
    return 86400 + max((sum(int(wait[2:-1]) for _, wait in sla_waits(s)) for s in slas if s), default=0)


def _runtime(project: JavaProject) -> str:
    if project.has_services:
        services = "Workflow.newActivityStub(Services.class,\n            options(Duration.ofMinutes(5)))"
    else:
        services = "new Services() {\n    }"
    return RUNTIME_SOURCE.replace("__SERVICES__", services)


def _case_workflow(project: JavaProject, case: dict) -> None:
    stem, definition = project.case_stems[case["key"]], project.case_classes[case["key"]]
    project.java("workflow", f"{stem}Workflow", f"""
import __PKG__.runtime.CaseState;
import io.temporal.workflow.WorkflowInterface;
import io.temporal.workflow.WorkflowMethod;

/** One execution is one case of type {case['key']}. */
@WorkflowInterface
public interface {stem}Workflow extends CaseWorkflow {{

    @WorkflowMethod
    CaseState run(StartRequest request);
}}
""")
    project.java("workflow", f"{stem}WorkflowImpl", f"""
import __PKG__.cases.{definition};
import __PKG__.runtime.CaseState;

public class {stem}WorkflowImpl extends BaseCaseWorkflow implements {stem}Workflow {{

    @Override
    public CaseState run(StartRequest request) {{
        return execute(new {definition}(), request);
    }}
}}
""")


def _workers(project: JavaProject) -> str:
    stems = [(c["key"], project.case_stems[c["key"]]) for c in project.model["cases"]]
    if stems:
        def switch(value: str) -> str:
            rows = "\n".join(f"            case {java_string(key)} -> {value.format(stem=stem)};" for key, stem in stems)
            return (f"        return switch (caseType) {{\n{rows}\n"
                    '            default -> throw new NoSuchElementException("Unknown case type " + caseType);\n        };')
        types, implementations = switch("{stem}Workflow.class.getSimpleName()"), switch("{stem}WorkflowImpl.class")
        classes = ",\n                ".join(f"{stem}WorkflowImpl.class" for _, stem in stems)
        register = f"        worker.registerWorkflowImplementationTypes(\n                {classes});\n"
    else:
        types = implementations = '        throw new NoSuchElementException("Unknown case type " + caseType);'
        register = ""
    activities = "services, notifications" if project.has_services else "notifications"
    imports = "".join(f"import __PKG__.workflow.{stem}Workflow;\nimport __PKG__.workflow.{stem}WorkflowImpl;\n"
                      for _, stem in sorted(stems, key=lambda s: s[1]))
    return f"""
import __PKG__.services.Notifications;
import __PKG__.services.Services;
{imports}import io.temporal.worker.Worker;
import java.util.NoSuchElementException;

/** What a worker of this application hosts. */
public final class Workers {{

    public static final String TASK_QUEUE = {java_string(project.slug + '-cases')};

    private Workers() {{
    }}

    public static void register(Worker worker, Services services, Notifications notifications) {{
{register}        worker.registerActivitiesImplementations({activities});
    }}

    /** The workflow type that runs a case type. */
    public static String workflowType(String caseType) {{
{types}
    }}

    public static Class<?> implementation(String caseType) {{
{implementations}
    }}
}}
"""


def _lifecycle_test(project: JavaProject) -> str:
    methods = project.case_tests("""
    @Test
    void {method}() throws Exception {
        runToEnd({type}, {input});
    }
""") or """
    @Test
    void thereIsNoCaseType() {
        assertTrue(CaseCatalog.all().isEmpty());
        try (TemporalHarness temporal = new TemporalHarness()) {
            assertTrue(temporal.events().isEmpty());
        }
    }
"""
    return LIFECYCLE_TEST.replace("__TESTS__", methods)


def _readme(project: JavaProject) -> str:
    first = project.model["cases"][0]["key"] if project.model["cases"] else "CaseType"
    return f"""# {project.app} on Temporal

Generated from a Pega application. Java 21 or later, Maven and the Temporal Java SDK {TEMPORAL_VERSION}.

## Test

```
mvn test
```

The tests use Temporal's in-memory test server with time skipping (no installation needed). Every case is run to its end and its
history is replayed to check that the workflow code is deterministic.

## Run against a local server

```
temporal server start-dev                                  # terminal 1 (Temporal CLI)
mvn compile exec:java                                      # terminal 2: the worker
mvn compile exec:java -Dexec.mainClass={project.package}.Starter -Dexec.args="start {first} alice"
```

`TEMPORAL_ADDRESS` (default `127.0.0.1:7233`) and `TEMPORAL_NAMESPACE` (default `default`) select the server.

`Starter` commands (pass them in `-Dexec.args`):

| Command | Does |
|---|---|
| `cases` | lists the case types |
| `start <caseType> <creator> [name=value ...]` | starts a case and prints its workflow id |
| `state <workflowId>` | status, stage, variables and pending tasks |
| `tasks <workflowId>` | the pending tasks |
| `form <formId>` | a task's form (form-js JSON) |
| `complete <workflowId> <taskId> <user> [name=value ...]` | completes a task; rejected input is reported |

A value is read as JSON when it is valid JSON (`Amount=5`, `approved=true`), otherwise as text. Quote values with spaces inside
`-Dexec.args`: `"complete <id> task-1 bob 'ValidationOutcome=Details Mismatch'"`.

## The workflow contract

| Kind | Name | Use |
|---|---|---|
| Update | `submitTask` | complete a task; invalid completions are rejected |
| Signal | `completeTask` | the same without a reply; invalid completions are logged and ignored |
| Query | `pendingTasks` | the open tasks |
| Query | `caseState` | status, stage, variables, tasks |

Both take `{{"taskId": "task-1", "user": "alice", "variables": {{}}}}`. The workflow type is `<CaseType>Workflow`, the task queue
`{project.slug}-cases`, the workflow argument `{{"creator": "alice", "variables": {{}}}}`.

## Before real use

* Services are activities: implement `ServiceStubs`. A failing activity is retried until it succeeds, so make it idempotent and set
  the retry options and timeouts in `workflow/TemporalCaseRuntime`.
* Anyone who can reach the namespace can complete any task: enforce assignee and queue in the application that calls the workflow.
* Task lists across cases need your own index (for example search attributes): `pendingTasks` answers for one case.
* Keep workflow code deterministic, and use Temporal versioning when you change flows while cases are running.

{project.readme_behaviour()}"""


WORKFLOW: dict[str, str] = {}

WORKFLOW["CaseWorkflow"] = """
import __PKG__.runtime.CaseState;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskCompletion;
import io.temporal.workflow.QueryMethod;
import io.temporal.workflow.SignalMethod;
import io.temporal.workflow.UpdateMethod;
import io.temporal.workflow.UpdateValidatorMethod;
import java.util.List;

/** What a client can do with a case of any type. */
public interface CaseWorkflow {

    @SignalMethod
    void completeTask(TaskCompletion completion);

    @UpdateMethod
    void submitTask(TaskCompletion completion);

    @UpdateValidatorMethod(updateName = "submitTask")
    void validateSubmitTask(TaskCompletion completion);

    @QueryMethod
    List<HumanTask> pendingTasks();

    @QueryMethod
    CaseState caseState();
}
"""

WORKFLOW["StartRequest"] = """
import java.util.Map;

/** Who starts the case, and its first values. */
public record StartRequest(String creator, Map<String, Object> variables) {
}
"""

WORKFLOW["BaseCaseWorkflow"] = """
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskCompletion;
import io.temporal.workflow.Workflow;
import java.util.List;
import java.util.NoSuchElementException;

/** The signal, update and queries of every case workflow. */
public abstract class BaseCaseWorkflow implements CaseWorkflow {

    private final TemporalCaseRuntime runtime = new TemporalCaseRuntime();

    protected final CaseState execute(CaseDefinition definition, StartRequest request) {
        StartRequest given = request == null ? new StartRequest(null, null) : request;
        runtime.execute(Workflow.getInfo().getWorkflowId(), definition, given.creator(), given.variables());
        return runtime.state();
    }

    @Override
    public void completeTask(TaskCompletion completion) {
        try {
            runtime.acceptCompletion(completion);
        } catch (NoSuchElementException | IllegalArgumentException e) {
            Workflow.getLogger(BaseCaseWorkflow.class).warn("Task completion ignored: {}", e.getMessage());
        }
    }

    @Override
    public void submitTask(TaskCompletion completion) {
        runtime.acceptCompletion(completion);
    }

    @Override
    public void validateSubmitTask(TaskCompletion completion) {
        runtime.checkCompletion(completion);
    }

    @Override
    public List<HumanTask> pendingTasks() {
        return runtime.pendingTasks();
    }

    @Override
    public CaseState caseState() {
        return runtime.state();
    }
}
"""

RUNTIME_SOURCE = """
import __PKG__.runtime.BaseCaseRuntime;
import __PKG__.runtime.Sla;
import __PKG__.runtime.SlaEvent;
import __PKG__.runtime.SlaStep;
import __PKG__.runtime.SlaTimer;
import __PKG__.services.Notifications;
import __PKG__.services.Services;
import io.temporal.activity.ActivityOptions;
import io.temporal.failure.CanceledFailure;
import io.temporal.workflow.Async;
import io.temporal.workflow.CancellationScope;
import io.temporal.workflow.Promise;
import io.temporal.workflow.Workflow;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;

/** The case runtime inside a workflow. Everything here must stay deterministic. */
final class TemporalCaseRuntime extends BaseCaseRuntime {

    private final Services services = __SERVICES__;
    private final Notifications notifications = Workflow.newActivityStub(Notifications.class, options(Duration.ofMinutes(1)));

    private static ActivityOptions options(Duration startToClose) {
        return ActivityOptions.newBuilder().setStartToCloseTimeout(startToClose).build();
    }

    @Override
    public Services services() {
        return services;
    }

    @Override
    protected void awaitUntil(BooleanSupplier condition) {
        Workflow.await(condition::getAsBoolean);
    }

    @Override
    public void parallel(List<Runnable> branches) {
        List<Promise<Void>> running = new ArrayList<>();
        for (Runnable branch : branches) {
            running.add(Async.procedure(branch::run));
        }
        Promise.allOf(running).get();
    }

    @Override
    public SlaTimer startSla(Sla sla, String subject) {
        if (sla == null || sla.steps().isEmpty()) {
            return SlaTimer.NONE;
        }
        CancellationScope scope = Workflow.newCancellationScope(() -> {
            Async.procedure(() -> runTimers(sla, subject));
        });
        scope.run();
        return scope::cancel;
    }

    private void runTimers(Sla sla, String subject) {
        try {
            for (SlaStep step : sla.steps()) {
                Workflow.sleep(Duration.parse(step.after()));
                SlaEvent event = slaEvent(sla, step, subject);
                // A notification that is due is delivered even if the work completes while it is being sent.
                Workflow.newDetachedCancellationScope(() -> notifications.slaEvent(event)).run();
            }
        } catch (CanceledFailure e) {
            // The work completed: the remaining timers are dropped.
        }
    }
}
"""

APPLICATION: dict[str, str] = {}

APPLICATION["Connection"] = """
import io.temporal.client.WorkflowClient;
import io.temporal.client.WorkflowClientOptions;
import io.temporal.serviceclient.WorkflowServiceStubs;
import io.temporal.serviceclient.WorkflowServiceStubsOptions;

/** The Temporal server named by the environment. */
final class Connection {

    private Connection() {
    }

    static WorkflowServiceStubs service() {
        return WorkflowServiceStubs.newServiceStubs(WorkflowServiceStubsOptions.newBuilder()
                .setTarget(System.getenv().getOrDefault("TEMPORAL_ADDRESS", "127.0.0.1:7233")).build());
    }

    static WorkflowClient client(WorkflowServiceStubs service) {
        return WorkflowClient.newInstance(service, WorkflowClientOptions.newBuilder()
                .setNamespace(System.getenv().getOrDefault("TEMPORAL_NAMESPACE", "default")).build());
    }
}
"""

APPLICATION["Main"] = """
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import io.temporal.serviceclient.WorkflowServiceStubs;
import io.temporal.worker.WorkerFactory;

/** The worker: runs the case workflows and their activities until the process is stopped. */
public final class Main {

    private Main() {
    }

    public static void main(String[] args) {
        WorkflowServiceStubs service = Connection.service();
        WorkerFactory factory = WorkerFactory.newInstance(Connection.client(service));
        Workers.register(factory.newWorker(Workers.TASK_QUEUE), new ServiceStubs(), new NotificationStubs());
        factory.start();
        System.out.println("Worker polling task queue " + Workers.TASK_QUEUE);
    }
}
"""

APPLICATION["Starter"] = """
import __PKG__.cases.CaseCatalog;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.Forms;
import __PKG__.runtime.TaskCompletion;
import __PKG__.workflow.StartRequest;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.temporal.client.WorkflowClient;
import io.temporal.client.WorkflowOptions;
import io.temporal.client.WorkflowStub;
import io.temporal.serviceclient.WorkflowServiceStubs;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/** A command line client for starting cases and working on their tasks. */
public final class Starter {

    private static final String USAGE = String.join(System.lineSeparator(),
            "cases",
            "start <caseType> <creator> [name=value ...]",
            "state <workflowId>",
            "tasks <workflowId>",
            "form <formId>",
            "complete <workflowId> <taskId> <user> [name=value ...]");

    private static final ObjectMapper JSON = new ObjectMapper();

    private Starter() {
    }

    public static void main(String[] args) throws JsonProcessingException {
        String command = args.length > 0 ? args[0] : "";
        if ("cases".equals(command)) {
            CaseCatalog.all().forEach(c -> System.out.println(c.type() + "  " + c.name()));
        } else if ("form".equals(command) && args.length == 2) {
            System.out.println(Forms.json(args[1]));
        } else if ("start".equals(command) && args.length >= 3) {
            run(client -> {
                WorkflowStub stub = client.newUntypedWorkflowStub(Workers.workflowType(args[1]), WorkflowOptions.newBuilder()
                        .setTaskQueue(Workers.TASK_QUEUE).setWorkflowId(args[1] + "-" + UUID.randomUUID()).build());
                System.out.println(stub.start(new StartRequest(args[2], values(args, 3))).getWorkflowId());
            });
        } else if (("state".equals(command) || "tasks".equals(command)) && args.length == 2) {
            run(client -> {
                CaseState state = client.newUntypedWorkflowStub(args[1]).query("caseState", CaseState.class);
                print("state".equals(command) ? state : state.pendingTasks());
            });
        } else if ("complete".equals(command) && args.length >= 4) {
            run(client -> client.newUntypedWorkflowStub(args[1])
                    .update("submitTask", Void.class, new TaskCompletion(args[2], args[3], values(args, 4))));
        } else {
            System.out.println(USAGE);
        }
    }

    private interface Command {
        void run(WorkflowClient client) throws JsonProcessingException;
    }

    private static void run(Command command) throws JsonProcessingException {
        WorkflowServiceStubs service = Connection.service();
        try {
            command.run(Connection.client(service));
        } finally {
            service.shutdown();
        }
    }

    private static void print(Object value) throws JsonProcessingException {
        System.out.println(JSON.writerWithDefaultPrettyPrinter().writeValueAsString(value));
    }

    private static Map<String, Object> values(String[] args, int from) {
        Map<String, Object> values = new LinkedHashMap<>();
        for (int i = from; i < args.length; i++) {
            int equals = args[i].indexOf('=');
            if (equals < 1) {
                throw new IllegalArgumentException("Expected name=value, not " + args[i]);
            }
            String text = args[i].substring(equals + 1);
            Object value;
            try {
                value = JSON.readerFor(Object.class).with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                        .readValue(text);
            } catch (JsonProcessingException e) {
                value = text;
            }
            values.put(args[i].substring(0, equals), value);
        }
        return values;
    }
}
"""

HARNESS = """
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.runtime.CaseState;
import __PKG__.runtime.SlaEvent;
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import __PKG__.workflow.StartRequest;
import io.temporal.client.WorkflowOptions;
import io.temporal.client.WorkflowStub;
import io.temporal.testing.TestWorkflowEnvironment;
import io.temporal.worker.Worker;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

/** An in-memory Temporal server with this application's worker, recording the service level notifications. */
final class TemporalHarness implements AutoCloseable {

    final TestWorkflowEnvironment environment = TestWorkflowEnvironment.newInstance();
    private final List<String> events = new CopyOnWriteArrayList<>();
    private int started;

    TemporalHarness() {
        Worker worker = environment.newWorker(Workers.TASK_QUEUE);
        Workers.register(worker, new ServiceStubs(), new NotificationStubs() {
            @Override
            public void slaEvent(SlaEvent event) {
                events.add(event.scope() + "|" + event.subject() + "|" + event.event());
            }
        });
        environment.start();
    }

    /** The service level notifications sent so far, as {@code scope|subject|event}. */
    List<String> events() {
        return events;
    }

    WorkflowStub start(String caseType, Map<String, Object> input) {
        WorkflowStub stub = environment.getWorkflowClient().newUntypedWorkflowStub(Workers.workflowType(caseType),
                WorkflowOptions.newBuilder().setTaskQueue(Workers.TASK_QUEUE).setWorkflowId(caseType + "-" + (++started)).build());
        stub.start(new StartRequest("creator", input));
        return stub;
    }

    /** The case once it has ended, or waits for a task other than the one just completed. */
    CaseState settle(WorkflowStub stub, String completedTask) {
        CaseState state = null;
        for (int i = 0; i < 600; i++) {
            state = stub.query("caseState", CaseState.class);
            if (state.completed() || (!state.pendingTasks().isEmpty()
                    && state.pendingTasks().stream().noneMatch(t -> t.id().equals(completedTask)))) {
                return state;
            }
            environment.sleep(Duration.ofMillis(100));
        }
        assertTrue(false, "The case neither waits for a task nor ends: " + state);
        return state;
    }

    @Override
    public void close() {
        environment.close();
    }
}
"""

LIFECYCLE_TEST = """
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.cases.CaseCatalog;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.Forms;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskAction;
import __PKG__.runtime.TaskCompletion;
import io.temporal.client.WorkflowStub;
import io.temporal.testing.WorkflowReplayer;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Starts every case, completes its tasks until it ends and replays its history. */
class CaseLifecycleTest {
__TESTS__
    private void runToEnd(String type, Map<String, Object> input) throws Exception {
        try (TemporalHarness temporal = new TemporalHarness()) {
            TestAnswers answers = new TestAnswers();
            WorkflowStub stub = temporal.start(type, input);
            CaseState state = temporal.settle(stub, null);
            if (!state.completed()) {
                assertThrows(RuntimeException.class,
                        () -> stub.update("submitTask", Void.class, new TaskCompletion("no-such-task", "tester", null)));
            }
            for (int step = 0; !state.completed(); step++) {
                assertTrue(step < TestAnswers.MAX_STEPS, "The case does not end: " + state);
                HumanTask task = state.pendingTasks().get(0);
                assertTrue(Forms.json(task.form()).contains("components"));
                for (TaskAction action : task.actions()) {
                    assertTrue(Forms.json(action.form()).contains("components"));
                }
                if (task.outcomeVariable() != null) {
                    assertThrows(RuntimeException.class,
                            () -> stub.update("submitTask", Void.class, new TaskCompletion(task.id(), "tester", null)));
                }
                if (step == 0) {
                    stub.signal("completeTask", answers.complete(task));
                } else {
                    stub.update("submitTask", Void.class, answers.complete(task));
                }
                state = temporal.settle(stub, task.id());
            }
            TestAnswers.assertEnded(stub.getResult(CaseState.class));
            WorkflowReplayer.replayWorkflowExecution(
                    temporal.environment.getWorkflowClient().fetchHistory(stub.getExecution().getWorkflowId()),
                    Workers.implementation(type));
        }
    }
}
"""

SLA_TEST = """
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.cases.CaseCatalog;
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.HumanTask;
import io.temporal.client.WorkflowStub;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Service level timers fire (in skipped time) while work is open and stop when it is done. */
class SlaTimerTest {

    /** Longer than any service level of the application. */
    private static final Duration LONG = Duration.ofSeconds(__LONG__L);

    @Test
    void timersFireWhileWorkIsOpenAndStopWhenItEnds() {
        for (CaseDefinition definition : CaseCatalog.all()) {
            for (Map<String, Object> input : List.of(Map.<String, Object>of(), TestAnswers.ruleFlags(definition.type()))) {
                try (TemporalHarness temporal = new TemporalHarness()) {
                    TestAnswers answers = new TestAnswers();
                    WorkflowStub stub = temporal.start(definition.type(), input);
                    CaseState state = temporal.settle(stub, null);
                    for (int step = 0; !state.completed(); step++) {
                        assertTrue(step < TestAnswers.MAX_STEPS, "The case does not end: " + state);
                        List<String> expected = TestAnswers.expectedSlaEvents(state);
                        temporal.environment.sleep(LONG);
                        assertTrue(temporal.events().containsAll(expected), "Expected " + expected + " in " + temporal.events());
                        HumanTask task = state.pendingTasks().get(0);
                        stub.update("submitTask", Void.class, answers.complete(task));
                        state = temporal.settle(stub, task.id());
                    }
                    TestAnswers.assertEnded(stub.getResult(CaseState.class));
                    int count = temporal.events().size();
                    temporal.environment.sleep(LONG);
                    assertEquals(count, temporal.events().size());
                }
            }
        }
    }

    @Test
    void aCaseTimerDoesNotFireEarly() {
        for (CaseDefinition definition : CaseCatalog.all()) {
            if (definition.sla() == null || Duration.parse(definition.sla().steps().get(0).after()).toSeconds() <= 120) {
                continue;
            }
            try (TemporalHarness temporal = new TemporalHarness()) {
                WorkflowStub stub = temporal.start(definition.type(), Map.of());
                if (temporal.settle(stub, null).completed()) {
                    continue;
                }
                String first = "case|" + definition.name() + "|" + definition.sla().steps().get(0).event();
                Duration wait = Duration.parse(definition.sla().steps().get(0).after());
                temporal.environment.sleep(wait.minusSeconds(120));
                assertTrue(!temporal.events().contains(first), "Fired early: " + temporal.events());
                temporal.environment.sleep(Duration.ofSeconds(180));
                assertTrue(temporal.events().contains(first), "Did not fire: " + temporal.events());
            }
        }
    }
}
"""
