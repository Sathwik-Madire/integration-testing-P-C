package com.acme.service;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.annotation.Variable;

public class Svc {
  @JobWorker(type = "ok")
  public void handle(@Variable(name = "x") String x) {
  }
}
