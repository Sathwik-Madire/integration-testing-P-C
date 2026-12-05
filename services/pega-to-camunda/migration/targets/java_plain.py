"""The ``java`` target: a plain Java (no framework) Maven project that runs the cases itself, with a REST API on the JDK's HTTP server.

The shared flow and case code (see ``javacode``) runs on virtual threads: one per case, one more per parallel process. A lock per
case lets only one of them run at a time, and an API call returns once every branch of the case waits for a person again.
"""

from __future__ import annotations

from pathlib import Path

from .common import write
from .javacode import JACKSON_VERSION, JUNIT_VERSION, JavaProject


def generate(model: dict, root: Path, target: str = "java") -> None:
    project = JavaProject(model, Path(root))
    project.write_shared(activities=False)
    for (package, name), body in MAIN.items():
        project.java(package, name, body)
    project.write_test_support()
    project.java("", "CaseLifecycleTest", _lifecycle_test(project), test=True)
    project.java("", "ApiServerTest", API_TEST, test=True)
    if project.has_sla:
        project.java("", "ManualScheduler", MANUAL_SCHEDULER, test=True)
        project.java("", "SlaTimerTest", SLA_TEST, test=True)
    project.pom(f"{project.slug}-java",
                [("com.fasterxml.jackson.core", "jackson-databind", JACKSON_VERSION, None),
                 ("org.junit.jupiter", "junit-jupiter", JUNIT_VERSION, "test")], "Main")
    write(project.root, "README.md", _readme(project))


def _lifecycle_test(project: JavaProject) -> str:
    methods = project.case_tests("""
    @Test
    void {method}() {
        runToEnd({type}, {input});
    }
""") or """
    @Test
    void thereIsNoCaseType() {
        assertTrue(CaseCatalog.all().isEmpty());
    }
"""
    return LIFECYCLE_TEST.replace("__TESTS__", methods)


def _readme(project: JavaProject) -> str:
    first = project.model["cases"][0]["key"] if project.model["cases"] else "CaseType"
    return f"""# {project.app} on plain Java

Generated from a Pega application. Java 21 or later and Maven; one library (Jackson, for JSON).

## Build, test, run

```
mvn test
mvn compile exec:java                       # REST API on http://127.0.0.1:8080
mvn compile exec:java -Dexec.args=9090      # another port (or set PORT)
```

## REST API

| Request | Does |
|---|---|
| `GET /api/case-types` | the case types |
| `POST /api/cases` `{{"caseType": "{first}", "creator": "alice", "variables": {{}}}}` | starts a case, returns its state |
| `GET /api/cases`, `GET /api/cases/{{caseId}}` | case state: status, stage, variables, pending tasks |
| `GET /api/tasks?assignee=alice` or `?group=queue` | pending tasks |
| `GET /api/forms/{{formId}}` | the task's form (form-js JSON) |
| `POST /api/cases/{{caseId}}/tasks/{{taskId}}/complete` `{{"user": "alice", "variables": {{}}}}` | completes a task |

POST requests need `Content-Type: application/json`.

```
curl -s -X POST http://127.0.0.1:8080/api/cases -H "Content-Type: application/json" -d "{{\\"caseType\\": \\"{first}\\", \\"creator\\": \\"alice\\"}}"
```

## Limits to remove before real use

* **State is kept in memory.** Cases, tasks and timers are lost when the process stops. Add persistence before relying on it.
* **No authentication or authorization.** The server listens on the loopback address only; assignee and queue are not enforced.
* One process only: there is no clustering.
* A service stub that throws ends its case with an error (see `error` in the case state); there are no retries.

{project.readme_behaviour()}"""


MAIN: dict[tuple[str, str], str] = {}

MAIN[("engine", "SlaScheduler")] = """
import __PKG__.runtime.SlaTimer;
import java.time.Duration;

/** Runs an action later. Tests supply their own to move time. */
public interface SlaScheduler {

    SlaTimer schedule(Duration delay, Runnable action);
}
"""

