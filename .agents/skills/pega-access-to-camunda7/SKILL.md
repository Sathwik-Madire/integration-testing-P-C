---
name: pega-access-to-camunda7
description: Converts Pega access groups, access roles, deny rules, privileges, operator IDs, work groups, workbaskets and OAuth2 client registrations into Camunda 7.24 groups, users and authorizations. Use when migrating or designing security, who-can-see-what, user and group setup, task assignment groups or API user access from Pega to Camunda 7.24, even if the user only says "permissions" or "roles".
compatibility: Python 3.9+ for scripts/access_to_authorizations.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 7.24"
license: Proprietary
---

# Pega access groups and roles to Camunda 7.24 authorizations

## Input and output

- **Input:** plan items with `category: access`, plus JSON `{"accessGroups":[{"name","roles":[],"workGroups":[]}],"roles":[{"name","kind"}]}`. `parser_integration.py` writes `parsed/specs/access.json` with each access group's role list (decoded from the rule body), plus work groups, workbaskets, operators and OAuth clients in `parsed/integration-extract.json`. Role *grants* (`Rule-Access-Role-Obj`) are separate rules and were absent from the reference export, so role purposes are inferred from names: ask for them.
- **Output:** a neutral draft: groups, roles, authorization entries (owner, resource type, permissions), assumptions and warnings. It is a design aid, not a deployable file.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared parser `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`:
Run `python -I ../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/access.json`.

## Conceptual mapping

| Pega | Camunda 7.24 |
|---|---|
| Access group (application + roles) | Group |
| Access role name | Group-level authorizations |
| Access Role Obj (class, level, privileges) | Authorization entries |
| Access Deny Obj / "stop access checking" | Revoke authorizations |
| Privilege | Permission (e.g. Task Work, Create Instance) or Application `ACCESS` check |
| Work group / Workbasket | Candidate group |
| Operator ID | User (database identity service) or LDAP (read-only); never migrate passwords |
| OAuth2 client registration, API service package | Technical user |

Detail (identities, authorization types, resources, permissions, tenants): read
`references/camunda7-authorization-model.md` before writing real authorization entries. How Pega composes access
groups, roles, deny rules, work groups and operators: read `references/pega-security-model.md` when interpreting rule forms.

## Workflow

1. List access groups and roles from the plan. Ask for each group's role list and each role's purpose (worker, admin, API, read-only); record answers in the input JSON `kind` field.
2. Run: `python scripts/access_to_authorizations.py parsed/specs/access.json` (stdin with `-`). Roles without `kind` are guessed from their names (ADMIN/SYSADM/SECURITY/MANAGER/AUTHOR to admin, API to api, READ/VIEW/AUDIT to readonly, else worker) and the guess is printed under `assumptions`.
3. Review `warnings`; replace `<process-key>` placeholders with real definition ids and narrow every `*` grant.
4. Translate the draft with the authorization service (Java or REST API) or the Admin web app.
5. Convert Pega work groups and workbaskets into **candidate groups** on user tasks (done in the BPMN, not in identity).
6. Test with one account per role: login, see own tasks, cannot see others', API user can start the process but not read tasks.

## Gotchas

- Class-level access levels (read/open/modify/delete per class and instance, plus When conditions) have no equivalent. 7.24 authorizes engine resources only (application, user, group, group membership, authorization, filter, process definition/instance, task, deployment, decision definition, tenant, batch, report, dashboard, historic task/process instance, system ... see the reference), never business data; row-level rules move into workers and UI.
- Pega deny behaviour maps to revoke authorizations; use them sparingly and test the combined grant/revoke/global result. Precedence in 7.24: resource-instance over resource-type (`*`), user over group, group over global, and grant over revoke within the same level.
- Deploying requires CREATE on the `Deployment` resource (resource id `*`), and a deployed process can contain scripts and delegate code: do not hand it to roles migrated from Pega "Authors" (the code-execution risk is this skill's inference, not a manual statement).
- Camunda 7.24 enforces authorizations only with `authorizationEnabled=true` (off by default) and only for an authenticated user; Java delegate code is checked only with `authorizationEnabledForCustomCode=true` (default false).
- Starting a process instance needs CREATE_INSTANCE on the Process Definition **and** CREATE on Process Instance; the script emits both for `worker` and `api` roles. The REST API has no authentication by default: HTTP Basic must be enabled for authorization to apply to REST calls.
- Operator IDs in an archive may be real email addresses: keep them out of shared outputs.

## Files

- `scripts/access_to_authorizations.py`: drafts authorizations (`--help` for the input shape and exit codes).
- `references/pega-security-model.md`, `references/camunda7-authorization-model.md`.

## Verified against

Camunda 7.24 manual: authorization service, REST authentication, identity service; OpenAPI 7.24.0. Live on Camunda Run 7.24.0: the engine accepted `POST /authorization/create` for every non-wildcard entry the script generates (grant, plus revoke and global examples) and returned them on read-back; invalid permission/resource pairs are rejected with HTTP 400. Enforcement with `authorizationEnabled=true` was not exercised: the Process Instance CREATE requirement is from the manual [verify on a running engine].
