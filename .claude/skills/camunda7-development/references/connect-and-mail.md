# Camunda 7 integration options (the only ones)

Studio ids in `<slug>-connector-choices.json`: `delegate` (default), `external-task`, `c7-http-connect`, `c7-soap-connect`, `c7-mail`, `c7-custom-connect`, `agent`, `skip`.

| Option | Binding `decision` / BPMN | Use for |
|---|---|---|
| Camunda Connect REST or SOAP | `connect`: `<camunda:connector><camunda:connectorId>http-connector` or `soap-http-connector` with `camunda:inputParameter`/`outputParameter` | a plain REST or SOAP call without logic; needs `camunda-connect-connectors-all` and `camunda-engine-plugin-connect` (preconfigured in Camunda Run; add both to the Spring Boot pom) |
| Community mail connector | `mail`: `connectorId` `mail-send`, `mail-poll`, `mail-delete` | mail; `mail-send` is a `bpmn:sendTask` (binding `implementationType` `sendTask`), `mail-poll` and `mail-delete` stay service tasks; community-maintained (`camunda-platform-7-mail`), Camunda 7.20+, Java 17; only when the person allowed community extensions |
| Custom Connect connector | `connect`, own connectorId | only if chosen; provider in `META-INF/services/org.camunda.connect.spi.ConnectorProvider` |
| Delegate / external task / expression | as the table above | everything else |

**Inbound mail** (the source says work arrives by email): `mail-poll` is not a start event. Model the intake as in `.claude/standards/intake-and-prefill.md`: a timer start event, `mail-poll` (or, without community extensions, a mail delegate over IMAP), then start or correlate the main process once per mail and a delegate that extracts the fields. Do not answer an email source with a manual start form, and do not treat the absence of a Studio choice as absence of mail: ask in the interview.

The person's recorded choice always wins and is bound exactly (`chosenBy: user`, `connectorNodeId` set). When the person left it to the agent (`agent`), choose only among these by best practice and record why in `decisionReason`: REST -> `http-connector` or a delegate; SOAP -> `soap-http-connector`; mail -> the mail connector only with community extensions allowed, else a delegate; database, AI or anything else -> a delegate, or an external task for slow, retried or failure-prone calls. `graph_check.py` check [3b] enforces this.

