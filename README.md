<div align="center">

<img src="apps/public/Orkest-AI-Logo.png" alt="Orkest-AI logo" width="320">

# Orkest-AI

**Turn business requirements into governed, tested workflow applications, one approved stage at a time.**

![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.18-339933?logo=nodedotjs&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Camunda](https://img.shields.io/badge/Camunda-7%20%7C%208-FC5D0D?logo=camunda&logoColor=white)
![Temporal](https://img.shields.io/badge/Temporal-supported-000000)
![Security](https://img.shields.io/badge/security-policy-critical)
![License](https://img.shields.io/badge/license-proprietary-red)
![Access](https://img.shields.io/badge/access-internal%20only-lightgrey)

</div>

> 🔒 **Internal use only.** This repository is for Truviq Systems users and approved environments. See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md).

---

## 📑 Table of contents

- [✨ Overview](#-overview)
- [🧩 What Orkest-AI supports](#-what-orkest-ai-supports)
- [⚙️ How a build works](#️-how-a-build-works)
- [🤖 Supported coding agents](#-supported-coding-agents)
- [📋 Prerequisites](#-prerequisites)
- [🚀 Quick Start (Windows — Shell Scripts)](#-quick-start-windows--shell-scripts)
- [🛠️ Manual Setup & Start (Step-by-Step Shell Commands)](#️-manual-setup--start-step-by-step-shell-commands)
- [🔌 Start Backends, Runtimes, and Services](#-start-backends-runtimes-and-services)
- [🗂️ Create a Project in Studio](#️-create-a-project-in-studio)
- [🔄 Migrate from Pega to Camunda](#-migrate-from-pega-to-camunda)
- [🔄 Migrate from Camunda 7 to Camunda 8](#-migrate-from-camunda-7-to-camunda-8)
- [💻 Use the Command Line (Coding Agent & CLI)](#-use-the-command-line-coding-agent--cli)
- [🧭 The build and approval journey](#-the-build-and-approval-journey)
- [🏃 Run a generated application](#-run-a-generated-application)
- [📁 Repository layout](#-repository-layout)
- [✅ Verification](#-verification)
- [🩺 Troubleshooting](#-troubleshooting)
- [🔐 Security](#-security)
- [📄 License](#-license)
- [📚 Additional guides](#-additional-guides)

---

## ✨ Overview

Orkest-AI is an organization-internal platform that turns business requirements into a governed workflow application. It coordinates approved stages for process modeling, backend implementation, database design, frontend development, security review, testing, and local execution.

The primary interface is **Orkest-AI Studio**, a local web application. Coding agents perform the implementation steps, but work advances only after the required plans, models, and code are reviewed and approved.

## 🧩 What Orkest-AI supports

| Workflow target | Start point |
|---|---|
| Camunda 8 | Business requirements in PDF, Word, text, Markdown, or image files |
| Camunda 7 | Business requirements |
| Pega to Camunda 8 | A Pega application export |
| Pega to Camunda 7 | A Pega application export |
| Temporal | Business requirements |
| Kogito | Business requirements |
| Camunda 7 to Camunda 8 migration | An existing Camunda 7 project or model files |

The generated result can include:

- 📐 BPMN, DMN, and Camunda Form resources
- ☕ Spring Boot or other engine-specific application code
- 🔧 Job workers, services, APIs, and integration connectors
- 🗄️ Database design and migrations
- 🎨 A React frontend
- 🧪 Automated tests and quality gates
- 🛡️ A recorded security review and approval audit trail

## ⚙️ How a build works

1. Upload or point the coding agent to the requirements.
2. Orkest-AI extracts a requirements knowledge graph.
3. The pipeline creates and reviews implementation and design artifacts stage by stage.
4. The agent builds the backend, database, and frontend from the approved artifacts.
5. Quality, security, and test gates run before live execution.
6. The application and generated evidence remain in the project folder under `projects/`.

Approvals are explicit. An open requirement is recorded as a question or assumption instead of being invented.

## 🤖 Supported coding agents

Studio runs with the coding agent CLI already installed and signed in on the computer. Studio has integrations for Claude Code, OpenAI Codex, Cursor, Kiro, Devin, Antigravity, OpenCode, and a custom agent.

Claude Code is the most fully tested integration. After selecting an agent in Studio, use **Detect** and **Test connection** before starting a build.

Skills and commands are authored once, in `.claude/skills/` and `.claude/commands/` (the source). Copies for the other agents are generated, never edited by hand:

```powershell
node .claude/skills/orkest-core/scripts/agent-sync/sync.js --agent all
node .claude/skills/orkest-core/scripts/agent-sync/sync.js --agent all --check
```

- `--agent` takes `codex`, `kiro`, `cursor`, `antigravity`, `devin`, or `all`.
- Codex, Cursor, Devin, and Antigravity share the generated `.agents/skills/`; Kiro uses `.kiro/skills/`.
- `--check` writes nothing and exits 1 when a copy is missing or out of date. Run the sync again after changing anything under `.claude/skills/`.
- Skills are split by engine: Camunda 8 skills use the plain `camunda-*` names, Camunda 7 skills use `camunda7-*`, and the Pega conversion skills come in `-camunda7` and `-camunda8` variants (for example `pega-service-to-camunda7` and `pega-service-to-camunda8`). Three Pega skills cover both engines in one: `pega-connector-to-camunda`, `pega-service-to-camunda` and `pega-job-scheduler-to-camunda`; `pega-activity-to-code-c7-24` turns Pega activity steps into runnable Camunda 7.24 code. The full list is in [Skills and stage usage](docs/skills-usage.md).

## 📋 Prerequisites

Required to run Studio:

| Requirement | Minimum | Installed by `install-requirements.ps1` |
|---|---|---|
| Git | Current release | ✅ |
| Node.js | 22.18 (`.nvmrc` pins 22.18.0) | ✅ |
| Python | 3.13 (`.python-version`) | ✅ |
| uv (Python package manager) | Current release | ✅ |
| Coding agent CLI | Signed in on the computer | ❌ install it yourself |

Additional tools depend on the project type:

| Project type | Additional tools |
|---|---|
| Camunda 8 or Camunda 7 build | Java 21 and Maven |
| Local process execution | Camunda 8 Run or Camunda 7 Run |
| Application database | PostgreSQL |
| Temporal build | Temporal CLI |
| Camunda 7 to 8 migration | Java 21, Maven, and, for process tests, Camunda 8 Run |
| Pega workflow conversion | Pega conversion service |

`npm run doctor` (from the repository root or `apps/studio`) reports the tools needed for the selected engine and gives the specific fix for each missing item. There is no separate `doctor.ps1`.

## 🚀 Quick Start (Windows — Shell Scripts)

If you are on Windows and want the fastest end-to-end setup using the repository scripts, run these commands in PowerShell from the repository root.

### 1. Clone the repository

> If `git clone` fails with `Permission denied (publickey)`, configure your `github-truviq` SSH alias first (see [SSH setup](#ssh-setup-for-private-repository) below).

```powershell
git clone --branch test-truviq-orkest-ai --single-branch git@github-truviq:Truviq-systems/Orkest-AI.git
cd Orkest-AI
```

### 2. Install system prerequisites (first-time machine setup)

Skip this if **Git**, **Node.js ≥ 22.18**, **Python 3.13**, and **uv** are already installed (`setup.ps1` does not install system runtimes):

```powershell
powershell -ExecutionPolicy Bypass -File .\install-requirements.ps1
```

`install-requirements.ps1` installs those four tools via `winget`, then runs `npm install`, `npm run setup`, and `npm run doctor` inside `apps\studio`. If you are doing Pega or Camunda 7→8 migration work, run `.\setup.ps1 -All` afterward.

### 3. Install project dependencies & verify

```powershell
# Standard engines (Camunda 7/8, Temporal, Kogito)
.\setup.ps1        # or: npm run setup

# Everything (adds Camunda 7 -> 8 migration tools and Pega-to-Camunda Python service)
.\setup.ps1 -All   # or: npm run setup:all

# Optional targeted setup:
.\setup.ps1 -Migrate   # Camunda 7 -> 8 migration Python dependencies only
.\setup.ps1 -Pega      # Pega-to-Camunda Python service only

# Verify local tooling
npm run doctor
```

Fix every `[FAIL]` item printed by `npm run doctor` before starting a build (`[WARN]` is recommended, `[INFO]` is informational).

### 4. Start Orkest-AI (Studio and optional services)

Run `.\start.ps1` from your own interactive terminal (never from inside a coding agent). The first launch builds the Studio web UI, which takes a moment.

```powershell
# Interactive prompt: choose Studio (1), Pega service (2), OpenBao secret store (3), or All (A)
.\start.ps1

# Or pass a switch directly (no prompt):
.\start.ps1 -Studio     # Studio only (http://127.0.0.1:4100) — equivalent to: npm start
.\start.ps1 -Pega       # Studio + Pega-to-Camunda service (http://127.0.0.1:8765)
.\start.ps1 -PegaOnly   # Pega-to-Camunda service only — equivalent to: npm run pega:serve
.\start.ps1 -All        # Runs setup.ps1 -All if needed, then starts Studio + Pega service (or: npm run start:all)
.\start.ps1 -Secrets    # Start OpenBao secret store (127.0.0.1:8200)
.\start.ps1 -Dev        # Start Studio in hot-reload dev mode (Vite on port 5173)
```

> **Pega Service:** `.\start.ps1 -All` / `-Pega` / `-PegaOnly` automatically clears any stale process on port `8765`. The service takes no key and listens on `127.0.0.1` only.

> **PowerShell Execution Policy:** If `.ps1` execution is blocked, run `powershell -ExecutionPolicy Bypass -File .\start.ps1 -All`, use the `npm` equivalents (`npm run start:all`), or allow local scripts once via `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

### 5. Open Studio and connect your coding agent

1. Open the **exact one-time URL** printed in the terminal (`http://127.0.0.1:4100/#open=<token>`). Without `#open=<token>`, Studio opens in read-only mode.
2. Go to **Settings** → choose your installed coding agent → click **Detect** → click **Test connection**.
3. Go to **New project** (or **Migration → Pega → Camunda** / **Camunda 7 → 8**).

### Root Shell Shortcuts (`package.json`)

| Goal | PowerShell Script | npm Command (from repo root) |
|---|---|---|
| Setup Studio + core Python `.venv` + `.env` | `.\setup.ps1` | `npm run setup` |
| Setup everything (core + migration + Pega) | `.\setup.ps1 -All` | `npm run setup:all` |
| Check local prerequisites | — | `npm run doctor` |
| Interactive launcher (choose services) | `.\start.ps1` | — |
| Start Studio only | `.\start.ps1 -Studio` | `npm start` |
| Start Studio + Pega service | `.\start.ps1 -Pega` | — |
| Setup (if needed) + start Studio + Pega | `.\start.ps1 -All` | `npm run start:all` |
| Start Pega-to-Camunda service only | `.\start.ps1 -PegaOnly` | `npm run pega:serve` |
| Start OpenBao secret store only | `.\start.ps1 -Secrets` | `npm --prefix apps/studio run secrets:start` |
| Start Studio in HMR dev mode | `.\start.ps1 -Dev` | `npm run dev` |
| Typecheck / test Studio | — | `npm run typecheck` / `npm test` |

<details>
<summary id="ssh-setup-for-private-repository">SSH setup for private repository & organization TLS certificate (expand if needed)</summary>

#### 1. Verify or configure SSH access

```powershell
ssh -T git@github-truviq
```

Expected response: `Hi <your-username>! You've successfully authenticated...`. If it fails:

1. Install Git (includes `ssh`).
2. Generate a key and add the `.pub` file to your GitHub account (**Settings → SSH and GPG keys**), and request access to `Truviq-systems/Orkest-AI`:
   ```powershell
   ssh-keygen -t ed25519 -C "your.name@company.com" -f $HOME\.ssh\id_ed25519_truviq
   Get-Content $HOME\.ssh\id_ed25519_truviq.pub
   ```
3. Add this block to `$HOME\.ssh\config` (`~/.ssh/config` on macOS/Linux):
   ```text
   Host github-truviq
       HostName github.com
       User git
       IdentityFile ~/.ssh/id_ed25519_truviq
       IdentitiesOnly yes
   ```
4. Re-run `ssh -T git@github-truviq` and accept the host fingerprint (`yes`). Never share or commit the private key.

#### 2. Trust an internal CA certificate (Windows Administrator PowerShell, optional)

Only needed if your administrator gave you a `ca.pem` for Keycloak or OpenBao:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-certificate.ps1 -CertPath C:\path\to\ca.pem
```

Then set `caFile` in `configuration/auth.json` to the same path and open a new terminal.

</details>

---

## 🛠️ Manual Setup & Start (Step-by-Step Shell Commands)

Use this path on **macOS / Linux**, or on **Windows** when you prefer to run every installation and startup command manually without wrapper scripts.

### 1. Install prerequisites

- **Windows:**
  ```powershell
  winget install Git.Git OpenJS.NodeJS.LTS Python.Python.3.13 astral-sh.uv
  ```
- **macOS:**
  ```bash
  brew install git node python@3.13 uv
  ```
- **Linux:** Install `git`, Node.js `>= 22.18` (`.nvmrc` pins `22.18.0`), Python `3.13` (`.python-version`), and `uv` via your package manager or official installers.

### 2. Install Studio and Python environments

From the repository root:

```bash
cd apps/studio
npm install

# Choose the setup scope you need:
npm run setup                  # Studio + core .venv + copies .env.example -> .env
# npm run setup -- --migrate   # + Camunda 7 -> 8 migration Python tools
# npm run setup -- --pega      # + Pega-to-Camunda service (runs `uv sync --project ../../services/pega-to-camunda`)
# npm run setup -- --all       # Everything above
```

You can also install the Pega service environment explicitly at any time:

```bash
# From apps/studio:
npm run pega:setup

# Or directly from services/pega-to-camunda:
cd services/pega-to-camunda && uv sync
```

Verify your environment before starting:

```bash
# From repo root or apps/studio:
npm run doctor
```

### 3. Configure `.env` (optional)

`npm run setup` creates `.env` from `.env.example` automatically if missing. To copy it manually from the repository root:

```powershell
Copy-Item .env.example .env      # macOS/Linux: cp .env.example .env
```

Default settings work out of the box (`STUDIO_PORT=4100`, `PEGA_SERVICE_PORT=8765`). **Never store passwords or API keys in `.env` or any committed file**; use the Studio project settings card or OpenBao. Common optional settings:

- `STUDIO_PORT`: Studio web port (default `4100`)
- `PEGA_SERVICE_PORT`: Pega-to-Camunda service port (default `8765`)
- `ORKEST_ENGINES`: Comma-separated engines visible in Studio (e.g., `camunda,camunda7`)
- `C8RUN_DIR` / `C7RUN_DIR`: Local Camunda 8 Run / Camunda 7 Run installation folders
- `ORKEST_PG_ADMIN_USER`, `ORKEST_PG_ADMIN_HOST`, `ORKEST_PG_ADMIN_PORT`: PostgreSQL admin connection settings

### 4. Start services manually (separate terminals)

Start only what your workflow needs, keeping each terminal open:

```bash
# Terminal 1 — Start Orkest-AI Studio (builds web UI, then serves http://127.0.0.1:4100)
cd apps/studio
npm start

# Terminal 2 (required for Pega -> Camunda migrations) — Start the Pega service (http://127.0.0.1:8765)
# Can be run from repo root or apps/studio:
npm run pega:serve
```

- Open the single-use `http://127.0.0.1:4100/#open=<token>` link printed in Terminal 1.
- For Studio UI/server development instead of `npm start`, run `npm run dev` (watch server) or `npm run dev:hmr` (server + Vite HMR on port `5173`) inside `apps/studio`. Avoid restarting Studio mid-build.

---

## 🔌 Start Backends, Runtimes, and Services

Run each required engine or generated app in its **own terminal** from the repository root unless noted:

| Component | Needed For | Shell Command | Default Address |
|---|---|---|---|
| 🎛️ **Orkest-AI Studio** | All workflows | `cd apps/studio && npm start` | `http://127.0.0.1:4100` |
| 🅿️ **Pega-to-Camunda service** | Pega → Camunda 7 or 8 | **Once:** `cd apps/studio && npm run pega:setup`<br>**Each run:** `npm run pega:serve` | `http://127.0.0.1:8765` |
| 🔐 **Secret store (OpenBao)** | Storing credentials | **First time:** `cd apps/studio && npm run secrets:setup`<br>**After reboot:** `cd apps/studio && npm run secrets:start`<br>**Check:** `npm --prefix apps/studio run secrets:status` | `127.0.0.1:8200` |
| 🟠 **Camunda 8 Run** | Camunda 8, Pega → Camunda 8, C7→C8 tests | `cd <C8RUN_INSTALL_FOLDER> && .\c8run.exe start` (macOS/Linux: `./start.sh`) | `http://localhost:8080` |
| 🟡 **Camunda 7 Run** | Camunda 7, Pega → Camunda 7 | `cd <C7RUN_INSTALL_FOLDER> && .\start.bat` (or `bin\start-camunda.bat` on standard Tomcat/WildFly installs) | `http://localhost:8080/camunda/app/` |
| 🟣 **Temporal dev server** | Temporal projects | `temporal server start-dev` | UI `http://localhost:8233`, gRPC `7233` |
| 🐘 **PostgreSQL** | Generated apps with persistence | Start local PostgreSQL service | `127.0.0.1:5432` |
| 🧱 **Generated Camunda backend** | Finished Camunda 7 or 8 app | `cd projects/<project-slug>/backend && mvn spring-boot:run` *(some migrations use `app`)* | Shown in Studio |
| 🧱 **Generated Kogito app (Quarkus)** | Kogito projects | `mvn clean compile quarkus:dev` | `http://localhost:8090/q/swagger-ui/` |
| 🧱 **Generated Kogito app (Spring Boot)** | Kogito projects | `mvn clean compile spring-boot:run` | `/swagger-ui/index.html` |
| 🎨 **Generated React frontend** | Finished UI | `cd projects/<project-slug>/frontend && npm install && npm run dev` | Printed by Vite |

**Key notes:**

- **Camunda 8 Run and Camunda 7 Run share port `8080` — run only one at a time.** Starting one from Studio's *Live run* view stops the other automatically. Do not launch them from inside a coding agent.
- **Tooling requirements:** Camunda builds require **Java 21** and **Maven**; Kogito requires **JDK 17+** and **Maven 3.9.6+**; Temporal requires the `temporal` CLI on `PATH`.
- **Quick checks:** Run `npm run doctor` for toolchain diagnostics and `npm --prefix apps/studio run secrets:status` for OpenBao status.

---

## 🗂️ Create a Project in Studio

1. Open **Settings**, choose an installed coding agent, and run **Detect** and **Test connection**.
2. Choose **New project**.
3. Upload requirements documents or Pega artifacts.
4. Enter a project name, select the engine and target version (and answer the agentic AI prompt for Camunda 8 if applicable).
5. Review and approve each generated stage before the next begins.

Files are screened on upload: unsafe scripts, macros, unsupported archives, and paths containing executable/dependency content are rejected.

---

## 🔄 Migrate from Pega to Camunda

Orkest-AI supports migrating exported Pega applications (`.zip`, no live Pega instance or credentials required) to **Camunda 8** or **Camunda 7** via Studio, coding-agent commands, or the standalone Python CLI.

### Option A: Studio UI (End-to-End Governed Migration)

1. Ensure the Pega service is set up (`cd apps/studio && npm run pega:setup` or `.\setup.ps1 -Pega`).
2. Start Studio and the Pega service (`.\start.ps1 -Pega`, or run `npm start` and `npm run pega:serve` in separate terminals).
3. Start your target runtime (**Camunda 8 Run** or **Camunda 7 Run**).
4. In Studio, open **Migration → Pega → Camunda**, upload your exported Pega `.zip`, review the extracted case design/graph, and hand over to the target Camunda build pipeline (**Pega → Camunda 8** or **Pega → Camunda 7**).

### Option B: Standalone Shell CLI (Extraction, Analysis, and Starter Projects Only)

To extract XML, build the application graph, convert DMN/integrations/UI, and generate starter projects directly from the terminal without Studio (see [services/pega-to-camunda/command-to-run.md](services/pega-to-camunda/command-to-run.md)):

```powershell
cd services\pega-to-camunda

# 1. One-time environment setup
uv sync

# 2. Extract, parse, analyze, convert, and generate migrated projects
uv run python extract_application.py `
    .\exported-zips\<YourExport>.zip `
    --output .\output\<project-name>
```

Useful standalone follow-up commands from `services\pega-to-camunda\`:

```powershell
# Re-run conversions (integrations, DMN, UI) on an existing extraction
uv run python conversions.py .\output\<project-name>

# Regenerate migrated project scaffolds from an existing analysis
uv run python -m migration.generate `
    --analysis .\output\<project-name>\analysis\analysis_results.json `
    --out .\output\<project-name>\projects

# Start the FastAPI service manually (without Studio)
$env:PEGA_DATA_DIR = "<folder-for-projects>"
uv run uvicorn api:app --host 127.0.0.1 --port 8765
```

Outputs are written under `--output`: `xml/` (with `decode_report.md`), `analysis/case_design.md`, `graph/graph_results.json`, `conversions/` (`integrations/`, `dmn/`, `ui/`), and `projects/` (`camunda7`, `camunda8-8.9`, `camunda8-8.10`, `temporal`, `java`, `kogito`).

---

## 🔄 Migrate from Camunda 7 to Camunda 8

In Studio:

1. Open **Migration** (**Camunda 7 → 8**).
2. Select the Camunda 7 project folder or upload a supported project archive.
3. Select the Camunda 8 target version (`8.8`, `8.9`, or `8.10`).
4. Follow the assessment, conversion, test, and readiness stages.

The migration pipeline reads the Camunda 7 source read-only and never modifies the original files. Remote cluster operations, data migration, and deployment require explicit recorded approval. Never pass credentials in command history or source files.

---

## 💻 Use the Command Line (Coding Agent & CLI)

Open the repository in a supported coding agent and invoke the pipeline slash command directly:

| Workflow | Command |
|---|---|
| Build a Camunda 8 application | `/build-camunda-e2e <requirements files>` |
| Build a Camunda 7 application | `/build-camunda7-e2e <requirements files> --engine-version 7.24.0` |
| Migrate Pega to Camunda 8.9 (after handover to `BRD/<slug>/`) | `/build-pega-camunda8-e2e BRD/<slug>/ --engine-version 8.9` |
| Migrate Pega to Camunda 7.24 (after handover to `BRD/<slug>/`) | `/build-pega-camunda7-e2e BRD/<slug>/ --engine-version 7.24.0` |
| Build a Temporal application | `/build-temporal-e2e <requirements files>` |
| Build a Kogito application | `/build-kogito-e2e <requirements files>` |
| Migrate Camunda 7 to Camunda 8 | `/migrate-c7-to-c8 <project or model folder> --target 8.9` |
| Continue or resume a build | `/build-camunda-e2e --resume <project-slug>` *(or `--resume <project-slug>` with any pipeline command above)* |
| Diagnose a running Camunda problem | `/fix-error` |
| Start the local application stack | `/start` |

Pipeline commands are defined in `.claude/commands/`; `/start` and `/fix-error` are skills in `.claude/skills/`. The pipeline skill for the active engine is authoritative for stage order and approval rules.

---

## 🧭 The build and approval journey

Camunda 8 projects normally pass through these stages:

| Stage | Reviewer sees |
|---|---|
| Implementation plan | Requirements interpretation and implementation plan |
| BPMN and DMN design | Process and decision models |
| Backend plan | Service, worker, API, and connector design |
| Backend implementation | Workers and application code |
| Database design | Data model and migration strategy |
| Database implementation | Schema and migrations |
| Frontend | React application |
| Security | Security findings and triage |
| Tests and live run | Quality gates and local verification |

Camunda 7, Temporal, Kogito, Pega, and migration pipelines use engine-specific stages. Studio derives the stage tracker from the generation-state engine.

## 🏃 Run a generated application

Studio shows runtime and testing controls under the project:

1. Start the required Camunda Run or Temporal runtime.
2. Start PostgreSQL when the application uses persistence.
3. Start the backend.
4. Start the frontend.
5. Open the generated application URL from the Studio project page.

You can also use `/start` in the coding agent to start and verify the local stack. Studio and Camunda Run listen on `127.0.0.1` by default.

## 📁 Repository layout

| Path | Purpose |
|---|---|
| `install-requirements.ps1` | One-step Windows installer for the Studio requirements |
| `install-certificate.ps1` | Administrator script that trusts the organization certificate authority |
| `setup.ps1`, `start.ps1`, `package.json` | Root shortcuts: `setup.ps1` / `npm run setup`, `start.ps1` / `npm start`, `npm run doctor` (see Root Commands Reference) |
| `.env.example`, `.env` | Settings with defaults; `.env` is created by setup and is not committed |
| `commands-to-run.md` | Short local-development command notes |
| `apps/studio/` | React and Express Studio application |
| `apps/public/` | Shared logos and icons |
| `services/pega-to-camunda/` | Pega to Camunda conversion service (Python, started with `npm run pega:serve`); see its `README.md` and `command-to-run.md` for running the extraction by hand |
| `BRD/` | Uploaded requirements and organization materials |
| `projects/` | Generated applications, requirements, models, documents, and state |
| `configuration/` | Shared paths, ports, environment help, and limits |
| `.claude/skills/<skill>/` | One folder per skill: `SKILL.md`, `references/`, `scripts/` (its own scripts and tests). Camunda 8 skills are `camunda-*`, Camunda 7 skills are `camunda7-*`, Pega skills have `-camunda7` / `-camunda8` variants |
| `.claude/skills/orkest-core/scripts/` | Shared by Studio and every pipeline: generation state, requirements graph helpers, upload guard with antivirus, sandbox, security signing |
| `.claude/skills/camunda-e2e-pipeline/scripts/` | Camunda 8 requirements-graph tools and version table |
| `.claude/skills/camunda-bpmn/scripts/` | BPMN quality gate, layout audit and the bpmnlint plugin |
| `.claude/skills/migrate-pipeline/scripts/` | Camunda 7 to 8 migration tools (the `c7-*` skills hold their own entry scripts) |
| `.claude/` | Source commands, skills (with their scripts), standards, and pipeline instructions |
| `.agents/` and `.kiro/` | Generated skill copies for Codex, Cursor, Devin, Antigravity (`.agents/`) and Kiro (`.kiro/`); refresh with the `agent-sync` command in Supported coding agents |
| `docs/` | Architecture, migration, security, and operational guides |

Generated projects live only under `projects/<project-slug>/`. Do not put generated output in the repository-level `BRD/` or `resources/` folders.

## ✅ Verification

Run after changing tools or generation logic (from the repository root):

```powershell
python -m pytest .claude/skills -q
node --test .claude/skills/orkest-core/scripts/generation-state/engine.test.js
```

Run Studio checks from `apps/studio/`:

```powershell
npm run typecheck
npm test
npm run build
```

## 🩺 Troubleshooting

| Problem | Action |
|---|---|
| `Permission denied (publickey)` on clone | `ssh -T git@github-truviq` must succeed first; check the `github-truviq` entry in `~/.ssh/config` and that your public key is on your GitHub account |
| `winget` not found | Install **App Installer** from the Microsoft Store, then rerun `install-requirements.ps1` |
| Script is blocked by execution policy | Run it with `powershell -ExecutionPolicy Bypass -File .\<script>.ps1` as shown above |
| `node` or `python` not found right after install | Close and reopen the terminal so the new PATH applies |
| Studio does not start | Run `npm run doctor`; a `[FAIL]` line names the problem (Node too old, Python packages or `.venv` missing, Studio port in use, a folder Studio cannot write to, `.claude/skills` not found) and the fix to run |
| `[FAIL] Python packages` or no `.venv` | Run `npm run setup` (or `.\setup.ps1`) |
| First `.\start.ps1` or `npm start` is slow | It builds the web interface before starting; wait for the `#open=` link |
| Node.js is too old | Install Node.js 22.18 or newer, then restart the terminal |
| Python environment missing | Run `npm run setup` in `apps/studio` |
| Sign-in or secret store reports a certificate error | Run `install-certificate.ps1` as Administrator, set `caFile` in `configuration/auth.json`, open a new terminal |
| Studio cannot find a coding agent | Open Settings, run Detect, or enter the agent executable path |
| Upload is refused | Read the shown reason and remove unsafe or unsupported files |
| Agent stops or a stage fails | Resume the stage or ask the agent to run `/fix-error` |
| Camunda is unavailable | Start Camunda 8 Run or Camunda 7 Run for the project's engine and version |
| Camunda 7 is not listed | Set `ORKEST_ENGINES=camunda,camunda7` in `.env` and restart Studio |
| Port 4100 is in use | Set `STUDIO_PORT` in `.env` to another local port |
| PostgreSQL is unavailable | Start PostgreSQL or create the project database through Studio |
| An older project asks for migration | Run the Studio state migration, or `node .claude/skills/orkest-core/scripts/generation-state/engine.js migrate-state --project projects/<project-slug>` |

## 🔐 Security

Security reporting and handling rules are in [SECURITY.md](SECURITY.md). In short:

- 📨 Report a vulnerability **privately** to the maintainers; never open a public issue.
- 🔑 Never commit `.env`, tokens, keys, or customer documents. Credentials belong in the secret store (`npm run secrets:move` in `apps/studio`).
- 🪝 Install the commit check once: `pip install pre-commit && pre-commit install` (runs gitleaks).
- 🤖 Dependencies are watched by Dependabot. Every build includes a security review stage before tests.

Details: [Security assessment](docs/security-assessment.md).

## 📄 License

Orkest-AI is proprietary software, © 2026 Truviq Systems Pvt. Ltd. All rights reserved. No right to copy, modify, redistribute, or commercially exploit it is granted without written permission. Read the full terms in [LICENSE](LICENSE).

## 📚 Additional guides

- [Studio architecture](docs/studio-architecture.md)
- [Test Studio on a new computer](docs/test-on-a-new-laptop.md)
- [Migration architecture](docs/migration-architecture.md)
- [BPMN linting](docs/bpmn-linting.md)
- [Camunda 7 upgrade path](docs/camunda7-upgrade-path.md)
- [Security assessment](docs/security-assessment.md)
- [Skills and stage usage](docs/skills-usage.md)
- [Agentic option](docs/agentic-option.md)
- [Shared repository instructions](CLAUDE.md)

For organization access or environment support, contact the internal Orkest-AI project team.
