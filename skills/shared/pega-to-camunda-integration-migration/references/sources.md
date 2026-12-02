# Sources

Research performed at authoring time (web). Camunda pages partly served 8.10 text; Pega pages are mostly 7.x-8.7 help. Re-verify for your versions.

## Contents
1. Agent Skills format
2. Camunda
3. Pega

## 1. Agent Skills format
- https://agentskills.io/specification (frontmatter, layout, 500-line / 5000-token body guidance)
- https://agentskills.io/skill-creation/best-practices , /using-scripts , /optimizing-descriptions , /evaluating-skills
- https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices
- Reference validator: https://github.com/agentskills/agentskills/tree/main/skills-ref (`skills-ref validate ./skill`)

## 2. Camunda
- Timers: https://docs.camunda.io/docs/components/modeler/bpmn/timer-events/ ; https://docs.camunda.org/manual/7.21/reference/bpmn20/events/timer-events/
- Connectors: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/available-connectors-overview/ ; webhook: .../protocol/http-webhook/
- Connector SDK: https://docs.camunda.io/docs/components/connectors/custom-built-connectors/connector-sdk/
- Job workers: https://docs.camunda.io/docs/components/concepts/job-workers/
- Authorizations: https://docs.camunda.io/docs/components/concepts/access-control/authorizations/ ; mapping rules: .../mapping-rules/ ; C7: https://docs.camunda.org/manual/7.21/user-guide/process-engine/authorization-service/
- REST API: https://docs.camunda.io/docs/apis-tools/camunda-api-rest/camunda-api-rest-overview/
- Migration tooling: https://docs.camunda.io/docs/8.8/guides/migrating-from-camunda-7/migration-tooling/ ; https://camunda.com/blog/2025/07/camunda-7-to-8-migration-checklist/
- Secrets: https://docs.camunda.io/docs/components/console/manage-clusters/manage-secrets/

## 3. Pega
- Job scheduler: https://docs.pega.com/sites/default/files/help_v82/rule-/rule-async-/rule-async-jobscheduler/new.htm
- Queue processor: https://academy.pega.com/topic/queue-processors-and-job-schedulers/v3/in/67706
- Connectors: https://docs-previous.pega.com/reference/86/integration-connectors-landing-page
- Service packages / Service-REST: https://docs-previous.pega.com/data-management-and-integration/87/service-packages
- Listeners: https://docs.pega.com/data-management-and-integration/84/about-jms-listener-data-instances
- Access roles and deny rules: https://academy.pega.com/topic/application-roles-and-access-groups/v5/in/100041
- OAuth2 client registration: https://docs.pega.com/security/87/understanding-dynamic-client-registration
- RAP/product rule: https://academy.pega.com/topic/product-rule/v6 ; https://forums.pega.com/t/export-format-of-pega-applications/7620
