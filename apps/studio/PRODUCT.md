# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Decided with the user during planning: React 19, Vite, TypeScript, Tailwind 3 and vitest for the front end; Express and TypeScript for a local server. Fonts are self-hosted. This matches the repository's generated UIs.

## Users

Live run is its own page and shows only the backend: where it answers and the numbered steps to start it, never logs or process output; the screens stay on the Screens page.

Two groups, both served by the same screens:

- **The internal delivery team** (consultants, analysts, engineers) who take a client's BRD and produce a workflow application. They know what a BRD and an approval gate are, and do not want to use a terminal.
- **Client-side business users** who upload their own requirements and review results, with little technical background.

Their job: give Studio a requirements document, say what to build, follow progress without reading logs, review and approve each stage, and ask at any moment where the project stands.

## Product Purpose

Studio is the front door to the Orkest-AI build pipelines. It lets a person take a BRD to an approved, tested workflow application (Camunda 8) through a browser. Success is a non-CLI user who always knows what stage the project is in, what is waiting on them, and what each output looks like, while all the work and reasoning stay inside the coding agent CLI they chose.

## Positioning

One place to build Camunda 8 workflow applications where every stage waits for an explicit, version-specific approval and every output traces back to a source requirement, with progress told in plain language and none of the machinery shown.

## Operating Context

- Runs on one machine, bound to 127.0.0.1, driving the coding agent CLI (chosen in Settings) that is already signed in there. No login, no hosting.
- Uploaded requirements are saved to `BRD/<project-slug>/` (git-ignored client material). Generated applications are written by the pipeline to `projects/<project-slug>/` (git-ignored).
- Each project moves through nine stages: implementation plan, process design (BPMN/DMN), backend plan, backend implementation, database design, database implementation, frontend UI, validation, security review (Stage 7b, state stage `security`, not part of the migration; it runs after the code checks pass and before the tests), runtime verification. The database stages are skipped when the project needs no persistence. The security review passes only when its gate does: a reviewed scan with nothing new that is Critical or High; its Security tab says it in plain words and lists what was not checked and the risks accepted on purpose (no login, by the owner's decision). Studio shows eleven rows, in this order after the screens: Code (the static checks of the code: graph check without test execution, quality gate, lint, compile), Security, Tests (state derived from the project's test results, not recorded by the engine) and Live run last. Security waits for a passing Code row, and Tests and Live run wait for the security review ("Waiting for the security review"); a project whose state file predates the security stage is not held back.
- The source of truth for stage state is the project's `.agents/generation-state.json`. A stage waits at `pending_approval` until the user approves that exact version.
- Outputs the user will review: implementation plan, BPMN diagram, backend plan, database design, the requirements graph, and a summary of the generated application with its test results.

## Capabilities and Constraints

