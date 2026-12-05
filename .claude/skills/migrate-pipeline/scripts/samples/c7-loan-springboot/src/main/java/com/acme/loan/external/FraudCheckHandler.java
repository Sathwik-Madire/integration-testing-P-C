package com.acme.loan.external;

import java.util.Map;
import java.util.Set;
import org.camunda.bpm.client.spring.annotation.ExternalTaskSubscription;
import org.camunda.bpm.client.task.ExternalTask;
import org.camunda.bpm.client.task.ExternalTaskHandler;
import org.camunda.bpm.client.task.ExternalTaskService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * External task worker for topic {@code fraud-check}
 * ({@code camunda:type="external" camunda:topic="fraud-check"}).
 */
@Component
@ExternalTaskSubscription(
    topicName = "fraud-check",
    lockDuration = 30_000L,
    variableNames = {"applicantName", "applicantEmail", "loanAmount"})
public class FraudCheckHandler implements ExternalTaskHandler {

  private static final Logger LOG = LoggerFactory.getLogger(FraudCheckHandler.class);
  private static final Set<String> BLOCKED_DOMAINS = Set.of("fraud.example", "mailinator.com");

  @Override
  public void execute(ExternalTask externalTask, ExternalTaskService externalTaskService) {
    try {
      String email = externalTask.getVariable("applicantEmail");
      Number loanAmount = externalTask.getVariable("loanAmount");

      String domain = email == null ? "" : email.substring(email.indexOf('@') + 1);
      if (BLOCKED_DOMAINS.contains(domain)) {
        externalTaskService.handleBpmnError(externalTask, "LOAN_REJECTED",
            "Applicant e-mail domain is blocked: " + domain);
        return;
      }

      boolean fraudSuspected = loanAmount != null && loanAmount.longValue() > 250_000
          && email != null && email.endsWith(".invalid");
      LOG.info("Fraud check for {} (business key {}): suspected={}",
          externalTask.getVariable("applicantName"), externalTask.getBusinessKey(), fraudSuspected);

      externalTaskService.complete(externalTask, Map.<String, Object>of("fraudSuspected", fraudSuspected));
    } catch (RuntimeException e) {
      Integer retries = externalTask.getRetries();
      int remaining = retries == null ? 2 : retries - 1;
      externalTaskService.handleFailure(externalTask, "Fraud check failed: " + e.getMessage(),
          e.toString(), remaining, 10_000L);
    }
  }
}
