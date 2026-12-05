# Camunda connector catalog (as found during research)

Source: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/available-connectors-overview/ (fetched copy
was 8.10; check the user's version). Tag [unverified] = not confirmed on that page.

Verified per release: `.claude/skills/pega-connector-to-camunda/scripts/c8-connector-catalog.json` (element templates read from the camunda/connectors release tags
8.9.23 and 8.10.9: template id, version, job type and every input binding). Prefer it over this page for ids and fields.

## Contents
1. Outbound
2. Inbound
3. Gaps and alternatives
4. Building your own
5. Camunda 7 equivalents
6. Secrets

## 1. Outbound
REST, GraphQL, SOAP, SendGrid, SQL (MS SQL, PostgreSQL, MySQL), Email outbound, Microsoft 365 Email outbound, Kafka Producer,
RabbitMQ Producer, Amazon SQS send / SNS outbound / EventBridge / Lambda / S3 / DynamoDB / Bedrock / SageMaker / Textract /
Comprehend, Azure OpenAI, Azure Blob Storage, OpenAI, Google Gemini, Google Drive / Sheets / Cloud Storage / Maps, Slack,
MS Teams, Twilio, WhatsApp, Salesforce, GitHub, GitLab, Box, Asana, Databricks, Hugging Face, Vector DB, CSV, AI Agent,
RPA connectors (Automation Anywhere, Blue Prism).

## 2. Inbound
HTTP Webhook, HTTP Polling, Email inbound (IMAP/POP3), Microsoft 365 Email inbound, Kafka Consumer, RabbitMQ Consumer,
Amazon SQS receive, SNS inbound, EventBridge Webhook, Slack inbound, Twilio webhook, GitHub webhook.

## 3. Gaps and alternatives
Not found: **JMS, IBM MQ, SFTP/file**, a dedicated Anthropic connector, Google Pub/Sub and Azure Service Bus [unverified]. SOAP is outbound only.
| Gap | Preferred alternative | Fallback |
|---|---|---|
| JMS / IBM MQ outbound | Change destination to Kafka/RabbitMQ/SQS | Custom outbound connector or job worker with the client JAR (you supply the IBM MQ JMS client) |
| JMS / IBM MQ inbound | Kafka Connect IBM MQ source, then Kafka Consumer connector | Camel route / Spring JMS listener calling `POST /v2/messages/publication` |
| SFTP / file | Job worker; or move files to object storage (S3, Azure Blob, GCS) | Camel file route calling the start API |
| Inbound SOAP | Facade service calling the REST API | Migrate consumers to REST |
| Anthropic models | AI Agent or Bedrock connector can reach them; or REST connector to the provider API | job worker with SDK |

## 4. Building your own
Connector SDK (https://docs.camunda.io/docs/components/connectors/custom-built-connectors/connector-sdk/): `@OutboundConnector(name, type)`
on a class implementing `OutboundConnectorProvider` (registers as a job worker; `@Operation`, `@Variable`, `@Header`, `@ElementTemplate`);
`@InboundConnector(name, type)` on `InboundConnectorExecutable` (`activate`, `deactivate`). Throw `ConnectorException(code)` to map
to BPMN errors. Runtimes: `spring-boot-starter-camunda-connectors`, `camunda/connectors` Docker image, or SaaS built-in runtime.
Custom connector JARs on SaaS are limited: verify (forum thread 39729).

## 5. Camunda 7 equivalents
`JavaDelegate` (in-engine), External Task workers (closest to C8 job workers), `camunda-connect` HTTP/SOAP plugin (legacy,
`camunda:connector`). The Diagram Converter turns these into zeebe task definitions or connector templates; delegates need rewriting as workers.
JUEL is not supported in C8 (FEEL instead).

## 6. Secrets
Legacy `{{secrets.NAME}}` resolved by the connector runtime; 8.8+ docs recommend `camunda.secrets.<name>` resolved by the
Orchestration Cluster. SaaS: set per cluster in Console. Self-Managed: runtime environment variables. A missing secret raises an Operate incident.
SECRET is also an authorization resource type (READ, REVEAL).
