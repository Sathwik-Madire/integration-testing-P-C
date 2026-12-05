package com.acme;

import io.cucumber.java.en.Given;
import org.camunda.bpm.engine.RuntimeService;

public class CukeSteps {
    RuntimeService runtimeService;

    @Given("a process")
    public void aProcess() {
    }
}
