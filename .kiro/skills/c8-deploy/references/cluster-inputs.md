# Cluster inputs and authentication

Variable names follow the official Camunda clients (Java client docs, read 2026-11-10). Values come from the environment, else `projects/<slug>/.secrets/cluster.env` (local-only).

| Flavor | Auth | Variables |
|---|---|---|
| saas | OIDC client credentials | `CAMUNDA_CLUSTER_ID`, `CAMUNDA_CLUSTER_REGION`, `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET` (optional `CAMUNDA_OAUTH_URL`, `CAMUNDA_TOKEN_AUDIENCE`; no scope is sent on SaaS) |
| self-managed | none (local C8 Run, Docker Compose default) | `CAMUNDA_REST_ADDRESS` |
| self-managed | basic (Helm default) | `CAMUNDA_REST_ADDRESS`, `CAMUNDA_BASIC_AUTH_USERNAME`, `CAMUNDA_BASIC_AUTH_PASSWORD` |
| self-managed | OIDC (Keycloak, Entra, others) | `CAMUNDA_REST_ADDRESS`, `CAMUNDA_OAUTH_URL`, `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`, `CAMUNDA_TOKEN_AUDIENCE`, optional `CAMUNDA_TOKEN_SCOPE` (Entra ID needs `<scope>/.default`) |

- SaaS REST base: `https://<region>.api.camunda.io/<cluster-id>/v2`. SaaS token URL default `https://login.cloud.camunda.io/oauth/token`.
- The SaaS audience `zeebe.camunda.io` and token URL come from the Camunda docs (build-your-own-client, administration API authentication, SDK quick starts, read 2026-11-10). Tokens are valid 24 hours and the OAuth service is rate limited to about one request per second per IP: the tool requests one token per run. Not yet run against a real cluster: the first `verify` is the proof.
- Endpoints used (OpenAPI spec, 8.10): `POST /v2/deployments` (multipart `resources`), `POST /v2/process-definitions/search`, `GET /v2/process-definitions/{key}/xml` (raw `text/xml`, 8.8+), `POST /v2/process-instances` (`processDefinitionId`, `variables`), `GET /v2/process-instances/{key}` (`state`: ACTIVE, COMPLETED, SUSPENDED, TERMINATED), `GET /v2/topology`. A deployment response lists one item per resource with exactly one of `processDefinition`, `decisionDefinition`, `decisionRequirements`, `form`, `resource` set.
- Self-Managed TLS: use https. A custom CA or mTLS is not handled by this tool: say so and use `c8ctl` with a profile instead (`camunda-c8ctl` skill).
- The deploy call is `POST /v2/deployments` (multipart). The gateway message limit is 4 MB by default: split a very large resource set.
- `zbctl` is deprecated since 8.6; `c8ctl` is its successor. The tool calls the REST API directly, so it needs neither.
