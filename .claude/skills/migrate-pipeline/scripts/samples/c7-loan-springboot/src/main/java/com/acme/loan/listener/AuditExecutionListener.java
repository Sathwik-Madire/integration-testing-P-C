package com.acme.loan.listener;

import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.ExecutionListener;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Execution listener registered via {@code camunda:class} on the process
 * (start/end) and on the "Loan approved" end event.
 */
public class AuditExecutionListener implements ExecutionListener {

  private static final Logger LOG = LoggerFactory.getLogger(AuditExecutionListener.class);

  @Override
  public void notify(DelegateExecution execution) {
    String element = execution.getCurrentActivityId() == null
        ? execution.getProcessDefinitionId()
        : execution.getCurrentActivityId();
    LOG.info("[audit] {} {} (instance {}, business key {})",
        execution.getEventName(), element,
        execution.getProcessInstanceId(), execution.getProcessBusinessKey());
    execution.setVariable("lastAuditEvent", execution.getEventName());
  }
}
