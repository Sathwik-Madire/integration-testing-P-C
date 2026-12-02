# Camunda 7 inbound options

Camunda 7 has no inbound connectors. A Pega service is replaced by a call to the engine REST API or RuntimeService, made by the external system, a facade, or a poller/listener you run.

## 1. Engine REST API
- Start: `POST /engine-rest/process-definition/key/{key}/start` with `{"variables": {"name": {"value": ..., "type": "String"}}, "businessKey": "..."}`.
- Message start or correlation: `POST /engine-rest/message` with `messageName`, optional `businessKey`, `correlationKeys`, `processVariables`; use it when the call must join an existing instance or start through a message start event.
- Authentication: none by default; add the engine REST authentication filter (HTTP basic), a gateway or Spring Security. Authorizations of the authenticated user apply when authorization checks are enabled.
- Variables are typed objects; there are no business URLs or custom response shapes.

## 2. In-process callers
- Spring REST controller that maps the Pega request and calls `RuntimeService.startProcessInstanceByKey` or `correlateMessage`; keeps the business URL and a custom response.
- Spring JMS listener, Camel route, mail poller or file/SFTP poller calling RuntimeService or the REST API.
- Workers for the work after intake: external task workers (fetch and lock) or Java delegates.

## 3. Non-HTTP triggers
Email: mail poller / Camel route. MQ/JMS: Spring JMS listener or Camel route; a Kafka/RabbitMQ consumer if the producer can change. SOAP: facade calling the REST API or RuntimeService. Scheduled: timer start event or external scheduler.

## 4. Choosing
| Situation | Pick |
|---|---|
| External system calls a business URL, needs a custom response | Spring REST controller or gateway in front of the engine |
| Trusted internal caller, no business URL | Direct engine REST start with authentication |
| Event must join an existing instance | `POST /engine-rest/message` or `correlateMessage` with business key / correlation keys |
| Legacy SOAP / MQ consumer cannot change | Facade or listener calling the REST API or RuntimeService |
