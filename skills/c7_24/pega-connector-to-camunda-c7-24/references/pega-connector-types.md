# Pega outbound connector types

Tags: [doc] confirmed during research; [memory] confirm on the rule form.

## Contents
1. Connector rule types
2. Authentication
3. Kafka and GenAI
4. Settings to collect

## 1. Connector rule types
Pega 8.x integration-connectors page lists 17 types: SOAP, HTTP, REST, SQL, JMS, MQ, Java, EJB, dotNet, File, CMIS,
Cassandra, HBase, JCA, SAP, SAPJCo, BPEL (deprecated; use Service SOAP). [doc]
Other outbound paths: email through `Data-EmailAccount` and correspondence; notifications. [memory]

## 2. Authentication
- Class is `Data-Admin-Security-AuthenticationProfile` (not `Data-Admin-AuthenticationProfile`). [doc]
- Connect-REST endpoint field accepts Global Resource Setting syntax. [doc]
- OAuth tokens are stored in `pr_data_token` keyed by client id + grant type. [doc]
- AWS-type profiles reportedly do not work with Connect-REST. [doc, forum]
- Authentication-service timeout lives on `Data-Admin-AuthService`, not on the profile. [doc, forum]

## 3. Kafka and GenAI
- Kafka is configured by a `Data-Admin-Kafka` instance plus one Kafka data set rule per topic; there is no "Connect-Kafka" rule. [doc]
- GenAI Connect rule defines prompt, model parameters (e.g. temperature) and response structure (structured single/list, unstructured). A Connect MCP rule exists for MCP servers. Exact class name `Rule-Connect-GenerativeAI` seen in the RAP index (this project). [doc + index]

## 4. Settings to collect per connector
| Connector | Collect |
|---|---|
| REST / HTTP | endpoint (often a Global Resource Setting), method, headers, auth profile, request/response data transforms, timeouts |
| SOAP | WSDL source, operation, WS-Security, request/response mapping |
| SQL | database, statement or stored procedure, connection profile |
| JMS / MQ | provider, destination/queue manager+channel+queue, message format, JNDI / connection factory |
| File | path/protocol, format, character set |
| Email account | protocol, host, port, TLS, folder, whether it serves a listener (inbound) or sends (outbound) |
| GenAI | provider, model, prompt, response structure |
`Data-Admin-Connect-WSDL`, data-transform and timeout field names were not confirmed by a source. [memory]

Sources: docs-previous.pega.com integration-connectors landing page and node/2358321; support.pega.com authentication-profile
threads; community.pega.com Kafka data set article; academy.pega.com "GenAI Connect rules".
