# Camunda 8.10 connector notes

Apply these only when the target cluster is 8.10 (version from `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`); 8.8 and 8.9 behave as before.

## Contents

- Operation-based naming
- Secret syntax
- Connector runtime breaking changes
- App Integrations connector
- AWS connectors
- Storage connectors
- Hub Catalog

## Operation-based naming

In 8.10 every built-in connector operation shows up as its own entry when you search the Modeler element menu, for example "upload object" or "send email". Single-operation connectors were renamed after their action, so the REST Outbound Connector is now "Send REST Request". Existing process models keep running unchanged. Template IDs did not change, so `c8ctl element-template search` by product keyword still works. If a keyword returns nothing, retry with the action (`search "send email"`) or the product (`search "slack"`). Always record the template ID that `search` returns, never the display name.

## Secret syntax

On 8.10 clusters, `{{secrets.NAME}}` is called the *legacy* secret reference and is still fully supported for connectors. The 8.10 engine-side form `=camunda.secrets.NAME` is for input mappings on job-creating elements (see **camunda-bpmn** section Secrets).

## Connector runtime breaking changes

- The secret filter defaults to `STRICT` (`camunda.connector.secret-resolver.secret-filter.mode`).
- Outbound connectors reject intrinsic-function calls that are not written in the element's own input mappings.
- JWT-authenticated webhooks must set Issuer and Audience.
- The webhook `responseBodyExpression` is removed, so deployment fails; use `responseExpression`.
- If a connector stops resolving secrets after an upgrade, check the filter mode, or set `camunda.connector.secret-resolver.legacy.mode=FALLBACK`.

## App Integrations connector

Early access alpha in 8.10. It sends Microsoft Teams and Slack messages and creates channels through the organization's Camunda app integrations.

- **Configuration:** the connection is configured once per environment, so the BPMN holds no endpoint or secret. Until the runtime is configured, every App Integrations job fails with an incident.
- **Recipients and content:** a Teams channel, user or conversation, a Slack channel or user, or a Camunda recipient (assignee, candidate group). The message can be plain text, an Adaptive Card, a Block Kit payload or a Camunda form.
- **Inbound:** templates exist for chat-message start events, intermediate catch events, receive tasks and boundary events, so a process can start from a chat message or wait for a reply in a conversation.
- **Partial delivery:** the result lists the destinations reached and the ones that failed. Map that list and handle partial delivery.
- **When to use it:** because it is alpha, use it only when a requirement accepts early-access features and the environment has App Integrations set up. Otherwise use the standard Slack or Microsoft Teams connector, which uses your own app registration and `{{secrets.*}}` token. Find either with `search`, and never guess its template ID.

## AWS connectors

All AWS connectors in 8.10 use AWS SDK for Java v2, because SDK 1.x reached end of support on 31 Dec 2025. Re-run `c8ctl element-template info` with the 8.10 `--engine-version` before reusing an AWS template version from an older project.

## Storage connectors

Amazon S3, Azure Blob Storage and Google Cloud Storage.

- They can create an object directly from process variables. JSON, text, CSV or binary content is generated inline, without the Document Store. Prefer this to a worker that only serializes a variable and uploads it.
- Reading a document reference has better content extraction. When the stored content type is wrong, use the conversion options ("read as text", "read as JSON").
- Set these through the operation's properties found with `get-properties`. Don't hand-write the bindings.

## Hub Catalog

Organizations can publish approved element templates to Hub's Catalog (from Git via CI/CD and the Hub API), where they are versioned independently of process applications. When a project mandates catalog templates, use those ids and versions in `connectorBindings[]`.