MAIN[("engine", "CaseEngine")] = """
import __PKG__.cases.CaseCatalog;
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.TaskCompletion;
import __PKG__.services.Notifications;
import __PKG__.services.Services;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Starts cases, keeps them in memory and completes their tasks. */
public final class CaseEngine implements AutoCloseable {

    private final Services services;
    private final Notifications notifications;
    private final SlaScheduler scheduler;
    private final ScheduledExecutorService clock;
    private final Map<String, ThreadedCaseRuntime> cases = new LinkedHashMap<>();
    private int started;

    public CaseEngine(Services services, Notifications notifications) {
        ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1, Thread.ofPlatform().daemon().name("sla").factory());
        executor.setRemoveOnCancelPolicy(true);
        this.services = services;
        this.notifications = notifications;
        this.clock = executor;
        this.scheduler = (delay, action) -> {
            var scheduled = executor.schedule(() -> {
                Thread.startVirtualThread(action);
            }, delay.toMillis(), TimeUnit.MILLISECONDS);
            return () -> scheduled.cancel(false);
        };
    }

    public CaseEngine(Services services, Notifications notifications, SlaScheduler scheduler) {
        this.services = services;
        this.notifications = notifications;
        this.scheduler = scheduler;
        this.clock = null;
    }

    /** Starts a case and returns once it waits for a person or has ended. */
    public CaseState start(String caseType, String creator, Map<String, Object> variables) {
        CaseDefinition definition = CaseCatalog.require(caseType);
        ThreadedCaseRuntime runtime = new ThreadedCaseRuntime(services, notifications, scheduler);
        String id;
        synchronized (cases) {
            id = definition.type() + "-" + (++started);
            cases.put(id, runtime);
        }
        return runtime.start(id, definition, creator, variables);
    }

    public CaseState state(String caseId) {
        return require(caseId).read();
    }

    public List<CaseState> cases() {
        List<ThreadedCaseRuntime> all;
        synchronized (cases) {
            all = new ArrayList<>(cases.values());
        }
        return all.stream().map(ThreadedCaseRuntime::read).toList();
    }

    /** Completes a task and returns once the case waits again or has ended. */
    public CaseState complete(String caseId, TaskCompletion completion) {
        return require(caseId).complete(completion);
    }

    private ThreadedCaseRuntime require(String caseId) {
        synchronized (cases) {
            ThreadedCaseRuntime runtime = cases.get(caseId);
            if (runtime == null) {
                throw new NoSuchElementException("Unknown case " + caseId);
            }
            return runtime;
        }
    }

    @Override
    public void close() {
        synchronized (cases) {
            cases.values().forEach(ThreadedCaseRuntime::close);
        }
        if (clock != null) {
            clock.shutdownNow();
        }
    }
}
"""

