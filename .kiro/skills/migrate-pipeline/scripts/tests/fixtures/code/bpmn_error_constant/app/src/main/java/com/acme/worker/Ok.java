package com.acme.worker;
import io.camunda.client.exception.CamundaError;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.annotation.Variable;

public class Ok {
  static final String CODE = "REJECTED";
  @JobWorker(type = "ok")
  public void handle(@Variable(name = "x") String x) {
    throw CamundaError.bpmnError(CODE, "msg", java.util.Map.of("score", 1));
  }
}
