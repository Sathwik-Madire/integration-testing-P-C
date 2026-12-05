package com.acme;

import org.camunda.bpm.engine.RuntimeService;
import org.camunda.bpm.engine.TaskService;
import org.springframework.web.client.RestTemplate;

public class Caller {
    RuntimeService runtimeService;
    TaskService taskService;

    void run() {
        var rest = new RestTemplate();
        rest.getForObject("http://localhost:8080/engine-rest/process-definition", String.class);
        runtimeService.createProcessInstanceQuery().list();
        taskService.createTaskQuery().list();
        runtimeService.startProcessInstanceByKey("p");
    }
}
