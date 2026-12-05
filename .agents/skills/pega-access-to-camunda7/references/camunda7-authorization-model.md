# Camunda 7.24 authorization model

Source: https://docs.camunda.org/manual/7.24/user-guide/process-engine/authorization-service/ (REST: https://docs.camunda.org/manual/7.24/reference/rest/authorization/, OpenAPI 7.24.0).

## Switches
- `authorizationEnabled`: default `false`. Checks run only when it is `true` and a user is authenticated (no authenticated user: no checks).
- `authorizationEnabledForCustomCode`: default `false` (checks inside Java delegates).
- `authorizationCheckRevokes`: `always` | `never` | `auto` (default); the manual recommends `never` for performance (revokes are then ignored).
- `defaultUserPermissionNameForTask`: unset means Update is granted to assignee, candidates and owner of a task.
- The REST API has no authentication by default; HTTP Basic is enabled with `ProcessEngineAuthenticationFilter` (https://docs.camunda.org/manual/7.24/reference/rest/overview/authentication/).

## Identities and types
- Identities: a user id, a group id, or `*` (ANY) as user id for global authorizations.
- Types: global = 0 (userId `*`), grant = 1, revoke = 2 (REST `type` field).
- Precedence, strongest first: resource instance over resource type (`*`); user over group; group over global; group grant over group revoke; user grant over user revoke.
- Permission `ALL` is dropped from a user if any single permission is revoked.

## Resources (REST `resourceType` id, resource id)
Application 0 (`admin`, `cockpit`, `tasklist`, `optimize`, `*`), User 1, Group 2, Group Membership 3, Authorization 4, Filter 5, Process Definition 6 (key), Task 7, Process Instance 8, Deployment 9, Decision Definition 10 (key), Tenant 11, Tenant Membership 12, Batch 13, Decision Requirements Definition 14, Report 15, Dashboard 16, User Operation Log Category 17, Historic Task 19, Historic Process Instance 20, System 21 (`*` only). Id 18 is not listed.

## Permissions (per resource, as documented)
- Read/Update/Create/Delete: Authorization, Batch, Filter, Group, Process Instance, Task, Tenant, User.
- Deployment: Read, Create, Delete (use resource id `*` when granting only CREATE). Group/Tenant Membership: Create, Delete.
- Process Definition: Read, Update, Delete plus Read Task, Update Task, Task Work, Task Assign, Create Instance, Read Instance, Update Instance, Retry Job, Suspend, Suspend Instance, variable and history permissions, Migrate Instance, Delete Instance. Decision Definition: Read, Update, Create Instance, history permissions.
- Process Instance extras: Retry Job, Suspend, Update Variable. Task extras: Task Assign, Task Work (claim/complete, not assigning), Update Variable.
- Application: Access only. System: Read, Set, Delete on specific features.
- Starting an instance needs Create Instance on the Process Definition and Create on Process Instance. Create Instance does not exist on Process Instance (live: engine returns 400).
- `enforceSpecificVariablePermission` adds Read Variable permissions for reading variables.

## Admin and identity
- `camunda-admin` group: created by the Admin web app's initial setup (or the invoice demo); not created with LDAP. It receives ALL on all resources.
- `AdministratorAuthorizationPlugin` (`org.camunda.bpm.engine.impl.plugin.AdministratorAuthorizationPlugin`): properties `administratorUserName` and `administratorGroupName`; grants ALL on all built-in resources at each engine start.
- Identity service: database repository is writable; LDAP identity service is read-only (https://docs.camunda.org/manual/7.24/user-guide/process-engine/identity-service/). Tenants are the Tenant and Tenant Membership resources: the 7.24 authorization page has no further tenant rules [verify tenant check semantics on the multi-tenancy page].

## Verified live (Camunda Run 7.24.0)
`POST /authorization/create` accepted PROCESS_DEFINITION [READ, READ_INSTANCE, CREATE_INSTANCE], TASK [READ, UPDATE, TASK_WORK], APPLICATION [ACCESS] on `tasklist`, PROCESS_INSTANCE [CREATE]; rejected BOGUS, ACCESS on Process Definition and CREATE_INSTANCE on Process Instance with 400 `BadUserRequestException`; revoke (type 2) and global (type 0, userId `*`) were accepted. Enforcement not exercised [verify].

## Migration implications
- Pega deny rules map to revoke authorizations; class-instance access levels have no equivalent: redesign as minimal grants plus worker/UI checks.
- Work groups and workbaskets become **candidate groups** on user tasks (`camunda:candidateGroups`).
- Users come from the IdP / LDAP; do not migrate passwords.
- Use the `camunda-admin` group (or the administrator plugin) for Pega admin roles rather than cloning wide grants.
