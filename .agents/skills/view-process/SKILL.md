---
name: view-process
license: Proprietary
compatibility: Requires Node.js.
description: "Launches a browser viewer for a Camunda .bpmn, .dmn or .form file, or builds the requirements-graph HTML page from a req-graph.json. Use when the user wants to see, open or render a diagram, decision table, form or graph, or Stage 1 needs the graph page. Not for editing models (use camunda-bpmn)."
argument-hint: "[.bpmn, .dmn, .form file, or *-req-graph.json]"
---

# View Process

$ARGUMENTS

The file extension selects the viewer: `.bpmn` (bpmn-js), `.dmn` (dmn-js), `.form` (form-js), `*-req-graph.json` (standalone requirements-graph page). To compare a Camunda 7 diagram with its Camunda 8 conversion, or to view a migration inventory (`/migrate-c7-to-c8`), read [references/migration-mode.md](references/migration-mode.md).

## Steps

1. Take the file from the arguments. If none was given, list the candidates under `projects/<slug>/resources/` and `projects/<slug>/requirements/` and ask which one. If the file does not exist or has another extension, say so and stop; the viewer exits 1 in both cases.
2. **Requirements graph:** `node .claude/skills/view-process/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open` writes `<slug>-requirements-graph.html` beside the graph (self-contained, no server or CDN). `--output <path.html>` changes the location; omit `--no-open` only when a person is at the screen. The command ends by itself: report the HTML path.
3. **BPMN, DMN or form:** the viewer is a server that does not end by itself.
   - Start it as a background task, never in the foreground of your session: `node .claude/skills/view-process/scripts/viewer/serve.js <file> --no-open`. With `--no-open` it stops itself after 60 s; add `--keep-alive` only when the person asked to keep it open. Without `--no-open` it opens the browser and runs until stopped.
   - Read the address from its first output lines (`Camunda Viewer running at <url>`); do not assume a port. Request that address (any HTTP client you may use) until it answers `200`, giving up after 15 s.
   - If it exits with a listen error, the port is taken: set `VIEWER_PORT` to a free port and start again.
   - Report the address only after the check answered `200` in this turn.
4. Stop the viewer when the person is done (stop the background task). The viewer pages load their libraries from a CDN: with no network the page stays blank, so say so instead of reporting a rendering problem.

Pipeline runs follow the same rule: never leave a viewer server running at the end of an answer.
