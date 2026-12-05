---
name: pega-access-to-camunda-authorizations
license: Proprietary
description: Converts Pega access groups, access roles, deny rules, privileges, operator IDs, work groups, workbaskets and OAuth2 client registrations into Camunda 8 groups, roles, authorizations, mapping rules and API clients (or Camunda 7 groups and authorizations). Use when migrating or designing security, who-can-see-what, user and group setup, task assignment groups or API client access from Pega to Camunda, even if the user only says "permissions" or "roles".
compatibility: Python 3.9+ for scripts/access_to_authorizations.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 8.8 primary, Camunda 7.21 secondary"
---

# Pega access groups and roles to Camunda authorizations

## Input and output

- **Input:** plan items with `category: access`, plus JSON `{"accessGroups":[{"name","roles":[],"workGroups":[]}],"roles":[{"name","kind"}]}`. `parser_integration.py` writes `parsed/specs/access.json` with each access group's role list (decoded from the rule body), plus work groups, workbaskets, operators and OAuth clients in `parsed/integration-extract.json`. Role *grants* (`Rule-Access-Role-Obj`) are separate rules and were absent from the reference export, so role purposes are inferred from names: ask for them.
- **Output:** a neutral draft: groups, roles, authorization entries (owner, resource type, permissions), assumptions and warnings. It is a design aid, not a deployable file.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/access.json`.

## Conceptual mapping

| Pega | Camunda 8 (8.8) | Camunda 7 |
|---|---|---|
| Access group (application + roles) | Group; roles assigned to the group; or OIDC mapping rule from an IdP claim | Group |
| Access role name | Role with authorizations | Group-level authorizations |
| Access Role Obj (class, level, privileges) | Authorization: resource type + permissions (process definition, user task, component) | Authorization entries |
| Access Deny Obj / "stop access checking" | **No deny rules**: re-express by omitting grants | Revoke authorizations exist |
| Privilege | Permission, or a check in worker / form logic | Permission or app check |
| Work group / Workbasket | Group as candidate group on user tasks | Candidate group |
| Operator ID | User from the identity provider (OIDC); never migrate passwords | User / LDAP |
| OAuth2 client registration, API service package | API client (client credentials) + authorizations | Technical user |

Detail on both models (owners, resource types, permissions, default roles, tenants, Identity as Code): read
`references/camunda-authorization-model.md` before writing real authorization entries. How Pega composes access
groups, roles, deny rules, work groups and operators: read `references/pega-security-model.md` when interpreting rule forms.

## Workflow

1. List access groups and roles from the plan. Ask for each group's role list and each role's purpose (worker, admin, API, read-only); record answers in the input JSON `kind` field.
2. Run: `python scripts/access_to_authorizations.py parsed/specs/access.json --target c8` (stdin with `-`). Roles without `kind` are guessed from their names (ADMIN/SYSADM/SECURITY/MANAGER/AUTHOR to admin, API to api, READ/VIEW/AUDIT to readonly, else worker) and the guess is printed under `assumptions`.
3. Review `warnings`; replace `<process-id>` placeholders with real definition ids and narrow every `*` grant.
4. Translate the draft with the target's mechanism: Identity API, Identity as Code (env/Helm), or mapping rules when an OIDC IdP issues group claims.
5. Convert Pega work groups and workbaskets into **candidate groups** on user tasks (done in the BPMN, not in identity).
6. Test with one account per role: login, see own tasks, cannot see others', API client can start the process but not read Operate.

## Gotchas

- Camunda has no deny rules and grants are least-privilege by default; a Pega role that worked by denial must be rebuilt as a smaller grant set.
- Class-level access levels (read/open/modify/delete per class and instance, plus When conditions) have no equivalent. Only process, task, component, message, decision, tenant and similar resources are authorized; row-level rules move into workers and UI.
- Granting CREATE on the deployment `RESOURCE` type is effectively remote code execution: do not hand it to roles migrated from Pega "Authors".
- Self-Managed Camunda 8 enforces authorizations only when enabled (`camunda.security.authorizations.enabled=true`); Camunda 7 only with `authorizationEnabled=true`.
- In 8.8 Orchestration Cluster Identity manages users, groups, roles and tenants for Zeebe/Operate/Tasklist; Management Identity remains for Console/Web Modeler/Optimize. Do not mix the two.
- Operator IDs in an archive may be real email addresses: keep them out of shared outputs.

## Files

- `scripts/access_to_authorizations.py`: drafts authorizations (`--help` for the input shape and exit codes).
- `references/pega-security-model.md`, `references/camunda-authorization-model.md`.
