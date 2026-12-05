# Deploy and start details

## Contents

- [Spring Boot resource tree](#spring-boot-resource-tree)
- [await pi and long-running activities](#await-pi-and-long-running-activities)
- [Watch mode](#watch-mode)

## Spring Boot resource tree

- In projects that keep deployables under `src/main/resources/`, prefer deploying `processes/`, `decisions/`, and `forms/` paths explicitly.
- Avoid deploying the parent `src/main/resources` directory wholesale when it contains non-deployable files (`application.yaml`, `application.properties`, etc.).

Example:

```bash
c8ctl deploy \
  src/main/resources/processes \
  src/main/resources/decisions \
  src/main/resources/forms \
  --profile=<profile>
```

## await pi and long-running activities

`await pi` uses the cluster's start-and-wait REST endpoint, which times out before any single activity that runs longer than the request timeout (LLM agents, slow HTTP calls, user tasks). The timed-out response carries no instance key, so you can't follow up on the partial run. For those processes, use `c8ctl create pi` and poll `c8ctl get pi <key>` until terminal state, or fall back to `c8ctl search pi --state=ACTIVE` to recover the orphaned instance after a failed `await`.

## Watch mode

Auto-redeploy on file changes during local development:

```bash
c8ctl watch ./my-project --profile=<profile>
```

Watches `.bpmn`, `.dmn`, and `.form` files and redeploys on save (`--extensions` adds more).
