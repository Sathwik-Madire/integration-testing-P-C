# Starting the migrated solution (Stage 8, runtime verification)

Loaded by `/migrate-c7-to-c8` Stage 8 (`.claude/skills/migrate-pipeline`).

Goal: a running local cluster and the migrated app, so `runtime_smoke.py` can run the `testScenarios[]` (a prototype check, not production proof). Local development only: never start instances against a shared cluster.

Inputs: `projects/<slug>/resources/`, `projects/<slug>/app/`, `projects/<slug>/migration/<slug>-migration-bindings.json` (`testScenarios[]`), optionally `projects/<slug>/migration/<slug>-c7-baseline.json`. Output: `projects/<slug>/migration/<slug>-runtime-evidence.json`.

Addresses: the cluster's REST, Operate, Tasklist and gRPC addresses are in `.claude/docs/env-c8run.md` (`<REST base>` below is its REST API address, ending with `/`); the app's port is `server.port` of `.claude/skills/c8-worker-app/references/application-template.yaml` (`<app port>`). Keep a list of what YOU started, so the last step only touches those.

## Steps

1. **Check the cluster**: `c8ctl get topology` answers with the brokers when it is up: go to step 3.
2. **Start the cluster if it is down**: with the `camunda-c8ctl` skill, `c8ctl cluster start <target minor>` (local Camunda 8 Run with the local profile; the first run downloads it, so tell the user before starting). Poll step 1 every 10 seconds for up to 3 minutes: expect `200`. If it fails, see the table below, then `fix-error` (migration mode, layer `app`).
3. **Build the app**: `<mvn> -q -DskipTests -f projects/<slug>/app/pom.xml package` exits 0 and `projects/<slug>/app/target/<slug>-app-*.jar` exists. `<mvn>` is `$ORKEST_MVN`, else `mvn` on the PATH, else `.tools/maven/*/bin/mvn(.cmd)` (the same lookup as `find_mvn` in `.claude/skills/c7-delegate-to-worker/scripts/code_gate.py`). With no Maven, ask the user; never guess a download. A build failure goes to `fix-error`.
4. **Run the app** in the background on its port: `java -jar projects/<slug>/app/target/<slug>-app-<version>.jar` (on `<app port>`). Wait for `Started` and one registration line per `@JobWorker`. If that port is taken, pass `--server.port=<free port>`. Optional health check: `curl -s localhost:<app port>/actuator/health`, only when the app has actuator (the pom template includes it for web apps only). If it does not start: `fix-error`, layer `app`.
5. **Smoke**: `python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py --project projects/<slug> --deploy` (add `--baseline projects/<slug>/migration/<slug>-c7-baseline.json` when that file exists) exits 0 with every scenario `PASSED`. `--deploy` deploys every `.bpmn`, `.dmn` and `.form` in `resources/`. A failing scenario goes to `fix-error` with the printed log line.
6. **Finish**: re-run `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug>` so direction 9 sees the new runtime evidence. Stop the cluster you started with `c8ctl cluster stop` (leave one that was already running). The guard refuses `kill`, so run the app as a managed background task so the harness ends it, or tell the user how to stop it.

Report addresses only after a request returned 200 in this turn, and record them as `.claude/standards/live-urls.md` says (Operate and Tasklist addresses from `.claude/docs/env-c8run.md`).

## Cluster problems

| Symptom | Action |
|---|---|
| A cluster port of `.claude/docs/env-c8run.md` is already in use | Another cluster or Camunda 8 Run is running: if the topology answers `200`, reuse it; otherwise ask the user to stop the holder |
| Topology never answers `200` | `c8ctl cluster logs`; give it the full 3 minutes first |
| 401 or 403 from the REST API | the profile or the unprotected-API setting does not match the app's `camunda.client.auth.method` |

## Done when

- The topology probe of step 1 returned `200` during the run.
- `python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py ...` exited 0 and the runtime evidence file has `"status": "passed"` per scenario.
- What this skill started has been stopped, or the user asked to leave it running.
