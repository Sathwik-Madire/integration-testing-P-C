# API layer templates: controllers, models, global exception handler

## Contents

- [UserTaskController.java — list tasks, fetch variables, complete task](#usertaskcontrollerjava--list-tasks-fetch-variables-complete-task)
- [ProcessController.java — start process, list instances](#processcontrollerjava--start-process-list-instances)
- [model/CompleteTaskRequest.java](#modelcompletetaskrequestjava)
- [model/StartProcessRequest.java](#modelstartprocessrequestjava)
- [GlobalExceptionHandler.java — return safe, readable errors to React](#globalexceptionhandlerjava--return-safe-readable-errors-to-react)


### `UserTaskController.java` — list tasks, fetch variables, complete task

```java
package <project-name>.api;

import <project-name>.api.model.CompleteTaskRequest;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.validation.Valid;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

import java.util.HashMap;
import java.util.Map;

@RestController
@RequestMapping("/api/tasks")
public class UserTaskController {

    private final WebClient camunda;
    private final ObjectMapper mapper;

    public UserTaskController(WebClient camundaRestClient, ObjectMapper objectMapper) {
        this.camunda = camundaRestClient;
        this.mapper = objectMapper;
    }

    /**
     * GET /api/tasks
     * GET /api/tasks?processDefinitionId=my-process
     * GET /api/tasks?processDefinitionId=my-process&processInstanceKey=123456
     * GET /api/tasks?processInstanceKey=123456
     *
     * Supports filtering by processDefinitionId AND/OR processInstanceKey.
     * Use processInstanceKey to show only tasks for a specific running instance
     * (e.g. after starting a process, filter the task list to that instance only).
     *
     * Returns: { "items": [ { "userTaskKey", "name", "processDefinitionId", "processInstanceKey", "creationDate", ... } ] }
     */
    @GetMapping(produces = MediaType.APPLICATION_JSON_VALUE)
    public Mono<String> listTasks(
            @RequestParam(required = false) String processDefinitionId,
            @RequestParam(required = false) Long processInstanceKey) {

        Map<String, Object> filter = new HashMap<>();
        // Always filter to CREATED state — excludes completed and cancelled tasks
        filter.put("state", "CREATED");
        if (processDefinitionId != null && !processDefinitionId.isBlank()) {
            filter.put("processDefinitionId", processDefinitionId);
        }
        if (processInstanceKey != null) {
            filter.put("processInstanceKey", processInstanceKey);
        }

        Map<String, Object> body = Map.of("filter", filter);

        return camunda.post()
            .uri("/user-tasks/search")
            .contentType(MediaType.APPLICATION_JSON)
            .bodyValue(body)
            .retrieve()
            .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
            .bodyToMono(String.class);
    }

    /**
     * GET /api/tasks/{taskKey}/variables
     *
     * THREE-STEP pattern — all three steps are mandatory for read-only fields to populate:
     *
     * Step 1: Look up the task by userTaskKey to get processInstanceKey.
     *   WHY: scopeKey in /variables/search must be processInstanceKey, NOT userTaskKey.
     *        Process variables are scoped to the process instance. Using userTaskKey as
     *        scopeKey silently returns 0 results — this is the #1 cause of blank forms.
     *
     * Step 2: Fetch process variables using scopeKey = processInstanceKey.
     *   WHY: This returns all variables set by job workers during execution.
     *
     * Step 3: Enrich with the DB entity.
     *   WHY: Camunda's variable store only holds what workers explicitly returned.
     *        Fields saved to PostgreSQL (memberName, description, planId, etc.) are
     *        NEVER automatically mirrored to Camunda. Without enrichment, every form
     *        reads-only field that comes from the DB will be blank.
     *   HOW: Use processInstanceKey (or an entity-ID variable like caseId) to look up
     *        the DB record; merge its fields with putIfAbsent so Camunda variables win
     *        on conflicts.
     */
    @GetMapping(value = "/{taskKey}/variables", produces = MediaType.APPLICATION_JSON_VALUE)
    public Mono<Map<String, Object>> getTaskVariables(@PathVariable String taskKey) {
        // Step 1: get task → extract processInstanceKey
        return camunda.post()
            .uri("/user-tasks/search")
            .contentType(MediaType.APPLICATION_JSON)
            .bodyValue(Map.of("filter", Map.of("userTaskKey", taskKey)))
            .retrieve()
            .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
            .bodyToMono(JsonNode.class)
            .flatMap(taskResponse -> {
                JsonNode items = taskResponse.path("items");
                String scopeKey = (items.isArray() && items.size() > 0)
                    ? items.get(0).path("processInstanceKey").asText(taskKey)
                    : taskKey;

                // Step 2: fetch variables by processInstanceKey scope
                return camunda.post()
                    .uri("/variables/search")
                    .contentType(MediaType.APPLICATION_JSON)
                    .bodyValue(Map.of("filter", Map.of("scopeKey", scopeKey)))
                    .retrieve()
                    .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
                    .bodyToMono(JsonNode.class)
                    .map(root -> {
                        Map<String, Object> vars = new HashMap<>();
                        JsonNode varItems = root.path("items");
                        if (varItems.isArray()) {
                            for (JsonNode item : varItems) {
                                vars.put(item.path("name").asText(),
                                         deserializeValue(item.path("value").asText()));
                            }
                        }
                        return vars;
                    });
            })
            .flatMap(vars -> {
                // Step 3: enrich with DB entity
                // Replace <EntityRepository> and field mapping with the actual root entity
                // for this process. Use putIfAbsent so Camunda variables take precedence.
                String entityId = (String) vars.get("caseId"); // or processInstanceKey key
                if (entityId == null) return Mono.just(vars);

                return Mono.fromCallable(() -> {
                    // entityRepository.findByEntityId(entityId).ifPresent(e -> {
                    //     vars.putIfAbsent("memberName",   e.getMemberName());
                    //     vars.putIfAbsent("description",  e.getDescription());
                    //     vars.putIfAbsent("planId",       e.getPlanId());
                    //     ... add ALL fields the form displays as read-only
                    // });
                    return vars;
                }).onErrorReturn(vars); // return Camunda-only vars on DB failure
            });
    }

    /**
     * POST /api/tasks/{taskKey}/complete
     * Body: { "variables": { "decision": "approve", "comment": "Looks good" } }
     *
     * Two fixes always applied here:
     *
     * 1. Double-wrapping fix: React sends {"variables":{...}} as the full request body. The typed
     *    CompleteTaskRequest binds the "variables" key itself, so the map forwarded to Camunda is
     *    never wrapped twice ({"variables":{"variables":{...}}} would leave every variable unset).
     *    The body is validated (@Valid) before anything is sent to Camunda.
     *
     * 2. Claim-before-complete: a cluster that requires assignment (check `camunda-docs`) returns 403 when completing a
     *    task that has candidateGroups but is not yet assigned. Claim the task first with assignee="system",
     *    then complete. Claim errors are suppressed: the task may already be assigned or
     *    may have no candidateGroups restriction.
     */
    @PostMapping(value = "/{taskKey}/complete", consumes = MediaType.APPLICATION_JSON_VALUE)
    public Mono<String> completeTask(
            @PathVariable long taskKey,
            @Valid @RequestBody(required = false) CompleteTaskRequest requestBody) {

        // Fix 1: the record holds the inner variables map already
        Map<String, Object> actualVars = requestBody == null || requestBody.variables() == null
            ? Map.of() : requestBody.variables();
        final Map<String, Object> completionBody = Map.of("variables", actualVars);

        // Fix 2: claim first, then complete
        return camunda.post()
            .uri("/user-tasks/{key}/assignment", taskKey)
            .contentType(MediaType.APPLICATION_JSON)
            .bodyValue(Map.of("assignee", "system"))
            .retrieve()
            .bodyToMono(Void.class)
            .onErrorResume(e -> Mono.empty()) // ignore — task may already be assigned
            .then(
                camunda.post()
                    .uri("/user-tasks/{key}/completion", taskKey)
                    .contentType(MediaType.APPLICATION_JSON)
                    .bodyValue(completionBody)
                    .retrieve()
                    .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
                    .bodyToMono(String.class)
                    .defaultIfEmpty("{\"status\":\"completed\"}")
            );
    }

    /** Unwrap Camunda v2 double-serialized variable values. */
    private Object deserializeValue(String raw) {
        if (raw == null) return null;
        try {
            return mapper.readValue(raw, Object.class);
        } catch (Exception e) {
            return raw; // return as-is if it's already a plain string
        }
    }
}
```

---

### `ProcessController.java` — start process, list instances

```java
package <project-name>.api;

import <project-name>.api.model.StartProcessRequest;
import jakarta.validation.Valid;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

import java.util.Map;

@RestController
@RequestMapping("/api/process")
public class ProcessController {

    private final WebClient camunda;

    public ProcessController(WebClient camundaRestClient) {
        this.camunda = camundaRestClient;
    }

    /**
     * POST /api/process/start
     * Body: { "processDefinitionId": "my-process", "variables": { "applicantName": "Alice" } }
     *
     * Returns the full process instance object from Camunda (includes processInstanceKey).
     */
    @PostMapping(value = "/start",
                 consumes = MediaType.APPLICATION_JSON_VALUE,
                 produces = MediaType.APPLICATION_JSON_VALUE)
    public Mono<String> startProcess(@Valid @RequestBody StartProcessRequest req) {
        return camunda.post()
            .uri("/process-instances")
            .contentType(MediaType.APPLICATION_JSON)
            .bodyValue(Map.of(
                "processDefinitionId", req.processDefinitionId(),
                "variables", req.variables()
            ))
            .retrieve()
            .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
            .bodyToMono(String.class);
    }

    /**
     * GET /api/process/instances?processDefinitionId=my-process
     *
     * Returns active process instances for monitoring on the React dashboard.
     */
    @GetMapping(value = "/instances", produces = MediaType.APPLICATION_JSON_VALUE)
    public Mono<String> listInstances(
            @RequestParam(required = false) String processDefinitionId) {

        var body = processDefinitionId != null
            ? Map.of("filter", Map.of("processDefinitionId", processDefinitionId))
            : Map.of();

        return camunda.post()
            .uri("/process-instances/search")
            .contentType(MediaType.APPLICATION_JSON)
            .bodyValue(body)
            .retrieve()
            .onStatus(status -> !status.is2xxSuccessful(), ApiErrorHandler::extractError)
            .bodyToMono(String.class);
    }
}
```

---

### `model/CompleteTaskRequest.java`

```java
package <project-name>.api.model;

import jakarta.validation.constraints.Size;

import java.util.Map;

/** At most 100 variables per completion; add constraints per key when the approved form fixes the names and types. */
public record CompleteTaskRequest(@Size(max = 100) Map<String, Object> variables) {}
```

### `model/StartProcessRequest.java`

```java
package <project-name>.api.model;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import java.util.Map;

/** The process id is the BPMN process id: letters, digits, dot, dash and underscore only. */
public record StartProcessRequest(
        @NotBlank @Size(max = 200) @Pattern(regexp = "[A-Za-z0-9._-]+") String processDefinitionId,
        @Size(max = 100) Map<String, Object> variables) {}
```

---

### `GlobalExceptionHandler.java` — return safe, readable errors to React

The caller gets a fixed plain message and a correlation id, never the exception text or the engine's response body. The details go to the server log under the same id.

```java
package <project-name>.api;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import java.util.UUID;

@RestControllerAdvice
public class GlobalExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ProblemDetail handleInvalid(MethodArgumentNotValidException ex) {
        return problem(HttpStatus.BAD_REQUEST, "The request is not valid.", ex);
    }

    @ExceptionHandler(UpstreamException.class)
    public ProblemDetail handleUpstream(UpstreamException ex) {
        return problem(HttpStatus.BAD_GATEWAY, "The process engine could not complete the request.", ex);
    }

    @ExceptionHandler(RuntimeException.class)
    public ProblemDetail handleRuntime(RuntimeException ex) {
        return problem(HttpStatus.INTERNAL_SERVER_ERROR, "Something went wrong.", ex);
    }

    private ProblemDetail problem(HttpStatus status, String message, Exception ex) {
        String correlationId = UUID.randomUUID().toString();
        log.warn("Request failed [{}]", correlationId, ex);
        ProblemDetail detail = ProblemDetail.forStatusAndDetail(status, message);
        detail.setProperty("correlationId", correlationId);
        return detail;
    }
}
```

---
