package com.acme.loan.web;

import java.util.Date;
import java.util.List;
import java.util.Map;
import org.camunda.bpm.engine.RuntimeService;
import org.camunda.bpm.engine.TaskService;
import org.camunda.bpm.engine.runtime.MessageCorrelationResult;
import org.camunda.bpm.engine.runtime.ProcessInstance;
import org.camunda.bpm.engine.task.Task;
import org.camunda.bpm.engine.variable.VariableMap;
import org.camunda.bpm.engine.variable.Variables;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** REST facade over the Camunda 7 Java API for the loan origination process. */
@RestController
@RequestMapping("/api/loans")
public class LoanController {

  static final String PROCESS_KEY = "loan-origination";
  static final String MESSAGE_DOCUMENTS_RECEIVED = "DocumentsReceived";

  private final RuntimeService runtimeService;
  private final TaskService taskService;

  public LoanController(RuntimeService runtimeService, TaskService taskService) {
    this.runtimeService = runtimeService;
    this.taskService = taskService;
  }

  public record LoanRequest(
      String businessKey,
      String applicantName,
      String applicantEmail,
      Long loanAmount,
      Long termMonths,
      String employmentType) {}

  public record TaskDto(
      String id,
      String name,
      String taskDefinitionKey,
      String assignee,
      String processInstanceId,
      String formKey,
      Date created) {

    static TaskDto of(Task task) {
      return new TaskDto(task.getId(), task.getName(), task.getTaskDefinitionKey(),
          task.getAssignee(), task.getProcessInstanceId(), task.getFormKey(),
          task.getCreateTime());
    }
  }

  /** Starts a loan application; the business key is the application number. */
  @PostMapping
  public ResponseEntity<Map<String, String>> startLoan(@RequestBody LoanRequest request) {
    VariableMap variables = Variables.createVariables()
        .putValue("applicantName", request.applicantName())
        .putValue("applicantEmail", request.applicantEmail())
        .putValue("loanAmount", request.loanAmount())
        .putValue("termMonths", request.termMonths() == null ? 36L : request.termMonths())
        .putValue("employmentType", request.employmentType())
        .putValue("termsAccepted", true);

    ProcessInstance instance =
        runtimeService.startProcessInstanceByKey(PROCESS_KEY, request.businessKey(), variables);

    return ResponseEntity.ok(Map.of(
        "processInstanceId", instance.getId(),
        "businessKey", instance.getBusinessKey()));
  }

  /** Called by the document upload portal once all documents are present. */
  @PostMapping("/{businessKey}/documents")
  public ResponseEntity<Map<String, String>> documentsReceived(
      @PathVariable String businessKey,
      @RequestParam(defaultValue = "0") int documentCount) {
    MessageCorrelationResult result = runtimeService
        .createMessageCorrelation(MESSAGE_DOCUMENTS_RECEIVED)
        .processInstanceBusinessKey(businessKey)
        .setVariable("documentCount", documentCount)
        .setVariable("documentsReceivedAt", new Date())
        .correlateWithResult();
    return ResponseEntity.ok(Map.of(
        "processInstanceId", result.getExecution().getProcessInstanceId()));
  }

  /** Fire-and-forget correlation used by the legacy batch import. */
  @PostMapping("/{businessKey}/documents/legacy")
  public ResponseEntity<Void> documentsReceivedLegacy(@PathVariable String businessKey) {
    runtimeService.createMessageCorrelation(MESSAGE_DOCUMENTS_RECEIVED)
        .processInstanceBusinessKey(businessKey)
        .correlate();
    return ResponseEntity.accepted().build();
  }

  /** Open review tasks for a candidate group (default: loan officers). */
  @GetMapping("/tasks")
  public List<TaskDto> openReviewTasks(
      @RequestParam(defaultValue = "loan-officers") String group) {
    return taskService.createTaskQuery()
        .processDefinitionKey(PROCESS_KEY)
        .taskCandidateGroup(group)
        .active()
        .initializeFormKeys()
        .orderByTaskCreateTime().desc()
        .list()
        .stream()
        .map(TaskDto::of)
        .toList();
  }

  /** Tasks of one application, looked up by business key. */
  @GetMapping("/{businessKey}/tasks")
  public List<TaskDto> tasksOfLoan(@PathVariable String businessKey) {
    return taskService.createTaskQuery()
        .processInstanceBusinessKey(businessKey)
        .initializeFormKeys()
        .list()
        .stream()
        .map(TaskDto::of)
        .toList();
  }

  @PostMapping("/tasks/{taskId}/claim")
  public ResponseEntity<Void> claim(@PathVariable String taskId, @RequestParam String userId) {
    taskService.claim(taskId, userId);
    return ResponseEntity.noContent().build();
  }

  /** Completes the review task, e.g. with {@code {"approved": true, "offeredRate": 4.9}}. */
  @PostMapping("/tasks/{taskId}/complete")
  public ResponseEntity<Void> complete(
      @PathVariable String taskId, @RequestBody Map<String, Object> variables) {
    taskService.complete(taskId, variables);
    return ResponseEntity.noContent().build();
  }
}
