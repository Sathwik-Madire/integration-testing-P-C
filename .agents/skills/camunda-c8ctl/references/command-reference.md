# c8ctl Command Reference

Verb-and-resource matrix, resource aliases, common flags. For the full auto-generated reference (every flag of every command), see [the upstream docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/) or run `c8ctl help <command>`.

## Contents

- [Command Structure](#command-structure)
- [Resource Aliases](#resource-aliases)
- [Global Flags](#global-flags)
- [Search and List Flags](#search-and-list-flags)
- [Verb Catalog](#verb-catalog)
- [JSON Mode and AI / Scripting](#json-mode-and-ai--scripting)
- [Default File Extensions](#default-file-extensions)
- [.c8ignore](#c8ignore)
- [Building Blocks and Process Applications](#building-blocks-and-process-applications)
- [Default Plugins](#default-plugins)
- [Debug Mode](#debug-mode)

## Command Structure

c8ctl has two command shapes. Core API commands use `<verb> <resource>`; plugin commands use `<plugin> <subcommand>`.

**Core API** — `<verb> <resource> [args] [flags]`:

```bash
c8ctl list pi                            # verb=list, resource=pi (process-instance)
c8ctl get pi 2251799813685249            # verb=get, resource=pi, key=...
c8ctl complete ut 2251799813685250       # verb=complete, resource=ut (user-task)
c8ctl search inc --state=ACTIVE          # verb=search, resource=inc (incident)
```

**Plugins** — `<plugin> <subcommand> [args] [flags]`. The plugin name is the first token; subcommands are plugin-defined and do not share the core verb/resource grammar:

```bash
c8ctl cluster start                       # plugin=cluster, subcommand=start
c8ctl element-template apply -i <template> <element-id> <bpmn>
c8ctl bpmn lint process.bpmn              # plugin=bpmn, subcommand=lint
c8ctl feel evaluate '1 + 2'               # plugin=feel, subcommand=evaluate
```

Default plugins (`cluster`, `bpmn`, `feel`, `element-template`) ship with c8ctl. See "Default Plugins" below.

## Resource Aliases

| Alias | Resource |
|-------|----------|
| `pi` | `process-instance` |
| `pd` | `process-definition` |
| `ut` | `user-task` |
| `inc` | `incident` |
| `msg` | `message` |
| `var`, `vars` | `variable` |
| `auth` | `authorization` |
| `mr` | `mapping-rule` |
| `ws` | `wait-state` (search only) |

## Global Flags

These work on every command:

| Flag | Description |
|------|-------------|
| `--help`, `-h` | Show help |
| `--version`, `-v` | Show CLI version (or filter by process-definition version on supported commands) |
| `--profile <name>` | Use a specific profile for this command (overrides active profile) |
| `--dry-run` | Preview the API request without executing |
| `--verbose` | Show verbose output |
| `--fields <comma-separated>` | Restrict displayed columns / JSON fields (list/search/get) |
| `--json` | JSON output for this invocation only |
| `--yes`, `-y` | Skip confirmation prompts |

## Search and List Flags

These work on `list` and `search` commands:

| Flag | Description |
|------|-------------|
| `--sortBy <field>` | Sort results by field |
| `--asc`, `--desc` | Sort direction |
| `--limit <n>` | Maximum number of results |
| `--all` | Disable pagination limit (list-only) |
| `--between <range>` | Date range filter (e.g., `7d`, `30d`, `2024-01-01..2024-12-31`) |
| `--dateField <field>` | Date field for `--between` filter |

`search` supports wildcard and case-insensitive variants of most filter flags. For example, `--name=foo` matches exactly; `--iname=foo*` is case-insensitive with a wildcard.

## Verb Catalog

Brief descriptions only. Use `c8ctl help <verb>` for resource-specific flags.

### Inspection

| Verb | Common usage |
|------|--------------|
| `get topology` | Cluster heartbeat: brokers, partitions, replication factor, version |
| `list pd` | Deployed process definitions |
| `list pi` | Running process instances |
| `list ut` | User tasks |
| `list inc` | Incidents |
| `list jobs` | Jobs (filter by `--type`, `--state`) |
| `list profiles` / `plugins` / `users` / `roles` / `groups` / `tenants` | Configuration resources |
| `search pd` / `pi` / `ut` / `inc` / `jobs` / `vars` / `ws` | Search with wildcard and case-insensitive filters (`search variables` also accepted) |
| `get pi <key> [--variables]` | Inspect one instance |
| `get inc <key>` | Inspect one incident |
| `get pd <key> [--xml]` | Inspect one process definition (use `--xml` to dump the BPMN) |
| `get form <key> [--ut \| --pd]` | Inspect the form linked to a user task or process definition |
| `get topology` | Cluster topology |

### Lifecycle (Process Instances)

| Verb | Common usage |
|------|--------------|
| `create pi --id=<bpmn-id> [--variables=...] [--businessId=...] [--awaitCompletion]` | Start a new process instance |
| `await pi --id=<bpmn-id> [--variables=...]` | Shorthand for `create pi --awaitCompletion` (server-side wait) |
| `cancel pi <key>` | Cancel a running instance |
| `set variable <scopeKey> --variables=... [--local]` | Set variables on an element instance (the process instance key for process scope) |

### User Tasks and Jobs

| Verb | Common usage |
|------|--------------|
| `complete ut <key> [--variables=...]` | Complete a user task |
| `activate jobs <type> [--maxJobsToActivate=N] [--timeout=ms] [--worker=name]` | Activate jobs of a type |
| `complete job <key> [--variables=...]` | Complete a job |
| `fail job <key> [--retries=N] [--errorMessage=...]` | Fail a job |
| `update job <key> [--retries=N] [--timeout=ms]` | Change job retries or timeout |

There is no user-task assign/unassign command: `assign` and `unassign` apply to identity resources (role, user, group, mapping-rule); check with `c8ctl help assign`. Assign user tasks in Tasklist or through the REST API.

### Messaging

| Verb | Common usage |
|------|--------------|
| `publish msg <name> [--correlationKey=...] [--variables=...]` | Publish a BPMN message |
| `correlate msg <name> [--correlationKey=...] [--variables=...]` | Publish and wait for correlation |

### Incidents

| Verb | Common usage |
|------|--------------|
| `resolve inc <key>` | Mark an incident as resolved (after fixing the root cause) |

### Deployment and Development

| Verb | Common usage |
|------|--------------|
| `deploy <file>` / `deploy <directory>` | Deploy BPMN/DMN/form resources |
| `run <file> [--variables=...] [--businessId=...]` | Deploy + start in a single step |
| `watch [<directory>] [--extensions=...]` | Auto-redeploy on file save |

### Profiles, Output, Misc

| Verb | Common usage |
|------|--------------|
| `use profile <name>` / `which profile` | Switch / show active profile |
| `remove profile <name>` (alias `rm`) | Delete a c8ctl profile |
| `use tenant <id>` | Switch active tenant |
| `output [text\|json]` | Switch *persistent* session output mode (prefer the `--json` flag per command — see below) |
| `open <app>` | Open Operate / Tasklist / Modeler / Optimize in the browser |
| `completion <shell>` / `completion install` | Shell completion (bash, zsh, fish) |

Profile creation (`add profile`) and plugin management (`load/unload/upgrade/sync/init plugin`) are documented in the [c8ctl docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/).

## JSON Mode and AI / Scripting

For programmatic consumption, request JSON per invocation with the `--json` flag and combine with `--fields` for stable structured output:

```bash
c8ctl list pd --json --fields=key,bpmnProcessId,version,name
c8ctl get pi 2251799813685249 --variables --json --fields=key,state,variables
```

Prefer `--json` (per invocation) over `c8ctl output json` (persistent — mutates `session.json` and leaks across tools and sessions). The `C8CTL_OUTPUT_MODE=json` env var works for the current shell too, but does not survive across separate Bash tool calls in most agent harnesses.

`--dry-run` shows what would be sent without executing — useful for previewing destructive operations before running them.

## Default File Extensions

`deploy` and `watch` scan directories for `.bpmn`, `.dmn` and `.form` by default (a directory deploy lists the skipped `.json`/`.md` files). `--extensions=<ext,...>` adds extensions to that list, `--all-extensions` includes every server-supported type, and `--force` skips extension filtering. Explicit file arguments bypass the allow-list.

## .c8ignore

Directory scans automatically ignore `node_modules/`, `target/`, `.git/`. Add a `.c8ignore` file with `.gitignore` syntax for project-specific patterns:

```gitignore
dist/
build/
**/draft-*.bpmn
!draft-approved.bpmn
```

## Building Blocks and Process Applications

Two folder conventions are recognized during deployment:

- **Building blocks** — folders containing `_bb-` in their name. Deployed first, marked with 🧱 in results.
- **Process applications** — folders containing a `.process-application` marker file. Marked with 📦 in results.

Building-block resources are listed first in deployment results, followed by process-application resources, then standalone resources.

## Default Plugins

c8ctl ships with these plugins pre-loaded — no install step needed. List them with `c8ctl list plugins`:

| Plugin | Provides |
|--------|----------|
| `cluster` | `c8ctl cluster start/stop/status/logs/list/install/...` (local c8run management) |
| `bpmn` | `c8ctl bpmn lint [-q] <file>`, `c8ctl bpmn format [-i] <file>` (both read stdin when no file is given) |
| `feel` | `c8ctl feel evaluate '<expr>' [--var k=v]... [--vars '<json>'] [--engine local] [--tenant <id>]` |
| `element-template` | `c8ctl element-template search/info/get-properties/apply/get/sync` |

For installing or managing additional plugins, see the [c8ctl docs](https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/).

## Debug Mode

c8ctl internals are silent by default. Enable debug output to see what's happening:

```bash
DEBUG=1 c8ctl <command>
C8CTL_DEBUG=true c8ctl <command>
```

Debug output is written to stderr with timestamps, so it doesn't interfere with normal command output or JSON parsing.
