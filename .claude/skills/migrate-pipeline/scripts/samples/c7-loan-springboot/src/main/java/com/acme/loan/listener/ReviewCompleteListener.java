package com.acme.loan.listener;

import org.camunda.bpm.engine.ProcessEngineException;
import org.camunda.bpm.engine.delegate.DelegateTask;
import org.camunda.bpm.engine.delegate.TaskListener;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Task listener ({@code event="complete"}) on "Review loan". Validates the
 * decision and records who reviewed the application.
 */
public class ReviewCompleteListener implements TaskListener {

  private static final Logger LOG = LoggerFactory.getLogger(ReviewCompleteListener.class);

  @Override
  public void notify(DelegateTask delegateTask) {
    Object approved = delegateTask.getVariable("approved");
    if (!(approved instanceof Boolean)) {
      throw new ProcessEngineException("Variable 'approved' must be set to true or false");
    }
    String outcome = ((Boolean) approved) ? "APPROVED" : "DECLINED";
    delegateTask.setVariable("reviewOutcome", outcome);
    delegateTask.setVariable("reviewedBy", delegateTask.getAssignee());
    LOG.info("Review task {} completed by {}: {}",
        delegateTask.getId(), delegateTask.getAssignee(), outcome);
  }
}
