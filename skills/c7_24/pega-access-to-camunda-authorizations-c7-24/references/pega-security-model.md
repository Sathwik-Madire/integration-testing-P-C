# Pega security model (as relevant to migration)

Tags: [doc] confirmed during research; [memory] confirm on the rule form.

## Contents
1. Access groups and roles
2. Deny rules
3. Operators, work groups, workbaskets
4. OAuth2 and authentication services
5. Settings to collect

## 1. Access groups and roles
- `Data-Admin-Operator-AccessGroup`: roles chosen from an "Available roles" list; has a "Stop access checking" option. [doc] Portal layout, application and work-group fields [memory].
- `Rule-Access-Role-Name`: the role name container. `Rule-Access-Role-Obj` grants access levels and named privileges to a role for a class. [doc for Role-Obj; Role-Name memory]
- `Rule-Access-When`, `Rule-Obj-Privilege`: [memory].

## 2. Deny rules
`Rule-Access-Deny-Obj` denies access for a role/class: one per class+role pair, no class inheritance, cannot remove privileges
granted by other roles. Pega advises deny-only roles first with "Stop access checking". [doc]

## 3. Operators, work groups, workbaskets
- `Data-Admin-Operator-ID` names a primary work group and may have more; without one the operator can create work but has no worklist or workbaskets. [doc]
- `Data-Admin-WorkBasket` records its work group. [doc]

## 4. OAuth2 and authentication services
- OAuth 2.0 client registration records sit under Security in Dev Studio; client id/secret generated per instance. Grant types: authorization code, client credentials, password, SAML bearer, JWT bearer. Dynamic registration endpoint `/prweb/api/oauthclients/v1/client` needs `pzCanManageOAuthClients`. [doc] Class in this project's index: `DATA-APPLICATION-OAUTH2CLIENTREGISTRATION`, `DATA-ADMIN-SECURITY-OAUTH2-REGISTEREDAPPLICATION`.
- Authentication services: `Data-Admin-AuthService`. [doc]
- Constellation/DX API specifics: not researched.

## 5. Settings to collect
| Item | Collect |
|---|---|
| Access group | roles list, work groups, application, portal |
| Access role | each Role-Obj grant (class, access level, privileges), deny rules |
| Work group / workbasket | members, manager, routing rules that reference it |
| Operator | access groups (do not export passwords) |
| OAuth2 client | grant type, scopes, consumer |

Sources: docs.pega.com help_v82 access group layout; help_v74 `rule-access-deny-obj`; academy.pega.com "Application roles and access groups";
community.pega.com help_v73 operator-ID and work-group pages; docs-previous.pega.com node/2456136 (OAuth).