MAIN[("engine", "ThreadedCaseRuntime")] = """
import __PKG__.runtime.BaseCaseRuntime;
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.Sla;
import __PKG__.runtime.SlaEvent;
import __PKG__.runtime.SlaTimer;
import __PKG__.runtime.TaskCompletion;
import __PKG__.services.Notifications;
import __PKG__.services.Services;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;

/**
 * One case on virtual threads. A branch holds the case lock while it runs and releases it while it waits, so the case's data is
 * only ever touched by one thread at a time.
 */
final class ThreadedCaseRuntime extends BaseCaseRuntime {

    private static final System.Logger LOG = System.getLogger(ThreadedCaseRuntime.class.getName());

    /** Ends a branch of a case that failed or was closed. */
    private static final class CaseStopped extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private final Services services;
    private final Notifications notifications;
    private final SlaScheduler scheduler;
    private final ReentrantLock lock = new ReentrantLock();
    private final Condition changed = lock.newCondition();
    private final List<BooleanSupplier> waiting = new ArrayList<>();
    private final List<Thread> threads = new ArrayList<>();
    private final List<Timers> timers = new ArrayList<>();
    private int running;
    private boolean stopped;

    ThreadedCaseRuntime(Services services, Notifications notifications, SlaScheduler scheduler) {
        this.services = services;
        this.notifications = notifications;
        this.scheduler = scheduler;
    }

    CaseState start(String id, CaseDefinition definition, String creator, Map<String, Object> variables) {
        lock.lock();
        try {
            fork(() -> execute(id, definition, creator, variables));
            awaitIdle();
            return state();
        } finally {
            lock.unlock();
        }
    }

    CaseState complete(TaskCompletion completion) {
        lock.lock();
        try {
            acceptCompletion(completion);
            changed.signalAll();
            awaitIdle();
            return state();
        } finally {
            lock.unlock();
        }
    }

    CaseState read() {
        lock.lock();
        try {
            return state();
        } finally {
            lock.unlock();
        }
    }

    void close() {
        lock.lock();
        try {
            stop();
        } finally {
            lock.unlock();
        }
    }

    @Override
    public Services services() {
        return services;
    }

    @Override
    public void parallel(List<Runnable> branches) {
        int[] open = {branches.size()};
        for (Runnable branch : branches) {
            fork(() -> {
                branch.run();
                open[0]--;
            });
        }
        awaitUntil(() -> open[0] == 0);
    }

    @Override
    protected void awaitUntil(BooleanSupplier condition) {
        waiting.add(condition);
        running--;
        changed.signalAll();
        try {
            while (!condition.getAsBoolean()) {
                if (stopped) {
                    throw new CaseStopped();
                }
                changed.await();
            }
        } catch (InterruptedException e) {
            throw new CaseStopped();
        } finally {
            waiting.remove(condition);
            running++;
        }
    }

    private void fork(Runnable body) {
        running++;
        threads.add(Thread.ofVirtual().start(() -> {
            lock.lock();
            try {
                if (!stopped) {
                    body.run();
                }
            } catch (CaseStopped e) {
                LOG.log(System.Logger.Level.DEBUG, "Branch stopped");
            } catch (RuntimeException | Error e) {
                LOG.log(System.Logger.Level.ERROR, "Case failed", e);
                failed(e.toString());
                stop();
            } finally {
                running--;
                changed.signalAll();
                lock.unlock();
            }
        }));
    }

    /** Waits until no branch can go on without a person. */
    private void awaitIdle() {
        while (running > 0 || (!stopped && waiting.stream().anyMatch(BooleanSupplier::getAsBoolean))) {
            changed.awaitUninterruptibly();
        }
    }

    private void stop() {
        stopped = true;
        new ArrayList<>(timers).forEach(Timers::cancel);
        threads.forEach(Thread::interrupt);
        changed.signalAll();
    }

    @Override
    public SlaTimer startSla(Sla sla, String subject) {
        if (sla == null || sla.steps().isEmpty()) {
            return SlaTimer.NONE;
        }
        Timers started = new Timers(sla, subject);
        timers.add(started);
        started.schedule(0);
        return started;
    }

    /** The timers of one service level, one step after the other. */
    private final class Timers implements SlaTimer {
        private final Sla sla;
        private final String subject;
        private SlaTimer next = SlaTimer.NONE;
        private boolean cancelled;

        private Timers(Sla sla, String subject) {
            this.sla = sla;
            this.subject = subject;
        }

        private void schedule(int index) {
            if (index >= sla.steps().size()) {
                timers.remove(this);
                return;
            }
            next = scheduler.schedule(Duration.parse(sla.steps().get(index).after()), () -> fire(index));
        }

        private void fire(int index) {
            lock.lock();
            try {
                if (cancelled) {
                    return;
                }
                SlaEvent event = slaEvent(sla, sla.steps().get(index), subject);
                try {
                    notifications.slaEvent(event);
                } catch (RuntimeException e) {
                    LOG.log(System.Logger.Level.ERROR, "Notification failed for " + event, e);
                }
                schedule(index + 1);
            } finally {
                lock.unlock();
            }
        }

        @Override
        public void cancel() {
            cancelled = true;
            next.cancel();
            timers.remove(this);
        }
    }
}
"""

