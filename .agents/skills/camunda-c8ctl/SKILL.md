---
name: camunda-c8ctl
license: Proprietary
compatibility: Requires c8ctl and Node.js; a local Camunda 8 Run cluster or a configured profile for cluster commands.
description: |
  Runs c8ctl, the Camunda 8 CLI: readiness check, local cluster (c8run), connection profiles, connector secrets, JSON output. Use when a camunda-* skill needs c8ctl, it or a plugin is missing, or a cluster must start. Not for BPMN (camunda-bpmn) or deploying instances (camunda-process-mgmt).
---

# Camunda c8ctl CLI

Install and use [c8ctl](https://github.com/camunda/c8ctl) — the minimal-dependency CLI for Camunda 8.8+ — for connecting to clusters, deploying resources, and managing process automation. c8ctl is the foundation for the other camunda-* skills (`camunda-bpmn`, `camunda-connectors`, `camunda-feel`, `camunda-process-mgmt`, `camunda-ai-agents`).

## Prerequisites

- **Node.js 22.18.0 or later** (native TypeScript support); installing it locally: **camunda-development**.
- The c8ctl version must support the project's BPMN lint ruleset; that rule is owned by **camunda-bpmn**.

## Who uses which command

`camunda-bpmn` (`bpmn lint`), `camunda-connectors` and `camunda-ai-agents` (`element-template ...`), `camunda-feel` (`feel evaluate`), `camunda-process-mgmt` (deploy, run, watch, list, search, complete, resolve ...).

## Instructions

### Install and verify

Install c8ctl globally from npm. The other camunda-* skills depend on the `bpmn`, `element-template`, and `feel` plugins, which ship with c8ctl 3.0.0 and later. After installation, both `c8ctl` and the shorter alias `c8` are available; the other camunda-* skills use the `c8ctl` form.

```bash
npm install -g @camunda8/cli@4.6.1   # a pinned version; change it here when you upgrade on purpose
```

Run this readiness check first, and again after any install, to confirm the machine is ready (it is also the onboarding check for a new user):

```bash
# Required runtime and CLI
node --version 2>/dev/null || echo "NOT FOUND"
c8ctl --version 2>/dev/null || echo "NOT FOUND"

# Required default plugins for camunda-* skills
c8ctl bpmn --help >/dev/null 2>&1 && echo "bpmn: OK" || echo "bpmn: MISSING"                                  # camunda-bpmn
c8ctl element-template --help >/dev/null 2>&1 && echo "element-template: OK" || echo "element-template: MISSING"  # camunda-connectors, camunda-ai-agents
c8ctl feel --help >/dev/null 2>&1 && echo "feel: OK" || echo "feel: MISSING"                                  # camunda-feel

# Optional: current active profile and local cluster
c8ctl which profile 2>/dev/null || echo "no active profile"
c8ctl cluster status 2>/dev/null || echo "local cluster: not running"
```

- Node.js and c8ctl are required (Node per Prerequisites). If either is missing or too old, install or upgrade before continuing.
- A missing default plugin means c8ctl is too old. **Ask the user to confirm before installing or upgrading** (never unprompted), then run `npm install -g @camunda8/cli@4.6.1`.
- A missing profile or local cluster is not an error; it only means profile or cluster setup is still pending.

### Pick a Cluster

c8ctl needs a cluster to talk to. Before configuring a profile, **ask the user which cluster they want to use**:

1. **Local development cluster** (c8run) — recommended default for new projects, experiments, and local iteration. c8ctl can download, start, and manage c8run for you. See "Local Cluster" below.
2. **Camunda 8 SaaS** — managed cluster in Camunda's cloud. The user provides client credentials.
3. **Self-Managed** — a Camunda 8 cluster the user runs themselves (Kubernetes, Docker Compose, etc.). The user provides the base URL and (if secured) OAuth credentials.
4. **Camunda Modeler profile** — if the user has Camunda Desktop Modeler installed with a configured connection, c8ctl auto-imports those profiles. Use them with the `modeler:` prefix (e.g., `modeler:Local Dev`).

If the user hasn't decided and is doing local development, **suggest local c8run** — it has zero setup cost beyond `c8ctl cluster start`.

### Local Cluster (c8ctl cluster)

c8ctl ships with a default `cluster` plugin that wraps [c8run](https://docs.camunda.io/docs/self-managed/setup/deploy/local/c8run/). It downloads, starts, and stops a local Camunda 8 cluster for you.

Before starting a new local cluster, run a quick preflight so you don't restart unnecessarily and you catch Java/runtime issues early:

```bash
# Is a local cluster already responding?
c8ctl get topology   # answers with the brokers when a cluster runs; an error means none does 

# Is Java available (c8run's Java requirement: references/local-cluster.md, Requirements)?
java -version
```

- If topology returns `200`, a local cluster is already running; continue with your task.
- If Java is missing or too old, install the Java version named in the c8run requirements first.
- In some non-interactive shells, `java -version` can work while `JAVA_HOME` is still unset (common with `asdf`/`mise` shims). If startup fails even though Java is installed, set `JAVA_HOME` explicitly before `c8ctl cluster start`:

Find the JDK folder (`asdf where java` or `mise where java`), then set `JAVA_HOME` to it (PowerShell: `$env:JAVA_HOME = "<folder>"`; bash: `export JAVA_HOME=<folder>`).

**Examples**:

```bash
# Start the minor of the project's Camunda version (rolling release, auto-updates patches; downloads on first run).
# Rule: always pass the project's minor; never start the latest or another version.
c8ctl cluster start <minor of the project's version>

# Start a specific full version (form only; the same rule applies)
c8ctl cluster start <major.minor.patch[-prerelease]>

# Check status (running? what version? connection details?)
c8ctl cluster status

# Verify the cluster is responding after start
c8ctl get topology

# Stream logs
c8ctl cluster logs

# Stop the cluster
c8ctl cluster stop
```

The local addresses (REST, Operate, Tasklist, gRPC) are in `.claude/docs/env-c8run.md`. With no profile configured, c8ctl falls back to the local REST address, so most commands work against a freshly started local cluster.

For full c8ctl cluster command reference (list, install, list-remote, delete, cache locations, version aliases), see `references/local-cluster.md`.

### Connect: Profiles

Profiles store cluster connection details. c8ctl ships a built-in profile for the local c8run cluster (name and address: `references/profiles.md`, Default Local Profile), so no setup is needed for local work; pass it explicitly. Camunda Desktop Modeler profiles are auto-imported with a `modeler:` prefix.

For OAuth-secured clusters (SaaS or Self-Managed), profile setup is a one-time human task — see the [c8ctl docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/) for `add profile` flags and credential handling. Don't run `add profile` on the agent's initiative; ask the user to configure profiles before using this skill.

Use already-configured profiles:

```bash
# Switch the active profile
c8ctl use profile <profile>

# Show the current active profile
c8ctl which profile

# List all profiles (includes Camunda Modeler profiles with `modeler:` prefix)
c8ctl list profiles

# Use a Modeler profile
c8ctl use profile "modeler:Local Dev"

# One-off override for a single command (active profile unchanged)
c8ctl list pi --profile=<profile>
```

For multi-tenancy, credential resolution order, and Modeler integration details, see `references/profiles.md`.

### Safety: target the right cluster

c8ctl resolves cluster connections via the globally-active profile by default. That's risky: the active profile might still point at production or staging from a previous session, and a cluster-touching command will silently target it.

**Always pass `--profile=<name>` explicitly on commands that touch a cluster**, especially mutating ones (`deploy`, `run`, `cancel`, `resolve`, `complete`, `publish`, `watch`). Read-only commands (`get`, `list`, `search`, `feel evaluate`) are safer but the same discipline keeps the transcript auditable and prevents a forgotten `c8ctl use profile prod` from silently steering the next command.

Session opener: before doing any cluster-touching work, run `c8ctl which profile` and confirm with the user. If the active profile name suggests a shared environment (production, staging, live, SaaS, a customer name), **ask before acting** — don't assume that profile is intended for the current work.

For local-development work pass the built-in local profile explicitly — don't inherit whatever profile a previous project left active.

`c8ctl cluster start/stop/status/logs` are unaffected: they operate on the local c8run process directly, not via a profile.

### Use the CLI

c8ctl has two command shapes:

- **Core API commands** follow `<verb> <resource>` — `list pi`, `get inc <key>`, `complete ut <key>`. Resources have short aliases (`pi` = process-instance, `pd` = process-definition, `ut` = user-task, `inc` = incident, `msg` = message).
- **Plugin commands** follow `<plugin> <subcommand>` — `cluster start`, `element-template apply`, `bpmn lint`, `feel evaluate`. The plugin name is the first token; subcommands are plugin-defined.

Quick tour (examples omit `--profile=<name>` for brevity — pass it explicitly per the Safety rule above):

```bash
# Inspect the cluster
c8ctl get topology
c8ctl list pd                                  # deployed process definitions
c8ctl list pi                                  # running process instances
c8ctl search inc --state=ACTIVE                # active incidents

# Develop / deploy
c8ctl deploy ./process.bpmn                    # deploy a single resource
c8ctl deploy ./my-project                      # deploy a directory (.bpmn/.dmn/.form by default; supports _bb-* and .process-application)
c8ctl run ./order.bpmn --variables='{"orderId":"42"}'   # deploy + start in one step
c8ctl watch                                    # auto-redeploy on file save
c8ctl await pi --id=order-process --variables='{"orderId":"42"}'   # create + block until completion

# Operate
c8ctl get pi 2251799813685249 --variables      # inspect an instance
c8ctl complete ut 2251799813685250 --variables='{"approved":true}'
c8ctl publish msg payment-received --correlationKey=order-42
c8ctl set variable 2251799813685249 --variables='{"x":1}'   # set variables on an element instance (scope key)
c8ctl resolve inc 2251799813685251
c8ctl cancel pi 2251799813685249
```

For the full verb/resource matrix, plugin commands, and resource-specific flags, see `references/command-reference.md`.

### Output Modes (for AI / scripting)

For AI-driven and scripted use, request JSON per command and combine with `--fields` for stable structured output:

```bash
# Per-command JSON (deterministic, does not mutate session state)
c8ctl list pd --json --fields=key,bpmnProcessId,version,name

# Preview an API request without executing it
c8ctl deploy ./process.bpmn --dry-run

# Pagination / sort (on list and search commands)
c8ctl list pi --limit=50 --sortBy=startDate --desc
```

Prefer the per-invocation `--json` flag over `c8ctl output json` — the latter mutates `session.json` and leaks across other tools and sessions. The `C8CTL_OUTPUT_MODE=json` env var works for the current shell too, but shell state does not persist across separate tool calls in most agent harnesses, so an `export` in one step won't carry to the next. Always pass `--json` on the command itself when you need structured output.

### Plugins

Default plugins (`cluster`, `bpmn`, `feel`, `element-template`) ship pre-loaded with c8ctl — no install step needed. List them with `c8ctl list plugins`. For installing or managing additional plugins, see the [c8ctl docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/).

Don't run `c8ctl load plugin` on the agent's initiative — plugin code runs in the c8ctl runtime with full access to the active profile. Ask the user to install plugins themselves.

### Troubleshooting

- **`c8ctl: command not found`** (or `c8: command not found`) — npm's global bin directory isn't on `PATH`. Run `npm config get prefix` and add `<prefix>/bin` to `PATH`.
- **`Node.js version too old`** — upgrade to the Node version in Prerequisites with `nvm` or `asdf`.
- **Local cluster won't start** — check `c8ctl cluster status` and `c8ctl cluster logs`. Common causes: the REST port already in use, Java missing, insufficient disk space for the binary download.
- **`c8ctl cluster start` reports "port in use" but the port is actually free** (`lsof`/`nc` show nothing listening) — sandboxed environments that block socket binding (some coding-agent harnesses, restricted container modes, macOS App Sandbox) surface this way. Ask the user to run `c8ctl cluster start` directly in their host terminal (outside the agent sandbox).
- **c8ctl can't write to its default data directory** (sandboxed agents, restricted filesystems) — set `C8CTL_DATA_DIR=<writable-path>` before invoking c8ctl.
- **OAuth errors against SaaS** — verify the profile is configured correctly. The cluster URL for SaaS is the *Zeebe REST address*, not the dashboard URL. See the [c8ctl docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/) for OAuth flags.

## References

- [local-cluster.md](references/local-cluster.md): read to manage the local cluster (all `c8ctl cluster` commands, version aliases, cache, Windows start failure, connector and 8.10 secrets, requirements).
- [profiles.md](references/profiles.md): read for profile types, Modeler profiles, tenant and credential resolution, OAuth troubleshooting.
- [command-reference.md](references/command-reference.md): read for the full verb/resource matrix, aliases, search and global flags, `.c8ignore`, default plugins.
