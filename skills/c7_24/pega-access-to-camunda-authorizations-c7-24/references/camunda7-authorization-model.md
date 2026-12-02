# Camunda 7 authorization model

## Camunda 7.21 (https://docs.camunda.org/manual/7.21/user-guide/process-engine/authorization-service/)
- Off by default (`authorizationEnabled=false`). Identities: users, groups, ANY. Types: grant, revoke, global.
- Resources: Process Definition, Process Instance, Task, Deployment, Tenant, Group, User, Application (cockpit, tasklist).
- Permissions: Read, Update, Create, Delete, Access, Task Work, Create Instance. Tenants are flat resources and memberships.

## Migration implications
- Pega deny rules map to revoke authorizations; class-instance access levels have no equivalent: redesign as minimal grants plus worker/UI checks.
- Work groups and workbaskets become **candidate groups** on user tasks.
- Users come from the IdP / LDAP; do not migrate passwords.
- Use the built-in `camunda-admin` group for Pega admin roles rather than cloning wide grants.
