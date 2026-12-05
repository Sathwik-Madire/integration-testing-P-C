package com.acme;

import org.camunda.bpm.engine.test.Deployment;
import org.camunda.bpm.engine.test.ProcessEngineRule;
import org.junit.Test;

public class EngineFlowTest {
    ProcessEngineRule rule;

    @Test
    @Deployment(resources = "p.bpmn")
    public void flows() {
    }
}
