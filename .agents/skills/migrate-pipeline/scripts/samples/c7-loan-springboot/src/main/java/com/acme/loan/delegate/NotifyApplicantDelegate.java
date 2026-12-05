package com.acme.loan.delegate;

import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.Expression;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Sends the decision e-mail to the applicant. Referenced via
 * {@code camunda:class}; the engine instantiates it (it is not a Spring bean).
 *
 * <p>Used by two tasks; the injected field {@code notificationType}
 * ({@code camunda:field}) selects APPROVED or DECLINED.
 */
public class NotifyApplicantDelegate implements JavaDelegate {

  private static final Logger LOG = LoggerFactory.getLogger(NotifyApplicantDelegate.class);

  /** Injected from {@code <camunda:field name="notificationType">}. */
  private Expression notificationType;

  public void setNotificationType(Expression notificationType) {
    this.notificationType = notificationType;
  }

  @Override
  public void execute(DelegateExecution execution) {
    String type = (String) notificationType.getValue(execution);
    String email = (String) execution.getVariable("applicantEmail");
    String name = (String) execution.getVariable("applicantName");

    String subject = "APPROVED".equals(type)
        ? "Your loan has been approved"
        : "Your loan application was declined";
    LOG.info("Sending \"{}\" to {} <{}>", subject, name, email);

    execution.setVariable("lastNotification", type);
  }
}
