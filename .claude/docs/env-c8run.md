# C8 Run (Local)

| Component | URL |
|-----------|-----|
| REST API | http://localhost:8080/v2/ |
| MCP Server | http://localhost:8080/mcp/cluster (built-in, enabled by default) |
| Operate | http://localhost:8080/operate |
| Tasklist | http://localhost:8080/tasklist |
| Zeebe gRPC | localhost:26500 |

No authentication.

MCP setup (Claude Code):
```
claude mcp add camunda --transport http http://localhost:8080/mcp/cluster
claude mcp add camunda-docs --transport http https://camunda-docs.mcp.kapa.ai
```

Worker env vars:
```
ZEEBE_REST_ADDRESS=http://localhost:8080
ZEEBE_GRPC_ADDRESS=grpc://localhost:26500
CAMUNDA_AUTH_STRATEGY=NONE
```

Java (`application.yaml`):
```yaml
camunda:
  client:
    mode: selfManaged
    zeebe:
      enabled: true
      gateway-url: http://localhost:26500
      base-url: http://localhost:8080
```

REST connectors can reach `http://localhost:*` directly.

### Connector Secrets

On C8 Run 8.9.19 (connector runtime 8.9.10, tested 2026-10-25) the connector runtime exposes only environment variables that start with `SECRET_`: `{{secrets.OPENAI_API_KEY}}` resolves to the env var `SECRET_OPENAI_API_KEY`. A variable named `OPENAI_API_KEY` is rejected and the job fails with "Secret with name 'OPENAI_API_KEY' is not available" (the runtime log says "Rename it to 'SECRET_OPENAI_API_KEY'"). Other versions may differ: the log names the variable it expected. See `docs/provider-failover.md`.

**Important:** Studio reads credentials only from its secret store (never from `.env`, its own environment or Windows settings) and gives them to Camunda 8 Run as `SECRET_<NAME>`. The env var must be in the connector runtime's process environment. Under Orkest AI Studio, start or restart C8 Run through Studio: it adds `SECRET_<NAME>` for each name the project's BPMN uses and its required-env file declares, and the `SECRET_` values saved for all projects, so restart after a value is saved. Without Studio, ensure the shell that starts C8 Run has the var loaded (e.g., `source ~/.zprofile` first, or add to `~/.zshrc`). Vars set only in a Node.js `.env` file or in `connectors-application.properties` as Spring properties are **not** visible as connector secrets — only OS environment variables work.

The `CAMUNDA_CONNECTOR_SECRET_` prefix does **not** work by default; the default prefix is `SECRET_`.

### Known Issues

| Version | Issue | Workaround |
|---------|-------|------------|
| 8.9.0-alpha4 | Webhook connector version conflicts: redeploying BPMN with webhooks creates a new version but the old connector instance stays active and intercepts requests | Restart C8 Run after every deploy. Fixed in alpha5 (PR #6056). |
| 8.9.0-alpha1 | "Text cannot be null or empty" on AI Agent connector when LLM returns tool calls without text content | Upgrade to alpha2+ which includes fix (PR #4828). |
