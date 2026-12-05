# Camunda 7 element templates

Ready-made Camunda Modeler templates for Camunda 7 connectors. They are the Camunda 7 counterpart of the Camunda 8 connector list shown in Orkest AI Studio. `index.json` is the list Studio reads: one entry per template with its option id (`c7-http-connect`, `c7-soap-connect`, `c7-mail`), a plain label and description, the requirement and whether it is a community extension.

| Template | What it does | Needs |
|----------|--------------|-------|
| `http-connector.json` | Calls a web address (REST or other HTTP) | the Camunda Connect library (technical names: `camunda-connect-connectors-all` and `camunda-engine-plugin-connect`) |
| `soap-http-connector.json` | Calls a SOAP web service | the same two |
| `mail-send.json`, `mail-poll.json`, `mail-delete.json` | Send, read and delete emails (community extension, formerly camunda-bpm-mail) | Java 17, Camunda 7.20 or later, `org.camunda.bpm.extension:camunda-bpm-mail-core:1.5.1` and a `mail-config.properties` |

Each template applies to a service task (`mail-send` to a send task, and to a service task so older diagrams still open) and sets a `camunda:connector` with the connector id (`http-connector`, `soap-http-connector`, `mail-send`, `mail-poll`, `mail-delete`).

## Use in Camunda Modeler

Copy the JSON files into the `resources/element-templates` folder next to the BPMN file (or into the Modeler's own `resources/element-templates` folder), restart or reload the Modeler, select a service task and pick the template under Template. Reference: https://docs.camunda.org/manual/7.24/modeler/element-templates/

## Notes

- The Modeler cannot build a Map, so headers are given as the name of a Map process variable, for example `${requestHeaders}`. Put credentials (such as an Authorization header) in that variable from a secret or an environment setting. Never type a password or token into a template.
- Mail server settings and passwords live in the mail extension's `mail-config.properties`, not in the template.
- Community templates are not maintained by Camunda. Source: https://github.com/camunda-community-hub/camunda-bpm-mail
- Tests: `python -m pytest .claude/skills/camunda7-e2e-pipeline/scripts/tests/test_c7_element_templates.py`. Set `ORKEST_C7_TEMPLATE_SCHEMA` to a downloaded `schema.json` of `@camunda/element-templates-json-schema` to also validate against the official schema.
