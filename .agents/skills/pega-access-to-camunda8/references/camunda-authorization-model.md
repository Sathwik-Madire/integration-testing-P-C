# Camunda 8 authorization model

Verified against Camunda 8.8+ documentation; confirm exact resource/permission names against the target minor release.

## Contents
1. Orchestration Cluster vs Management Identity
2. Owners, resources, and permissions
3. Migration implications

## 1. Orchestration Cluster vs Management Identity
- **Orchestration Cluster Identity** manages users, groups, roles, tenants, mapping rules, and authorizations for Zeebe, Operate, Tasklist, and cluster APIs.
- **Management Identity** covers Console, Web Modeler, and Optimize. Do not mix the two.

## 2. Owners, resources, and permissions
- Owners: `USER`, `GROUP`, `ROLE`, `CLIENT`, `MAPPING_RULE`.
- Resources: `PROCESS_DEFINITION`, `DECISION_DEFINITION`, `USER_TASK`, `MESSAGE`, `RESOURCE`, `USER`, `GROUP`, `ROLE`, `TENANT`, `MAPPING_RULE`, `AUTHORIZATION`, `COMPONENT` (`operate`, `tasklist`, `admin`), `BATCH`, `SECRET`.
- Default model is least privilege: nothing is granted until configured; **no deny rules exist**.
- Enable in Self-Managed with `camunda.security.authorizations.enabled=true`.
- Prefer OIDC mapping rules from IdP claims to groups/roles and **Identity as Code** for reproducible seeding.

## 3. Migration implications
- Pega deny rules must be rewritten as minimal allow grants.
- Work groups and workbaskets become candidate groups on user tasks.
- Users authenticate via OIDC IdP; never migrate Pega passwords.
- Grant `CREATE` on `RESOURCE` only to administrators (deploying BPMN/connectors is code execution).