MAIN[("api", "ApiServer")] = """
import __PKG__.cases.CaseCatalog;
import __PKG__.engine.CaseEngine;
import __PKG__.runtime.Forms;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskCompletion;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The REST API. It has no authentication, so it listens on the loopback address only. */
public final class ApiServer implements AutoCloseable {

    private record StartRequest(String caseType, String creator, Map<String, Object> variables) {
    }

    private record CompletionRequest(String user, Map<String, Object> variables) {
    }

    private record CaseType(String type, String name) {
    }

    private record OpenTask(String caseId, HumanTask task) {
    }

    private record Reply(int status, Object body) {
    }

    private static final System.Logger LOG = System.getLogger(ApiServer.class.getName());

    private final ObjectMapper json = new ObjectMapper();
    private final ExecutorService workers = Executors.newVirtualThreadPerTaskExecutor();
    private final CaseEngine engine;
    private final HttpServer server;

    /** Starts serving; port 0 picks a free port. */
    public ApiServer(CaseEngine engine, int port) throws IOException {
        this.engine = engine;
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), port), 0);
        server.createContext("/api", this::handle);
        server.setExecutor(workers);
        server.start();
    }

    public int port() {
        return server.getAddress().getPort();
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Reply reply;
            try {
                reply = route(exchange);
            } catch (NoSuchElementException e) {
                reply = error(404, e.getMessage());
            } catch (IllegalArgumentException e) {
                reply = error(400, e.getMessage());
            } catch (JsonProcessingException e) {
                reply = error(400, "The body is not the expected JSON: " + e.getOriginalMessage());
            } catch (RuntimeException e) {
                LOG.log(System.Logger.Level.ERROR, "Request failed", e);
                reply = error(500, "Internal error");
            }
            byte[] body = reply.body() instanceof String text ? text.getBytes(StandardCharsets.UTF_8) : json.writeValueAsBytes(reply.body());
            exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            exchange.sendResponseHeaders(reply.status(), body.length);
            exchange.getResponseBody().write(body);
        }
    }

    private Reply route(HttpExchange exchange) throws IOException {
        String method = exchange.getRequestMethod();
        List<String> path = Arrays.stream(exchange.getRequestURI().getPath().split("/")).filter(p -> !p.isEmpty()).toList();
        if (path.size() < 2 || !"api".equals(path.get(0))) {
            return error(404, "Not found");
        }
        boolean post = "POST".equals(method);
        if (post) {
            // Requiring JSON keeps web pages on other sites from posting to this unauthenticated API with a plain form.
            String type = exchange.getRequestHeaders().getFirst("Content-Type");
            if (type == null || !type.toLowerCase().startsWith("application/json")) {
                return error(415, "Content-Type must be application/json");
            }
        } else if (!"GET".equals(method)) {
            return error(405, "Method not allowed");
        }
        String resource = path.get(1);
        int size = path.size();
        if (!post && "case-types".equals(resource) && size == 2) {
            return ok(CaseCatalog.all().stream().map(c -> new CaseType(c.type(), c.name())).toList());
        }
        if (!post && "cases".equals(resource) && size == 2) {
            return ok(engine.cases());
        }
        if (post && "cases".equals(resource) && size == 2) {
            StartRequest request = read(exchange, StartRequest.class);
            return new Reply(201, engine.start(request.caseType(), request.creator(), request.variables()));
        }
        if (!post && "cases".equals(resource) && size == 3) {
            return ok(engine.state(path.get(2)));
        }
        if (!post && "tasks".equals(resource) && size == 2) {
            Map<String, String> query = query(exchange.getRequestURI().getRawQuery());
            return ok(engine.cases().stream()
                    .flatMap(c -> c.pendingTasks().stream().map(t -> new OpenTask(c.caseId(), t)))
                    .filter(t -> !query.containsKey("assignee") || query.get("assignee").equals(t.task().assignee()))
                    .filter(t -> !query.containsKey("group") || query.get("group").equals(t.task().candidateGroup()))
                    .toList());
        }
        if (!post && "forms".equals(resource) && size == 3) {
            return ok(Forms.json(path.get(2)));
        }
        if (post && "cases".equals(resource) && size == 6 && "tasks".equals(path.get(3)) && "complete".equals(path.get(5))) {
            CompletionRequest request = read(exchange, CompletionRequest.class);
            return ok(engine.complete(path.get(2), new TaskCompletion(path.get(4), request.user(), request.variables())));
        }
        return error(404, "Not found");
    }

    private <T> T read(HttpExchange exchange, Class<T> type) throws IOException {
        T value = json.readValue(exchange.getRequestBody(), type);
        if (value == null) {
            throw new IllegalArgumentException("A JSON object is required");
        }
        return value;
    }

    private static Map<String, String> query(String raw) {
        Map<String, String> values = new LinkedHashMap<>();
        for (String pair : raw == null ? new String[0] : raw.split("&")) {
            int equals = pair.indexOf('=');
            if (equals > 0) {
                values.put(URLDecoder.decode(pair.substring(0, equals), StandardCharsets.UTF_8),
                        URLDecoder.decode(pair.substring(equals + 1), StandardCharsets.UTF_8));
            }
        }
        return values;
    }

    private static Reply ok(Object body) {
        return new Reply(200, body);
    }

    private static Reply error(int status, String message) {
        return new Reply(status, Map.of("error", String.valueOf(message)));
    }

    @Override
    public void close() {
        server.stop(0);
        workers.shutdown();
    }
}
"""

MAIN[("", "Main")] = """
import __PKG__.api.ApiServer;
import __PKG__.engine.CaseEngine;
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import java.io.IOException;

/** Runs the application: {@code Main [port]}. */
public final class Main {

    private Main() {
    }

    public static void main(String[] args) throws IOException {
        int port = Integer.parseInt(args.length > 0 ? args[0] : System.getenv().getOrDefault("PORT", "8080"));
        ApiServer api = new ApiServer(new CaseEngine(new ServiceStubs(), new NotificationStubs()), port);
        System.out.println("Listening on http://127.0.0.1:" + api.port() + "/api/case-types");
    }
}
"""

