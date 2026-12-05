# Camunda authorization model

Camunda 8 text fetched was partly 8.10; verify against the user's version. [unverified] marks gaps.

## Contents
1. Camunda 8.8
2. Camunda 7.21
3. Migration implications

## 1. Camunda 8.8 (https://docs.camunda.io/docs/components/concepts/access-control/authorizations/)
- Identity is split: **Orchestration Cluster Identity** (Zeebe, Operate, Tasklist, cluster APIs; manages users, groups, roles, tenants, authorizations)
  and **Management Identity** (Console, Web Modeler, Optimize; tenants only for Optimize). Existing Management Identity data must be migrated.
- Owners: user, group, role, client, mapping rule.
- Resource types include PROCESS_DEFINITION, DECISION_DEFINITION, USER_TASK, MESSAGE, RESOURCE, USER, GROUP, ROLE, TENANT, MAPPING_RULE,
  AUTHORIZATION, COMPONENT (ACCESS to operate/tasklist/admin), BATCH, SECRET.
- Permissions include CREATE_PROCESS_INSTANCE, READ_PROCESS_INSTANCE, READ_USER_TASK, COMPLETE, CREATE on MESSAGE.
- Least privilege: nothing granted by default; **no deny rules**.
- Self-Managed: enable with `camunda.security.authorizations.enabled=true`.
- Default roles: admin, readonly-admin, app-integrations, connectors, rpa, task-worker.
- CREATE on RESOURCE (deployment) is effectively remote code execution.
- **Mapping rules** map OIDC token claims to groups, roles, tenants or authorizations (OIDC only in Self-Managed).
- API clients: OAuth2 client credentials; basic auth for simple setups. **Identity as Code** can seed users, groups, roles, mapping rules,
  tenants through env vars or Helm.
- Operate/Tasklist access = COMPONENT ACCESS plus per-resource READ permissions.

## 2. Camunda 7.21 (https://docs.camunda.org/manual/7.21/user-guide/process-engine/authorization-service/)
- Off by default (`authorizationEnabled=false`). Identities: users, groups, ANY. Types: grant, revoke, global.
- Resources: Process Definition, Process Instance, Task, Deployment, Tenant, Group, User, Application (cockpit, tasklist).
- Permissions: Read, Update, Create, Delete, Access, Task Work, Create Instance. Tenants are flat resources and memberships.

## 3. Migration implications
- Pega deny rules and class-instance access levels have no equivalent: redesign as minimal grants plus worker/UI checks.
- Work groups and workbaskets become **candidate groups** on user tasks.
- Users come from the IdP; do not migrate passwords. Prefer mapping rules over per-user assignment with OIDC.
- Use the built-in `admin` / `camunda-admin` role for Pega admin roles rather than cloning wide grants.
