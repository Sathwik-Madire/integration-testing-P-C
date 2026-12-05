# Camunda 7.24 inbound options

Reference for `pega-service-to-camunda7`.

## Contents
1. Camunda 7 REST API (`/engine-rest`)
2. Spring Boot facade (`RuntimeService`)
3. Non-HTTP triggers

## 1. Camunda 7 REST API (`/engine-rest`)
- `POST /engine-rest/process-definition/key/{key}/start` starts an instance (`variables`, `businessKey`).
- `POST /engine-rest/message` correlates a message (`messageName`, `businessKey`, `correlationKeys`, `processVariables`) to a message start or intermediate catch event.
- Protect `/engine-rest` with `ProcessEngineAuthenticationFilter` (Basic or Bearer/Spring Security) and authorizations when enabled.

## 2. Spring Boot facade (`RuntimeService`)
When consumer contracts are fixed (legacy `/PRRestService/...`, SOAP WSDL, custom JSON transforms, or synchronous response shapes), expose a Spring MVC `@RestController` or Spring WS endpoint that validates/transforms input and calls `runtimeService.startProcessInstanceByKey(...)` or `runtimeService.createMessageCorrelation(...)`.

## 3. Non-HTTP triggers
- **Email:** `mail-poll` connector, Spring Integration mail poller, or Camel mail route calling `RuntimeService`/REST.
- **JMS / IBM MQ:** `@JmsListener` or Camel JMS calling `RuntimeService` inside transactional message handling.
- **File / SFTP:** Spring Integration / Camel file poller triggering a process instance.