LIFECYCLE_TEST = """
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.cases.CaseCatalog;
import __PKG__.engine.CaseEngine;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.Forms;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskAction;
import __PKG__.runtime.TaskCompletion;
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import java.util.Map;
import java.util.NoSuchElementException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** Starts every case and completes its tasks until it ends. */
class CaseLifecycleTest {

    private final CaseEngine engine = new CaseEngine(new ServiceStubs(), new NotificationStubs());

    @AfterEach
    void close() {
        engine.close();
    }
__TESTS__
    private void runToEnd(String type, Map<String, Object> input) {
        TestAnswers answers = new TestAnswers();
        CaseState state = engine.start(type, "creator", input);
        String id = state.caseId();
        assertThrows(NoSuchElementException.class, () -> engine.complete(id, new TaskCompletion("no-such-task", "tester", null)));
        for (int step = 0; !state.pendingTasks().isEmpty(); step++) {
            assertTrue(step < TestAnswers.MAX_STEPS, "The case does not end: " + state);
            HumanTask task = state.pendingTasks().get(0);
            assertTrue(Forms.json(task.form()).contains("components"));
            for (TaskAction action : task.actions()) {
                assertTrue(Forms.json(action.form()).contains("components"));
            }
            if (task.outcomeVariable() != null) {
                assertThrows(IllegalArgumentException.class, () -> engine.complete(id, new TaskCompletion(task.id(), "tester", null)));
            }
            state = engine.complete(id, answers.complete(task));
        }
        TestAnswers.assertEnded(state);
    }
}
"""

API_TEST = """
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.api.ApiServer;
import __PKG__.cases.CaseCatalog;
import __PKG__.engine.CaseEngine;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskCompletion;
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.LinkedHashMap;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Drives the REST API over HTTP. */
class ApiServerTest {

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient client = HttpClient.newHttpClient();
    private CaseEngine engine;
    private ApiServer api;

    @BeforeEach
    void start() throws IOException {
        engine = new CaseEngine(new ServiceStubs(), new NotificationStubs());
        api = new ApiServer(engine, 0);
    }

    @AfterEach
    void stop() {
        api.close();
        engine.close();
        client.close();
    }

    @Test
    void rejectsBadRequests() throws Exception {
        assertEquals(200, get("/api/case-types").statusCode());
        assertEquals(404, get("/api/cases/none").statusCode());
        assertEquals(404, get("/api/forms/none").statusCode());
        assertEquals(404, post("/api/cases", "{\\"caseType\\": \\"none\\"}").statusCode());
        assertEquals(400, post("/api/cases", "not json").statusCode());
        HttpRequest plain = HttpRequest.newBuilder(uri("/api/cases")).header("Content-Type", "text/plain")
                .POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        assertEquals(415, client.send(plain, HttpResponse.BodyHandlers.ofString()).statusCode());
    }

    @Test
    void runsACaseOverHttp() throws Exception {
        if (CaseCatalog.all().isEmpty()) {
            return;
        }
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("caseType", CaseCatalog.all().get(0).type());
        request.put("creator", "alice");
        HttpResponse<String> response = post("/api/cases", json.writeValueAsString(request));
        assertEquals(201, response.statusCode(), response.body());
        CaseState state = json.readValue(response.body(), CaseState.class);
        TestAnswers answers = new TestAnswers();
        for (int step = 0; !state.pendingTasks().isEmpty(); step++) {
            assertTrue(step < TestAnswers.MAX_STEPS, "The case does not end");
            HumanTask task = state.pendingTasks().get(0);
            JsonNode tasks = json.readTree(get("/api/tasks").body());
            assertEquals(state.pendingTasks().size(), tasks.size());
            assertEquals(200, get("/api/forms/" + task.form()).statusCode());
            TaskCompletion completion = answers.complete(task);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("user", completion.user());
            body.put("variables", completion.variables());
            response = post("/api/cases/" + state.caseId() + "/tasks/" + task.id() + "/complete", json.writeValueAsString(body));
            assertEquals(200, response.statusCode(), response.body());
            state = json.readValue(response.body(), CaseState.class);
        }
        TestAnswers.assertEnded(json.readValue(get("/api/cases/" + state.caseId()).body(), CaseState.class));
    }

    private URI uri(String path) {
        return URI.create("http://127.0.0.1:" + api.port() + path);
    }

    private HttpResponse<String> get(String path) throws Exception {
        return client.send(HttpRequest.newBuilder(uri(path)).GET().build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> post(String path, String body) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(uri(path)).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        return client.send(request, HttpResponse.BodyHandlers.ofString());
    }
}
"""

