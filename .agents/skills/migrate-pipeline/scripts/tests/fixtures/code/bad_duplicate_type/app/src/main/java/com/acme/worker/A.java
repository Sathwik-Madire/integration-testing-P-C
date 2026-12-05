package com.acme.worker;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.annotation.Variable;

public class A {
  @JobWorker(type = "ok")
  public void handle(@Variable(name = "x") String x) {
  }
}