- Upload requirement files (PDF, Word, Markdown, text, images), or one zip of the BRD folder (documents and page images; a BRD that is only images is valid), and confirm a project name, which becomes the folder name. Every requirements file and every Organization Artifacts file is checked on this computer first: dangerous files are blocked, and warnings give a plain reason and need "Use anyway". Before the project is created, each file that is not blocked has a Preview button (also in the list of files being added in the chat): a picture, a PDF, or Markdown and text shown as plain text (first 200 KB). A zip only lists the names inside it. Word and TIFF files say plainly that Studio cannot show them here; they are still checked and read when the plan starts. Previews are made in the browser from the chosen file, so nothing is uploaded for them.
- A Migration page (second item of the rail after Projects and New project) moves a Camunda 7 project to Camunda 8: the folder or file on this computer (checked by Studio; only read, never changed) or uploaded files (checked like every upload), the target version (8.8 to 8.10, the table's default chosen; testing needs 8.9 or later), a solution name, "Approve each stage myself" (on) versus automatic approval where nothing is wrong, and optional improvements. It starts the migration command at once and opens the project in the normal workspace, which shows the migration's seven stages and asks each decision (correlation keys, DMN hit policies, expressions that cannot be translated, forms, target platform, data) in the same chat. It never moves running cases or history. The build chat does not offer Migration as an engine.
- New project asks what the project is built with, on the page where the files and the name are given: the Camunda questions: "Camunda version" (8.6 to 8.10, the Settings default preselected) and "Should the workflow be agentic?" (No, a normal workflow, or Yes, add an AI agent, which is off for 8.6 and 8.7 with the reason). A Yes shows the AI providers, started from the Settings list. The choices are stored with the project, so the chat has no engine picker or popup and the agent never asks them.
- A live feed of plain-language steps, a ten-stage tracker, approval cards, and previews of every output. The Tests stage tells the project's test results in words (one verdict led by the business scenarios, so passing unit checks never read as "all checks pass" when no scenario ran; each scenario one compact row, failed first, then not run, then passed, with its one-line description, kind and, for a failure, the reason, and everything else (why the test exists in the BRD's own requirement words, what it proves, the steps it covers) behind a "Show details" disclosure that opens by itself only for failures, plus Show all / Hide all details; what ran through the real process; what else was checked, one summary row per group with one line on what it protects and the counts inside a disclosure), with suite names and test files only under "Technical details", updated live while tests run; "Run the tests" asks the project's coding agent to run them, and Studio never runs project commands itself.
- The Build stage is a process map: the diagram with a badge on each built step and a worker card for the selected one; a decision card shows its table in a read-only viewer (Show table), not as code.- Data design and Data build say in words what is stored (a card per table, a "Show diagram" button, the database changes in order) or, with no database, what information the process handles; names, columns, files and classes sit under "Technical details"; "Show in the process" opens the step in the process map.
- The chat answers status and update questions instantly from project state, even while a run is busy; other messages go to the coding agent and queue behind an active run.
- The UI never shows model reasoning, commands or raw tool output. File names and contents appear in two places: the Code tab of the Code stage, which lists and opens the files of the generated project folder (never secrets, dependencies or pipeline state; the project's Java package folder is labelled with the project name including hyphens, while paths and the ZIP keep the real folder name), and, under a closed "Technical details" control, the Tests stage, which lists the project's test files and opens them in the same viewer. The Code tab also shows the automatic checks below the explorer, in plain words (a verdict, what was checked, each problem with where it is and how to fix it, what could not run); the rule ids, file names and element ids of a problem sit in a closed "Technical details" per problem, and the button that asks the coding agent to fix them only fills the message box, it never sends.
- One active run per project. Cancel is available.
- Works offline once started: no CDN fonts or scripts.
- Terminology to keep consistent: project, stage, approval, requirements graph, output. Engine-specific terms (BPMN, activity, signal) appear only inside the outputs that use them.
- Not yet decided: how long chat history is kept, and whether any layout beyond a responsive web page is needed on phones.

## Brand Commitments

The product is named "Orkest AI Studio". There is no binding logo, color set, typography or voice; identity is designed from scratch.

## Evidence on Hand

- Realistic sample data comes from a generated project under `projects/<project-slug>/` (plans, requirements graph, generation state, frontend) and its source documents under `BRD/<project-slug>/`, when the computer has one. Both folders are git-ignored.
- Recorded behaviour of the Claude Code CLI (the agent proven so far) in headless mode (event types, permission denials, session resume), captured during planning.
- No production users, analytics, testimonials or brand assets exist. Future work must not fabricate any.

## Product Principles

1. **A terminal is never required.** Everything a person needs to start, steer, approve and review is on screen in their own words.
2. **Show outcomes, hide machinery.** Progress is described as what was achieved ("Reading your requirements"), never as commands, paths or reasoning.
3. **Approval is a decision, not a click.** Each gate states exactly what is being approved, which version, and what happens next.
4. **Status is always one question away.** Where the project stands is answered immediately and truthfully from its state.
5. **Client documents stay local.** Nothing leaves the machine except through the user's own coding agent session; nothing needs the network to render.

## Accessibility & Inclusion

WCAG 2.2 AA is required: full keyboard operation, visible focus, sufficient contrast, reduced motion respected, and screen-reader names for every control and status change.
- Organization Artifacts (Settings): one library for all projects with three groups, Backend skills, Frontend and Rules. People add files or folders, see each file's check result, and remove items later. Skills, design guidance and rules are not entered per project, and the New project form asks for requirements only. Each group takes its real working material as data that is read and never run: Rules take policy documents, data and pages; Backend skills take skill folders with code patterns, configuration and SQL files; Frontend takes brand guidance and a UI template's pages, components and styles. Programs, shell scripts, macro files and archives are refused, and dependency folders such as node_modules are left out. The agent follows the library in every pipeline stage and in the chat. The three groups sit side by side as cards on a wide screen (two across on a tablet, one on a phone).
- Wide screens are used, not centred: pages fill the width at 1920 and 2560 pixels with fluid grids (project cards, organization cards, test scenarios, provider rows) and cap only running text; Save and Undo in Settings stay at the bottom of the screen; unsaved model-provider edits are kept with the app like the other Settings drafts (names, models and addresses only, never a key).
