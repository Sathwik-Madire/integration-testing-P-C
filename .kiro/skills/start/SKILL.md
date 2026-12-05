---
name: start
license: Proprietary
compatibility: Requires c8ctl (local Camunda 8 Run), Java and Maven for the backend, Node.js for the UI, and PostgreSQL when the project persists data.
description: "Starts the local Camunda 8 stack in order (PostgreSQL, Camunda 8 Run, Spring Boot backend, React UI) with readiness probes, then a sample process instance. Use when the user wants to run or launch the application locally or find which layer is down. Not for SaaS or shared clusters."
argument-hint: "[process id and input, or 'stack' to start servers only]"
---

# Start Full Stack (`/start`)

Start the local Camunda 8 stack in dependency order. Local development only: never start instances against a shared cluster. For Stage 8 of a Camunda 7 to 8 migration (`/migrate-c7-to-c8`) read [references/migration-mode.md](references/migration-mode.md) instead of the phases below.

Where the values come from (read them, never assume them):

| Value | Source |
|---|---|
| Camunda 8 Run addresses, health URL, how to start it | `.claude/docs/env-c8run.md` and the `camunda-c8ctl` skill; the project's Camunda version is `engineVersion` in `engine.js status --project projects/<slug> --json` |
| Database host, port, name, user | `spring.datasource.*` in `projects/<slug>/backend/src/main/resources/application*.yaml` |
| Backend and UI start commands, ports, health address | `projects/<slug>/.agents/live-urls.json` when it exists, else the project's `README`, `pom.xml` and `package.json`; the rules are `.claude/standards/live-urls.md` |

Every server below is a long-running process: start it as a background task, never in the foreground of your session. Keep a list of what you started; the last step touches only that list.

## Checklist

```
- [ ] 1 PostgreSQL answers (only if the project persists data)
- [ ] 2 Camunda 8 Run answers on its health URL
- [ ] 3 Backend printed "Started" and one worker line per job type
- [ ] 4 UI answers on its address
- [ ] 5 One process instance ran (skip when the argument is "stack")
- [ ] 6 Addresses reported and recorded; what you started is listed
```

## Phase 1: PostgreSQL

1. Read the datasource settings. No `spring.datasource` entry means the project does not persist: skip the phase.
2. Probe: `pg_isready -h <host> -p <port>` (or `psql -h <host> -p <port> -U <user> -d <db> -c "SELECT 1;"`). Exit 0 or a `1` row means up.
3. If it is down, use the project's `backend.prerequisites` command from `live-urls.json` when there is one; otherwise start the PostgreSQL service with the operating system's service manager. If you cannot tell which service, ask the person once. Never install a database or create one. Probe again, up to 30 s.
4. Failure: still down after that means stop here and report the probe output; the later phases cannot work.

## Phase 2: Camunda 8 Run

1. Probe the topology address of `.claude/docs/env-c8run.md` (REST API base plus `topology`) or run `c8ctl get topology`. `200` (or a topology answer) means up.
2. If not up, start the install that matches the project's Camunda version with the `camunda-c8ctl` skill (local profile) and poll every 10 s for up to 3 minutes.
3. Failure: if the port is taken but the topology does not answer, ask the person to stop the other program; if it never answers, read the cluster log and continue with `fix-error` (section 1).

## Phase 3: Backend

1. Start `mvn spring-boot:run` in `projects/<slug>/backend` as a background task (keep any `-D` property quoted, `.claude/standards/live-urls.md`).
2. Poll its output every 5 s for up to 2 minutes for `Started` and one `Starting job worker` line per job type.
3. Failure branches:
   - No `Started` line but a stack trace: read the first `Caused by`; a refused database connection returns to Phase 1, a refused cluster connection to Phase 2, anything else goes to `fix-error`.
   - `Port ... already in use`: the previous run is still alive; reuse it if its health address answers, otherwise ask the person to stop it or pass another port.
   - `Started` but no worker line: the job types in the BPMN and the `@JobWorker` types differ; `fix-error` (section 2).

## Phase 4: Frontend UI

1. Start `npm run dev` (or the command from `live-urls.json`) in `projects/<slug>/frontend` as a background task.
2. Request the address it prints (`c8ctl get topology` for the cluster) every 3 s for up to 30 s until it answers `200`.
3. Failure branches: missing `node_modules` means run `npm install` once and start again; a taken port is handled as in Phase 3; a page that answers but whose API calls fail means check the backend address and the CORS settings (`new-api`).

## Phase 5: Representative process run

If the argument is `stack`, stop after Phase 4. Otherwise deploy `projects/<slug>/resources/` and start one instance with the `camunda-process-mgmt` skill, using the process id and input from the arguments, or the start fields of the approved plan. Inspect it in Operate (address from `env-c8run.md`). An incident goes to `fix-error` (section 3).

## Finish

Report every address only after a check returned `200` in this turn and record them as `.claude/standards/live-urls.md` says. State which servers you started and how to stop them. Leave them running when the person asked for a live run; otherwise stop the background tasks you started.
