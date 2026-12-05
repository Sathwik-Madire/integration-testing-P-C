package com.acme.loan.delegate;

import java.util.Date;
import org.camunda.bpm.engine.delegate.BpmnError;
import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * Calculates a (fake) credit score. Referenced from the model as
 * {@code camunda:delegateExpression="${creditScoreDelegate}"}.
 *
 * <p>Throws the BPMN error {@code LOAN_REJECTED} when the score is below the
 * minimum; the error is caught by the boundary event on the risk-assessment
 * subprocess.
 */
@Component("creditScoreDelegate")
public class CreditScoreDelegate implements JavaDelegate {

  public static final int MINIMUM_SCORE = 400;
  public static final String ERROR_LOAN_REJECTED = "LOAN_REJECTED";

  private static final Logger LOG = LoggerFactory.getLogger(CreditScoreDelegate.class);

  @Override
  public void execute(DelegateExecution execution) throws Exception {
    String applicantName = (String) execution.getVariable("applicantName");
    long loanAmount = ((Number) execution.getVariable("loanAmount")).longValue();
    String employmentType = (String) execution.getVariable("employmentType");

    int score = calculateScore(applicantName, employmentType);
    LOG.info("Credit score for {} (business key {}): {}",
        applicantName, execution.getProcessBusinessKey(), score);

    execution.setVariable("creditScore", score);
    execution.setVariable("creditCheckedAt", new Date());
    // ISO-8601 duration read by the review timer boundary event: ${reviewSla}
    execution.setVariable("reviewSla", loanAmount > 100_000 ? "PT24H" : "PT72H");

    if (score < MINIMUM_SCORE) {
      throw new BpmnError(ERROR_LOAN_REJECTED,
          "Credit score " + score + " is below the minimum of " + MINIMUM_SCORE);
    }
  }

  static int calculateScore(String applicantName, String employmentType) {
    int base = 300 + Math.abs((applicantName == null ? 0 : applicantName.hashCode()) % 500);
    if ("EMPLOYED".equals(employmentType)) {
      base += 50;
    } else if ("RETIRED".equals(employmentType)) {
      base += 20;
    }
    return Math.min(base, 850);
  }
}
