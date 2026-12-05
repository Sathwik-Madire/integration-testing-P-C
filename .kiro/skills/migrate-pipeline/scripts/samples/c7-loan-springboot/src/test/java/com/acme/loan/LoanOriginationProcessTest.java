package com.acme.loan;

import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.assertThat;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.complete;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.execute;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.externalTask;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.init;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.job;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.runtimeService;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.task;
import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.withVariables;
import static org.camunda.community.mockito.DelegateExpressions.registerJavaDelegateMock;
import static org.camunda.community.mockito.DelegateExpressions.verifyJavaDelegateMock;
import static org.mockito.Mockito.times;

import java.util.Map;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.camunda.bpm.engine.runtime.ProcessInstance;
import org.camunda.bpm.engine.test.Deployment;
import org.camunda.bpm.engine.test.junit5.ProcessEngineExtension;
import org.camunda.bpm.engine.test.mock.Mocks;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

@Deployment(resources = {"loan-origination.bpmn", "loan-risk.dmn"})
class LoanOriginationProcessTest {

  private static final String PROCESS_KEY = "loan-origination";

  @RegisterExtension
  static ProcessEngineExtension extension = ProcessEngineExtension.builder()
      .configurationResource("camunda.cfg.xml")
      .build();

  @BeforeEach
  void setUp() {
    init(extension.getProcessEngine());
  }

  @AfterEach
  void tearDown() {
    Mocks.reset();
  }

  private static Map<String, Object> application(String name, long amount) {
    return withVariables(
        "applicantName", name,
        "applicantEmail", "ada@example.com",
        "loanAmount", amount,
        "termMonths", 36L,
        "employmentType", "EMPLOYED");
  }

  private static void registerCreditScore(int score) {
    Mocks.register("creditScoreDelegate", (JavaDelegate) execution -> {
      execution.setVariable("creditScore", score);
      execution.setVariable("reviewSla", "PT72H");
    });
  }

  @Test
  void approvedLoanWaitsForDocumentsAndCompletes() {
    registerCreditScore(720);

    ProcessInstance pi = runtimeService()
        .startProcessInstanceByKey(PROCESS_KEY, "LOAN-1001", application("Ada Lovelace", 25_000L));

    // asyncBefore on the credit score task
    assertThat(pi).isStarted().isWaitingAt("Task_CreditScore");
    execute(job());

    assertThat(pi).isWaitingAt("Task_FraudCheck")
        .externalTask().hasTopicName("fraud-check");
    complete(externalTask(), withVariables("fraudSuspected", false));

    // DMN: score 720, 25k, no fraud -> LOW, but amount > 10k -> manual review
    assertThat(pi).hasPassed("Task_EvaluateRisk", "End_RiskAssessed")
        .isWaitingAt("Task_ReviewLoan");
    assertThat(task())
        .hasCandidateGroup("loan-officers")
        .hasFormKey("embedded:app:forms/review-loan.html");

    complete(task(), withVariables("approved", true, "offeredRate", 4.5));
    assertThat(pi).variables()
        .containsEntry("reviewOutcome", "APPROVED");
    assertThat(pi).isWaitingAt("Event_DocumentsReceived");

    runtimeService().createMessageCorrelation("DocumentsReceived")
        .processInstanceBusinessKey("LOAN-1001")
        .correlate();

    assertThat(pi)
        .hasPassed("Task_NotifyApproved", "End_LoanApproved")
        .isEnded();
  }

  @Test
  void smallLowRiskLoanSkipsReview() {
    registerCreditScore(780);

    ProcessInstance pi = runtimeService()
        .startProcessInstanceByKey(PROCESS_KEY, "LOAN-1002", application("Grace Hopper", 8_000L));
    execute(job());
    complete(externalTask(), withVariables("fraudSuspected", false));

    assertThat(pi).hasNotPassed("Task_ReviewLoan").isWaitingAt("Event_DocumentsReceived");
  }

  @Test
  void reviewTimesOut() {
    registerCreditScore(650);

    ProcessInstance pi = runtimeService()
        .startProcessInstanceByKey(PROCESS_KEY, "LOAN-1003", application("Alan Turing", 30_000L));
    execute(job());
    complete(externalTask(), withVariables("fraudSuspected", false));
    assertThat(pi).isWaitingAt("Task_ReviewLoan");

    // the only job left is the boundary timer ${reviewSla}
    execute(job());

    assertThat(pi).hasPassed("Event_ReviewTimeout", "End_ReviewExpired").isEnded();
  }

  @Test
  void fraudSuspicionRejectsViaErrorEndEvent() {
    registerCreditScore(720);

    ProcessInstance pi = runtimeService()
        .startProcessInstanceByKey(PROCESS_KEY, "LOAN-1004", application("Mallory", 40_000L));
    execute(job());
    complete(externalTask(), withVariables("fraudSuspected", true));

    assertThat(pi)
        .hasPassed("End_LoanRejected", "Event_LoanRejected", "Task_NotifyDeclined", "End_LoanDeclined")
        .isEnded();
  }

  @Test
  void bpmnErrorFromCreditScoreDelegateIsCaught() {
    // camunda-bpm-mockito style fluent delegate mock
    registerJavaDelegateMock("creditScoreDelegate")
        .onExecutionThrowBpmnError("LOAN_REJECTED", "Credit score below minimum");

    ProcessInstance pi = runtimeService()
        .startProcessInstanceByKey(PROCESS_KEY, "LOAN-1005", application("Eve", 15_000L));
    execute(job());

    verifyJavaDelegateMock("creditScoreDelegate").executed(times(1));
    assertThat(pi)
        .hasPassed("Event_LoanRejected", "Task_NotifyDeclined")
        .hasNotPassed("Task_FraudCheck")
        .isEnded();
  }
}
