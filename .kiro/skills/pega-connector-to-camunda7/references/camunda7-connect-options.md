# Camunda 7 outbound integration options

Reference for `pega-connector-to-camunda7`. Verified against Camunda 7.24 (`c7-connector-catalog.json`).

## Contents
1. Camunda Connect vs External Tasks vs JavaDelegate
2. Camunda 7.24 Connect HttpClient 5 changes
3. Email (`camunda-platform-7-mail`)
4. Credentials and secrets

## 1. Camunda Connect vs External Tasks vs JavaDelegate
- **External Task workers (`camunda:type="external"`):** Recommended for remote calls (SQL, JMS, IBM MQ, SFTP/File, Kafka, GenAI SDKs, custom APIs). Decouples network latency and retries from engine threads.
- **Camunda Connect (`http-connector`, `soap-http-connector`):** Legacy in-engine connector plugin useful for direct HTTP/REST or SOAP migration when teams want zero extra worker deployment; mark tasks `camunda:asyncBefore="true"` with `failedJobRetryTimeCycle` so failures roll back safely.
- **`JavaDelegate`:** Synchronous in-process Spring bean for fast local transformations or when running embedded without an external worker fleet.

## 2. Camunda 7.24 Connect HttpClient 5 changes
Camunda 7.24 upgraded Connect to Apache HttpClient 5. Plain numeric timeout values in `request-config` fail with `HTCL-02008` / `ClassCastException` unless constructed as `Timeout.ofMilliseconds(...)`. Distributions relocate the class under `connectjar.org.apache.hc.core5.util.Timeout`; `c7_map_connectors.py` generates Groovy resolving both package names and sets `throw-http-error`.

## 3. Email (`camunda-platform-7-mail`)
- Topic/connector `mail-send` supports Camunda 7 `>= 7.20.0` on Java 17+.
- Loads a single SMTP configuration file via `MAIL_CONFIG` environment variable per engine; multiple Pega sender accounts require either shared SMTP routing or an External Task mail worker.

## 4. Credentials and secrets
Camunda 7 has no built-in runtime secrets vault equivalent to Camunda 8. Inject tokens, passwords, and API keys via environment variables or Spring property placeholders (`${...}`) and never hardcode secrets in BPMN XML or `.properties` files committed to source control.
