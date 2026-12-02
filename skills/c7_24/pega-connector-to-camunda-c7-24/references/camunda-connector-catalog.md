# Camunda 7.24 connector catalog (as found during research)

Camunda 7 has no connector catalog of ready-made templates. Verified facts per release are in
`tools/c7_24_tools/c7_24-connector-catalog.json` (read from source by `tools/c7_24_tools/c7_24_connector_catalog.py`). Prefer it over this page.

## Contents
1. Building blocks
2. Gaps and alternatives
3. Secrets and configuration

## 1. Building blocks
- `JavaDelegate` / expression (in-engine code; runs inside the engine JVM).
- External Task workers (`camunda:type="external"`, `camunda:topic`): the default for anything the engine cannot call itself.
- Camunda Connect (`camunda:connector`): `http-connector` (REST/HTTP) and `soap-http-connector` (SOAP, the envelope is copied by hand).
  7.24 moved Connect to Apache HttpClient 5: `request-config` timeouts must be `Timeout` objects (a plain number fails with
  HTCL-02008 / ClassCastException) and the distributions relocate the class (`connectjar.org.apache.hc...`).
- Community extension camunda-platform-7-mail (`mail-send`): Camunda 7 >= 7.20.0 on Java 17; reads ONE SMTP configuration per engine.

## 2. Gaps and alternatives
| Pega | Camunda 7.24 |
|---|---|
| Connect-REST / Connect-HTTP | `http-connector`, or External Task + HTTP client |
| Connect-SOAP | `soap-http-connector`, or External Task + SOAP client |
| Email / correspondence / notification | `mail-send`, or External Task + JavaMail |
| Connect GenAI | `http-connector` to the provider's chat-completions API, or External Task + SDK |
| Connect-SQL, Kafka, MCP, JMS, MQ, File, Java, EJB, .NET, CMIS, SAP | External Task worker with the matching client (JDBC, Kafka client, JMS / IBM MQ JMS client, SFTP library) |
No generic JMS, IBM MQ or file/SFTP connector exists; you supply the client library (for IBM MQ, the IBM MQ JMS client JAR) in the worker.

## 3. Secrets and configuration
Camunda 7 has no secrets store. Pass credentials to the engine or worker through environment variables or your own secret store;
`MAIL_CONFIG` takes a plain file path to the generated mail configuration. Never write secret values into the BPMN.
