---
name: pega-portals-to-react
description: Converts Pega role-based portals (Rule-Portal navigation and creatable case types, Rule-Persona, access groups, access roles, operators, work groups, work baskets, Rule-UI-Routing) into a React portal shell with role-gated routes, a Camunda task inbox and case creation, plus Camunda 7 groups/authorizations or Camunda 8 roles/groups/authorizations seed files. Use for any Pega portal, persona, access-group-to-portal or work-queue migration.
license: Proprietary
compatibility: Python 3.9+. React app needs react-router-dom v6. Seed scripts need Node 18+. Uses .claude/skills/pega-ui-foundation/scripts.
metadata:
  version: "1.0.0"
---

# Pega portals (role based) -> React portal + Camunda identity

## Run
```bash
python .claude/skills/pega-portals-to-react/scripts/convert_portals.py <xml_out> <out> --camunda 7|8|both [--include-users] [--process-key PegaClass=bpmnProcessId]
```
Users are only written with `--include-users` (never passwords; operator ids that are e-mail addresses are flagged).

## Output (`<out>/portals/`)
| File | Use |
|---|---|
| `portalConfig.json` | portals -> routes (`path`, `label`, `page` type, `roles`), create-case types, access groups, roles, privileges, work queues, SPA routes |
| `react/` | `PortalApp.jsx`, `PortalShell.jsx`, `RoleGate.jsx`, `AuthContext.jsx`, `TaskInbox.jsx`, `CreateCase.jsx`, `HomePage.jsx`, `NotMigrated.jsx`, `camundaClient.js`, `portalConfig.js` |
| `identity/camunda7.json` + `seed-camunda7.mjs` | groups, memberships, authorizations (Tasklist access, process start/read) |
| `identity/camunda8.json` + `seed-camunda8.mjs` | roles, groups, role-groups, memberships, authorizations (8.8+ API) |
| `identity/idp-claims.md` | roles/groups the React app expects from your IdP token |

## Mapping
| Pega | React / Camunda |
|---|---|
| access group -> portals | role `slug(access group)`; `RoleGate` on each portal route |
| persona / access group default portal | `default_portal_by_role` -> redirect after login (design-time studios never chosen) |
| `pyPrimaryNavPages` | routes `/<portal>/<item>`; `pyHome` -> HomePage, `pyWorklist` -> TaskInbox, landing page -> dashboard component, others -> `NotMigrated` (visible, reported) |
| `pyCaseTypesAvailableToCreate` | `/<portal>/create/<processKey>` -> `startProcess` (sets `pxCreateOperator`) |
| work basket used by a flow | Camunda candidate group `slug(workbasket)` (same id the questionnaire skill puts on user tasks) |
| operator work group default basket | group membership |
| Dev/App/Admin/Prediction Studio portals | not migrated (Modeler / Operate / Admin replace them) |
| Rule-Access-Role-Obj privileges | listed in `portalConfig.json -> privileges`; enforce in your APIs (not generated) |

```jsx
<BrowserRouter><AuthProvider user={{ id, roles, groups }}>
  <PortalApp config={portalConfig} camunda={createCamundaClient({ version: 7, baseUrl: '/engine-rest' })}
             pages={{ task: (p) => <TaskFormPage camunda={camunda} {...p} />, landing: { PaymentApplicationPage } }} />
</AuthProvider></BrowserRouter>
```

## Seed identity
```bash
node identity/seed-camunda7.mjs identity/camunda7.json --dry-run     # then without --dry-run
node identity/seed-camunda8.mjs identity/camunda8.json --dry-run     # 8.6/8.7: create the same in Identity/Keycloak
```

## Design principle and exit codes (mandatory - read before running or editing)
If something cannot be mapped with certainty the converter **stops or flags it**; it never guesses silently and never
invents business logic, API contracts, configuration or dependencies. Every flag names the **rule**, the **field/method**
and the **exact reason** (`issues.json`, `REVIEW_REQUIRED.md`, `MIGRATION_REPORT.md`).

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | converted; nothing to review | written |
| 1 | conversion error, unsupported rule type, unrecognised Pega structure | not written unless `--allow-review` |
| 2 | human review required | not written unless `--allow-review` |
| 3 | nothing to convert (empty/placeholder rules, or none of this feature) | none |

`--allow-review` writes the files for inspection but never changes the exit code (a reviewed run is still 1 or 2).
Severity -> exit: `error` 1, `defect`/`warning` 2, `info` none. Never treat exit 2 as success: report each flag to the user.
Full catalogue of every flag and how to resolve it: `.claude/skills/pega-ui-foundation/references/review-flags.md`.

Never guessed here: the Camunda process id of a case type (`process-key-assumed` until `--process-key Class=processId`); the permissions
of generated groups (`authorization-set-assumed`); class privileges (`object-privileges`, listed not enforced); nav items without a React
equivalent (`nav-not-migrated`) and untranslatable visibility (`nav-visibility-unresolved`); personal data (`personal-data`); named-person
routing (`hard-coded-operator`). No group, assignee or permission is invented.

## Camunda 7 vs Camunda 8 - what differs for portals (apply the column that matches the target)
Routes, role gating, the shell and the React inbox are identical. Identity objects and the task query differ.

| | Camunda 7 | Camunda 8 |
|---|---|---|
| Identity file | `identity/camunda7.json`: groups, memberships, authorizations | `identity/camunda8.json`: roles, groups, role-groups, memberships, authorizations |
| Seed | `node identity/seed-camunda7.mjs identity/camunda7.json --dry-run` | `node identity/seed-camunda8.mjs identity/camunda8.json --dry-run` (8.8+) |
| 8.6 / 8.7 | - | create the same roles/groups in Identity/Keycloak from the json |
| Start-case permission | Authorization on ProcessDefinition (`CREATE_INSTANCE`) | `CREATE_PROCESS_INSTANCE` on the process definition |
| Task visibility | Tasklist shows tasks of the user's groups | Tasklist ignores candidate groups: `TaskInbox.jsx` filters by the user's groups |
| Task query used by `TaskInbox` | `GET /engine-rest/task` | `POST /v2/user-tasks/search` |

Rules for the implementing agent:
- Group ids come from the work-basket slug rule (`Maker@hsbc` -> `maker-hsbc`); use the same ids in BPMN and identity.
- Never create users with passwords from Pega; use `--include-users` only with consent and an SSO/IdP for credentials.
- Any BPMN you add for assignment must use the target's vocabulary: `camunda:candidateGroups` / `camunda:assignee` for Camunda 7, `<zeebe:assignmentDefinition>` for Camunda 8 - never both in one file.
- Written next to the output: `portals/CAMUNDA_NOTES.md`.

## Checklist
- [ ] `idp-claims.md` roles/groups created in the identity provider
- [ ] process keys confirmed with the process-migration team (`--process-key`)
- [ ] `NotMigrated` nav items decided (build, drop, or link to the reports skill)
- [ ] privileges and hard-coded-operator defects handed to the security / process owners
