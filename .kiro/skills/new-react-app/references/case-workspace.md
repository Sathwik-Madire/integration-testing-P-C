# Case workspace: one login, custom stage chevrons

Read this in Stage 7 of every Pega-origin build (engines `pega-camunda8`, `pega-camunda7`) and, for the stage bar, of any build whose approved plan names case stages. It applies to the frontend only; the BPMN, the backend and the database stay as their stages made them.

In Pega everyone opens the same case and sees the stage bar of that case and the form of the step now waiting. The generated app does the same. A different screen, a different account or a role switch per participant (maker, checker, reviewer and so on) is wrong.

## 1. One login for everyone

- The app has **exactly one** sign-in screen and one account for every participant of the case. Never a sign-in, user name, password or screen per role (maker, checker, reviewer and so on), no role picker, no "switch user", no per-role route.
- After that one sign-in the person lands on the case workspace (section 2) and sees **every** stage chevron (section 3) and the form of whichever task is open, whatever the Pega role of that step was.
- The account is the one configured connection: its user name and password are declared **by NAME** in `<slug>-required-env.json` (with a plain `howToGet`) and typed by the person in Studio, never written in code, tests, fixtures or docs. A test signs in through the same settings, never with a literal.
- Candidate groups, assignees and roles stay in the BPMN as a record of who the Pega step belonged to. The UI neither filters tasks by them nor asks who the person is. "Who did this" is a plain case field filled by the form.
- Where an older generation of the project has several accounts, role-based screens or role checks in the UI, replace them with this one login in this stage and say so in the stage review.

## 2. One case screen for every task

- The case screen is the same for every step. Its header carries the case identifier, the status and the urgency (or the fields the approved plan names). Below the stage bar it renders **the form of the task that is open now**, chosen by the task key through `FORM_MAP`; the next task appears in the same place when the person submits.
- The task list is the list of cases with their open task, not a list per role.
- A case's history (what happened, when) is read from the backend read endpoint, as the plan describes.
- **Default Case Attachments (`pega-case-attachments`):** Every Pega-origin case workspace includes `<CaseAttachmentsPanel />` by default (as an Attachments tab or side panel) so users can upload/preview/download Files, add Notes and URLs, and view Correspondence archives across any step of the case.

## 3. Custom stage chevrons

Stages come from **data, not from the code**:

1. In Stage 2 (Pega handover) read the case type's stages through `graph_query.py` or `.claude/skills/orkest-core/scripts/pega_graph.py` (never the raw export): name, order, and which are alternate stages (entered only on a branch).
2. Write them to `projects/<slug>/requirements/<slug>-case-stages.json`: an ordered list, each stage with its `name`, `alternate` (true or false), and the ids of the BPMN elements it covers (the user tasks, subprocess or events that carry its Pega steps; the same ids the mapping rows name). A stage with no element is an open question, not a guess. Any build whose plan names stages and has no such file records the stages in the plan's decisions and writes this file the same way.
3. The backend serves it (a read endpoint of `new-api` or the Camunda 7 API skill), together with, per case, the id of the element now active and the ids already completed. The frontend reads the stage list from that endpoint; **no stage name, order or element id is typed in the frontend source or its tests** (tests read the same file).

The bar:

- A custom component (`components/StageChevrons.tsx`), built with CSS shapes (`clip-path` or borders) and Tailwind tokens, not an image and not a stepper library. One chevron per primary stage, in order, joined point to notch.
- States from the case, not from the screen: **done** (all its elements completed; check mark), **current** (the stage of the active element; strongest colour, bold name), **upcoming** (neutral). An alternate stage is shown only once the case has entered it, in place after the stage it branched from. A stage the case returned to becomes current again; its earlier completion is not erased from the history.
- Colours, radius and fonts come from the theme tokens (the organization's, when `BRD/<slug>/organization/frontend/` supplies them), never literal colours.
- Selecting the bar opens a **life cycle** panel (a dialog with an OK button): the same chevrons, and under each stage its steps (the step names of the Pega stage, from the same file) with a check for completed, an open circle for the one waiting. Steps come from the data file, so a changed process shows a changed panel with no code change.
- Accessible: `nav` with an accessible name, `aria-current="step"` on the current chevron, state also stated in text for screen readers, keyboard focus and Escape to close the panel.
- Tests: render the bar from a fixture built from the real `<slug>-case-stages.json`; check done, current, upcoming and alternate states, and that no sign-in text, field or route is rendered.

## 4. Organization frontend wins

When `BRD/<slug>/organization/frontend/` holds a UI template, the layout shell, header, case header, buttons, form fields, dialog and colours come from it (`.claude/standards/organization-inputs.md`). The chevron bar and life cycle panel are built **in its style** from its tokens, and recorded as gaps filled in the stage review. Without a template, the Pega screenshots the person supplied set the layout (case header, stage bar, form below); the closest match is written in the plan's screen mapping. If the template has a login page, it is not used.
