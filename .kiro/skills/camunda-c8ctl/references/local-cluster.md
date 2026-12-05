# Local Cluster (c8ctl cluster)

Reference for the `c8ctl cluster` command group — c8ctl's default plugin that wraps [c8run](https://docs.camunda.io/docs/self-managed/setup/deploy/local/c8run/) to provide a one-command local Camunda 8 cluster.

## Contents

- Why c8ctl cluster over direct c8run
- Commands
- Version Aliases
- Cache Locations
- What's Running
- Common Workflows
- Connector Secrets
- Requirements
- Supported Platforms

## Why c8ctl cluster Over Direct c8run

c8run is a standalone Camunda distribution. `c8ctl cluster` is a thin wrapper that:

- Downloads the right binary for your platform (macOS x86_64/aarch64, Linux x86_64/aarch64, Windows x86_64) from the Camunda Download Center
- Caches binaries locally so repeat starts are instant
- Manages start/stop lifecycle and exposes a status check
- Resolves friendly version aliases (`stable`, `alpha`, a rolling `<major>.<minor>`)
- Surfaces logs without you needing to know where c8run wrote them

Use `c8ctl cluster` when you want a local cluster for development. Use raw c8run if you need full control over the distribution layout.

## Commands

| Command | Purpose |
|---------|---------|
| `c8ctl cluster start [version]` | Start the cluster. Defaults to `stable`. |
| `c8ctl cluster start --debug` | Start with raw c8run logs streamed to stderr |
| `c8ctl cluster stop` | Gracefully stop the running cluster |
| `c8ctl cluster status` | Report whether a cluster is running, with connection details |
| `c8ctl cluster logs` | Stream `camunda.log` and `connectors.log` (`tail -f`) |
| `c8ctl cluster list` | List locally cached versions and current alias resolutions |
| `c8ctl cluster list-remote` | List all versions available on the download server |
| `c8ctl cluster install <version>` | Download a version without starting it (pre-cache) |
| `c8ctl cluster delete <version>` | Remove a cached version to reclaim disk space |

## Version Aliases

`stable` and `alpha` are resolved dynamically by querying the Camunda Download Center, so you always get the latest available without waiting for plugin updates.

| Alias | Resolves to |
|-------|-------------|
| `stable` | Highest minor release that is GA |
| `alpha` | Highest minor release overall, including pre-releases |

A `<major>.<minor>` is a rolling reference — the download server's directory for that minor updates in place with new patch releases. The project rule is to start only the project's own minor, never `stable` or `alpha` (SKILL.md, Local Cluster).

If the download server is unreachable, aliases fall back to the values shipped in the plugin's `package.json`.

### `start` vs `install` Update Behavior

- **`start`** uses the local version if available. A non-blocking remote check runs in the background — if a newer rolling release exists, a hint is printed (e.g. `A newer server version is available. Install it with: c8ctl cluster install <minor>`). If the network is unreachable, the hint is silently skipped.
- **`install`** always checks the remote for a newer rolling release (via ETag comparison) and re-downloads if one is available.

## Cache Locations

