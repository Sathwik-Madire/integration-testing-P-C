# Camunda inbound options

Verified during research unless tagged [unverified].

## Contents
1. HTTP Webhook connector
2. Orchestration Cluster REST API
3. Non-HTTP triggers
4. Choosing

## 1. HTTP Webhook (https://docs.camunda.io/docs/components/connectors/protocol/http-webhook/)
- Works with start, message start, intermediate catch, boundary and receive-task elements. Active after deploy.
- URL `<base>/inbound/<webhookId>` (Self-Managed adds the context path).
- Method configurable (Any, GET, POST, PUT, DELETE); others get 405.
- Auth: none, basic, API key, JWT, HMAC.
- FEEL activation condition and response expression give custom status, body, headers. Sync or async response mode.
- Request data: `request.body`, `request.headers`, `request.params`.

## 2. Orchestration Cluster REST API (https://docs.camunda.io/docs/apis-tools/camunda-api-rest/camunda-api-rest-overview/)
- `POST /v2/process-instances` starts an instance (spec page not retrieved; body shape `processDefinitionId` + `variables` [unverified]).
- `POST /v2/messages/publication` publishes a message: needs CREATE on MESSAGE, does not wait for correlation, 503 `RESOURCE_EXHAUSTED`
  on backpressure. Fields believed to be `name`, `correlationKey`, `timeToLive`, `messageId`, `variables`, `tenantId` [unverified].
  A separate correlation endpoint exists for synchronous use.
- Auth: none, basic, OIDC. Self-Managed with physical tenants prefixes paths with `/physical-tenants/{id}`.
- Camunda 7: `POST /engine-rest/process-definition/key/{key}/start` and `/message`.

## 3. Non-HTTP triggers
Email: inbound Email connector (IMAP/POP3) or Microsoft 365 Email inbound. MQ/JMS: Kafka or RabbitMQ consumer if the broker can change,
else Camel route / custom inbound connector / Spring JMS listener calling the REST API. SOAP: facade calling the REST API.
Polling: HTTP Polling connector. Scheduled: timer start event or external scheduler.

## 4. Choosing
| Situation | Pick |
|---|---|
| External system calls a business URL, needs a custom response | Webhook with response expression |
| Trusted internal caller, no business URL | Direct `POST /v2/process-instances` with client credentials |
| Event must join an existing instance | Message start / catch event + correlation key via webhook or message API |
| Legacy SOAP / MQ consumer cannot change | Facade or bridge in front of the REST API |
