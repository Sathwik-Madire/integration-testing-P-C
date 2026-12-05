# Camunda 8.10 notes for job workers

## Contents

- Other official SDKs on 8.10
- Camunda 8.10 worker features

## Other official SDKs on 8.10

Other official SDKs on 8.10: **C#** (`Camunda.Orchestration.Sdk` on NuGet, REST API v2). **Go** (`github.com/camunda/orchestration-cluster-api-go/v11`, Technical Preview, includes gRPC job streaming). **Rust** (`camunda-orchestration-sdk`, Technical Preview). The Go and Rust APIs may change during 8.10. Use one of them only when the worker's stack requires it.

## Camunda 8.10 worker features

Apply these only on an 8.10 cluster (check `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`); 8.8 and 8.9 clusters don't have them.

- **Job priority.** Jobs carry a `priority` field (modeled with `zeebe:jobPriorityDefinition`; see **camunda-bpmn**). Pull activation (polling and REST/gRPC long polling) returns higher-priority jobs first, with no worker flag. **Job streaming ignores priority**: if a worker type relies on priority ordering, don't enable streaming for it.
- **Job leases.** For external agents and other long-held jobs, use `.withLease(true)` on the worker builder and pass the token back with `.withJobLeaseToken(...)` on the complete/fail commands.
- **Suspended instances.** While a process instance is suspended, its jobs are not handed out, and a worker holding one can't complete or fail it. The job is re-activated on resume, so handlers must be idempotent.
- **Secrets in inputs.** A task input of `=camunda.secrets.NAME` arrives in the job variables already resolved. Never log job variables wholesale.
- **OAuth credentials cache.** The Java client caches credentials in memory by default, which fixes failures in non-root and read-only containers. To use the file cache, set `camunda.client.auth.credentials-cache-path` (Spring), `OAuthCredentialsProviderBuilder().credentialsCachePath(...)` (Java) or `CAMUNDA_CLIENT_CONFIG_PATH`.
- **Removed in 8.10:** the Zeebe Java client (`io.camunda:zeebe-client-java`), Zeebe Process Test, and the Operate v1 / Tasklist v1 REST APIs. Use `camunda-client-java`, CPT, and the Orchestration Cluster REST API (`/v2/...`).
