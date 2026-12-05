---
name: temporal-cli
license: Proprietary
compatibility: Requires the Temporal CLI on Windows.
description: "Manage the local Temporal server and CLI tooling on Windows: start and configure dev clusters, create namespaces and inspect cluster health. Use when the user needs to start, stop or configure the local Temporal server, create a namespace, or run a temporal CLI command."
argument-hint: "[CLI command or server operation]"
---

# Temporal CLI & Local Dev Server

The official Temporal CLI (`temporal`) runs an in-memory or SQLite-backed Temporal Cluster and embedded Web UI for local development.

## 1. Starting the Local Development Server

Run the local server in a separate terminal:
```bash
temporal server start-dev
```
- **Temporal Service (gRPC)**: `localhost:7233`
- **Temporal Web UI**: `http://localhost:8233`
- **Default Namespace**: `default`

### Persistent SQLite Storage
To persist execution history across server restarts:
```bash
temporal server start-dev --db-filename temporal-dev.db
```

### Custom Ports
```bash
temporal server start-dev --port 7233 --ui-port 8233
```

---

## 2. Cluster Health & Diagnostics

```bash
# Check cluster connectivity and health
temporal operator cluster health

# Describe the cluster
temporal operator cluster describe
```

---

## 3. Namespace Management

```bash
# List all registered namespaces
temporal operator namespace list

# Create a custom namespace with 3 days retention
temporal operator namespace create --retention 3d my-namespace

# Describe namespace settings
temporal operator namespace describe default
```