| Platform | Path |
|----------|------|
| macOS | `~/Library/Caches/c8run/` |
| Linux | `~/.cache/c8run/` |
| Windows | `%LOCALAPPDATA%\c8run\cache\` |

Override with the `C8RUN_CACHE_DIR` environment variable.

## What's Running

After `c8ctl cluster start`, the local cluster exposes:

- Orchestration Cluster REST API, Operate, Tasklist and Identity (if enabled), at the addresses in `.claude/docs/env-c8run.md`.

c8ctl's default localhost fallback (the local REST address) means commands work without a profile against a freshly-started local cluster.

For interactive local sessions where the user can see a browser, `c8ctl open` launches the web apps:

```bash
c8ctl open operate
c8ctl open tasklist
c8ctl open modeler   # opens Camunda Modeler in the browser if available
c8ctl open optimize
```

An agent should *offer* these to the user rather than run them unprompted — in sandboxed or remote sessions `open` has no effect. A typical pattern: after starting a process instance, surface the Operate URL and ask the user whether to open it.

## Common Workflows

### Preflight: reuse an existing local cluster

```bash
c8ctl get topology   # answers with the brokers when a cluster runs; an error means none does 
```

If this returns `200`, a local cluster is already serving requests and you can skip `c8ctl cluster start`.

### First-time local setup

```bash
# One command — downloads binary, starts cluster, waits until healthy
c8ctl cluster start
c8ctl get topology   # confirm it's alive
```

### Java shim pitfall (asdf / mise)

`c8ctl cluster start` runs c8run as a child process. In non-interactive shells, tool-manager shims can make `java -version` succeed while `JAVA_HOME` is still unset for child processes, which can cause startup failures.

If Java is managed by asdf or mise and startup fails unexpectedly, set `JAVA_HOME` explicitly before starting the cluster:

Find the JDK folder (`asdf where java` or `mise where java`), set `JAVA_HOME` to it (PowerShell: `$env:JAVA_HOME = "<folder>"`; bash: `export JAVA_HOME=<folder>`), then run `c8ctl cluster start`.

### Switching between rolling minors

```bash
c8ctl cluster stop
c8ctl cluster start <minor>    # rolling — picks up patches
```

### Pinning to an exact build for reproducibility

```bash
c8ctl cluster start <major.minor.patch[-prerelease]>
```

### Updating a cached rolling release

```bash
c8ctl cluster install <minor>    # re-checks remote, re-downloads if newer
c8ctl cluster start <minor>      # uses the freshly-cached version
```

### Troubleshooting a failed start

**Windows: c8run 8.10 fails when the user profile path contains a space.** The symptom is `Cluster did not become ready within timeout`, and `log\camunda.log` has a single line ending in `java.exe""=="" was unexpected at this time.`

- **Cause:** c8run 8.10 passes its bundled JRE path to `camunda-zeebe-<ver>\bin\camunda.bat` already quoted, and line 83 (`if "%JAVACMD%"=="" set JAVACMD=java`) quotes it a second time. With a space in the path (e.g. `C:\Users\first last\...`), cmd.exe can't parse the line.
- **Fix:**
  1. Back up `camunda.bat`, then change that line to `if not defined JAVACMD set JAVACMD=java`. It means the same thing and is safe with spaces.
  2. Run `c8ctl cluster start <minor>` again.
- Re-apply the fix after any re-download of c8run (`c8ctl cluster install`).

```bash
c8ctl cluster status                # is it actually running?
c8ctl cluster logs                  # check Camunda log output
c8ctl cluster start --debug         # stream raw c8run output on next attempt
```

## Connector Secrets

Under Orkest AI Studio, make and load no secrets file: the person types each value under Environment variables and a restart through Studio passes it to Camunda (`.claude/standards/required-env.md`). The file steps below are for work outside Studio.

c8run resolves `{{secrets.FOO}}` from the env var `SECRET_FOO` — the `SECRET_` prefix is stripped at lookup. Local secrets live in a `.env` file with the prefix in each key:

```env
SECRET_ANTHROPIC_API_KEY=sk-ant-...
SECRET_SLACK_OAUTH_TOKEN=xoxb-...
```

Ask the user where they keep this file before working with it. If they have no preference, default to `connector-secrets.env` at the project root, plus a committed sibling `connector-secrets.example.env` listing expected keys with placeholder values.

**Never commit the real secrets file** — suggest the user adds it to `.gitignore`. **Never read its contents** — it may hold real values, and reading risks leaking them into commits, PRs, or chat. The example file is safe to read and write.

When a process needs a secret the user hasn't provided:

1. Add `SECRET_FOO=PLACEHOLDER` for each required key to the example file.
2. If the real file doesn't exist, create it by copying the example.
3. Tell the user which keys need real values and ask them to fill the real file.

Load secrets before starting the cluster:

```bash
set -a; source connector-secrets.env; set +a   # or the path the user chose
c8ctl cluster start
```

c8run reads the environment once at startup. After adding or changing keys in the secrets file, stop and restart the cluster (`c8ctl cluster stop && set -a; source connector-secrets.env; set +a && c8ctl cluster start`) — a running cluster will not pick up new values.

### Centralized secrets on c8run 8.10 (`camunda.secrets.*`)

The flow above serves **connector** secrets (`{{secrets.FOO}}`, legacy syntax). On 8.10 clusters, engine-side secrets are also available, referenced in BPMN input mappings as `=camunda.secrets.FOO`. On c8run 8.10 they are managed with:

```bash
./c8run secrets set FOO          # prompts for the value; never pass real values on the command line in shared logs
./c8run secrets list
./c8run secrets path             # where the local secret files live
./c8run secrets delete FOO
./c8run secrets import <file>
c8ctl cluster secrets --c8-version <minor> list
```

Environment: `C8RUN_SECRETS_MODE=local|external`, `C8RUN_SECRETS_DIR`, `C8RUN_SECRETS_CACHE_TTL` (default `20m`). The same "never read or commit the real values" rule applies. Physical tenants need c8run 8.10.3+.

On Self-Managed, one store is configured per physical tenant, with id `default`: `camunda.secrets.stores.file.default.path`, `camunda.secrets.stores.aws.default.*` (AWS Secrets Manager) or `camunda.secrets.stores.gcp.default.*` (GCP Secret Manager). HashiCorp Vault and Azure Key Vault are not supported yet.

## Requirements

- **Java**: c8run up to 8.9 requires JRE 21+ on the local machine (downloaded separately or installed via your package manager / SDKMAN). c8run 8.10 bundles its own Java runtime.
- **Disk**: ~1–2 GB per cached version.
- **Ports**: the application and management ports in `.claude/docs/env-c8run.md`. If another process holds one, `c8ctl cluster start` fails — free the port or move the conflicting process.

## Supported Platforms

- macOS (x86_64, aarch64)
- Linux (x86_64, aarch64)
- Windows (x86_64)