MANUAL_SCHEDULER = """
import __PKG__.engine.SlaScheduler;
import __PKG__.runtime.SlaTimer;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/** Time that only moves when a test says so. */
final class ManualScheduler implements SlaScheduler {

    private static final class Entry {
        private final Duration due;
        private final Runnable action;

        private Entry(Duration due, Runnable action) {
            this.due = due;
            this.action = action;
        }
    }

    private final List<Entry> entries = new ArrayList<>();
    private Duration now = Duration.ZERO;

    @Override
    public synchronized SlaTimer schedule(Duration delay, Runnable action) {
        Entry entry = new Entry(now.plus(delay), action);
        entries.add(entry);
        return () -> remove(entry);
    }

    private synchronized void remove(Entry entry) {
        entries.remove(entry);
    }

    synchronized int waiting() {
        return entries.size();
    }

    void advance(Duration by) {
        Duration target;
        synchronized (this) {
            target = now.plus(by);
        }
        while (true) {
            Entry next;
            synchronized (this) {
                next = entries.stream().filter(e -> e.due.compareTo(target) <= 0)
                        .min(Comparator.comparing((Entry e) -> e.due)).orElse(null);
                if (next == null) {
                    now = target;
                    return;
                }
                entries.remove(next);
                now = next.due;
            }
            next.action.run();
        }
    }
}
"""

SLA_TEST = """
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.cases.CaseCatalog;
import __PKG__.engine.CaseEngine;
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.SlaEvent;
import __PKG__.services.NotificationStubs;
import __PKG__.services.ServiceStubs;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Service level timers fire while work is open and stop when it is done. */
class SlaTimerTest {

    private static final Duration LONG = Duration.ofDays(3650);

    private final List<String> events = new ArrayList<>();
    private final ManualScheduler clock = new ManualScheduler();

    private CaseEngine engine() {
        return new CaseEngine(new ServiceStubs(), new NotificationStubs() {
            @Override
            public void slaEvent(SlaEvent event) {
                events.add(event.scope() + "|" + event.subject() + "|" + event.event());
            }
        }, clock);
    }

    @Test
    void timersFireWhileWorkIsOpenAndStopWhenItEnds() {
        for (CaseDefinition definition : CaseCatalog.all()) {
            for (Map<String, Object> input : List.of(Map.<String, Object>of(), TestAnswers.ruleFlags(definition.type()))) {
                events.clear();
                try (CaseEngine engine = engine()) {
                    TestAnswers answers = new TestAnswers();
                    CaseState state = engine.start(definition.type(), "creator", input);
                    for (int step = 0; !state.pendingTasks().isEmpty(); step++) {
                        assertTrue(step < TestAnswers.MAX_STEPS, "The case does not end: " + state);
                        List<String> expected = TestAnswers.expectedSlaEvents(state);
                        clock.advance(LONG);
                        assertTrue(events.containsAll(expected), "Expected " + expected + " in " + events);
                        state = engine.complete(state.caseId(), answers.complete(state.pendingTasks().get(0)));
                    }
                    TestAnswers.assertEnded(state);
                    assertEquals(0, clock.waiting(), "Timers left running");
                    int count = events.size();
                    clock.advance(LONG);
                    assertEquals(count, events.size());
                }
            }
        }
    }

    @Test
    void aCaseTimerDoesNotFireEarly() {
        for (CaseDefinition definition : CaseCatalog.all()) {
            if (definition.sla() == null || Duration.parse(definition.sla().steps().get(0).after()).toSeconds() <= 60) {
                continue;
            }
            events.clear();
            try (CaseEngine engine = engine()) {
                if (engine.start(definition.type(), "creator", Map.of()).pendingTasks().isEmpty()) {
                    continue;
                }
                String first = "case|" + definition.name() + "|" + definition.sla().steps().get(0).event();
                Duration wait = Duration.parse(definition.sla().steps().get(0).after());
                clock.advance(wait.minusSeconds(60));
                assertTrue(!events.contains(first), "Fired early: " + events);
                clock.advance(Duration.ofSeconds(60));
                assertTrue(events.contains(first), "Did not fire: " + events);
            }
        }
    }
}
"""
