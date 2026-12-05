# C7 Run (Local)

Camunda 7 Run (`camunda-bpm-run`) is the local Camunda 7 distribution that the Camunda 7 engines (`camunda7`, `pega-camunda7`) run their process against. It unpacks into `camunda-bpm-run-<version>` (for example `C:\camunda\camunda-bpm-run-7.24.0`) next to its own `start.bat` / `start.sh` and `shutdown.bat` / `shutdown.sh`. The version must be the project's recorded `engineVersion` (7.24.0 for new projects); Studio says plainly when another version is installed ("installed 7.23.0, but this project needs 7.24.0") and never starts the wrong one.

| Component | URL |
|-----------|-----|
| Web apps (Cockpit, Tasklist, Admin) | http://localhost:8080/camunda/app/ |
| REST API | http://localhost:8080/engine-rest |
| Version (readiness probe) | http://localhost:8080/engine-rest/version |

The port is `camundaRun` in `configuration/ports.json` (8080); `C7RUN_PORT` in the environment or `.env` overrides it for Camunda 7 Run alone (Studio then starts it with `-Dserver.port`). `C7RUN_DIR` points Studio at an install in an unusual place. Both are listed in `.env.example`.

## Default credentials

The distribution ships with the user `demo` and the password `demo` (the Invoice example in the default configuration). They are for this computer only. Change them, or start Camunda 7 Run with its `production.yml` configuration, before anything but this computer can reach it.

## Database

The default configuration (`configuration/default.yml` in the install folder) uses an H2 file database: `jdbc:h2:./camunda-h2-default/process-engine`, a folder `camunda-h2-default` created next to where Camunda 7 Run is started (the install folder). Deployed processes and instances live there and survive a restart. Delete that folder only for a clean start. Configuring another database is a separate task.

## One runtime at a time

Camunda 7 Run and Camunda 8 Run both answer on port 8080 by default, so only one runs at a time. Starting one stops the other first, through the other's own stop (the launcher's `stop`, or `shutdown.bat` / `shutdown.sh`), and the result says so in plain words (`stoppedOther`). A program that is not a Camunda Run and holds the port is never stopped: the start is refused and says what holds the port. Only a process whose command line names an install folder of a Camunda Run is ever ended, and only when the install's own stop did not end it within 30 seconds.

## Lifecycle: ask Studio, never kill

Agents do not start, stop or kill Camunda 7 Run themselves (the tool rules refuse `kill`, `taskkill` and the scripts of the install). Ask Studio, on this computer only:

```
curl -s -m 400 -X POST http://127.0.0.1:<studio port>/api/agent/runtime/c7/<start|stop|restart|status> -H "Origin: http://127.0.0.1:<studio port>" -H "X-Orkest-Agent: $ORKEST_AGENT_SECRET" -H "Content-Type: application/json" -d '{"version":"7.24.0"}'
```

- `start` and `restart` wait until `/engine-rest/version` answers with the version of the install (up to 3 minutes) and report `ready` true or false; `start` refuses when one already runs.
- `stop` runs `shutdown.bat` / `shutdown.sh`; `status` only asks.
- The body names at most a `version` (such as `7.24.0`); no path and no setting is accepted. Studio's address and port are in the first prompt of the run.
- The same actions are the Start, Stop and Restart buttons on a project's Live run page, which also shows what runs and whether it is the version the project needs.

Starting by hand (a person, not an agent): run `start.bat` (Windows) or `start.sh` in the install folder; with no argument it also opens the welcome page in a browser. `start.bat --detached` starts it without the browser, which is what Studio does.

## Java

Camunda 7 Run 7.24 needs Java 17 or newer (Java 21 is what Orkest builds with); set `JAVA_HOME` so the scripts use the intended one.

## Worker and application settings

A Spring Boot application with its own embedded engine does not need Camunda 7 Run to run its process; it is used for the live run and the checks against a real engine. An external task worker or REST client reaches it at `http://localhost:8080/engine-rest`; the default configuration has no REST authentication, so keep it to this computer.
