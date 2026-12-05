---
name: new-temporal-app
license: Proprietary
compatibility: Requires Node.js, Python, Java or Go for the chosen SDK.
description: "Scaffold a complete, runnable Temporal project structure for TypeScript, Python, Java or Go, with dependency configuration, worker setup and a testing framework. Use when starting a new Temporal application or adding a worker project for a chosen SDK language."
argument-hint: "[target SDK language or project slug]"
---

# New Temporal Application Scaffolding

Scaffold a clean, production-ready Temporal application structure within `projects/<project-slug>/` for the chosen SDK.

## Steps

1. Pick the SDK from the arguments or the project plan (TypeScript is the default).
2. Create the manifest and directory structure of that SDK from its section below.
3. Add the worker, client and test setup, then run the build and tests of the chosen SDK.

---

## 1. TypeScript Scaffolding (Default)

Creates `projects/<project-slug>/package.json`, `tsconfig.json`, and source directories:

```json
{
  "name": "temporal-process-app",
  "version": "1.0.0",
  "scripts": {
    "build": "tsc --build",
    "start": "ts-node src/worker.ts",
    "start.watch": "nodemon src/worker.ts",
    "test": "jest"
  },
  "dependencies": {
    "@temporalio/activity": "^1.11.0",
    "@temporalio/client": "^1.11.0",
    "@temporalio/worker": "^1.11.0",
    "@temporalio/workflow": "^1.11.0"
  },
  "devDependencies": {
    "@temporalio/testing": "^1.11.0",
    "@types/jest": "^29.5.0",
    "@types/node": "^20.0.0",
    "jest": "^29.7.0",
    "ts-jest": "^29.1.0",
    "ts-node": "^10.9.2",
    "typescript": "^5.4.0"
  }
}
```

Directory Structure:
```
projects/<project-slug>/
├── src/
│   ├── workflows/
│   │   ├── index.ts
│   │   └── main_workflow.ts
│   ├── activities/
│   │   ├── index.ts
│   │   └── business_activities.ts
│   ├── interfaces/
│   │   └── types.ts
│   ├── worker.ts
│   ├── client.ts
│   └── tests/
│       ├── workflow.test.ts
│       └── activities.test.ts
├── tsconfig.json
└── package.json
```

---

## 2. Python Scaffolding (`temporalio`)

Creates `requirements.txt` and python packages:
```
temporalio>=1.7.0
pytest>=8.0.0
pytest-asyncio>=0.23.0
pydantic>=2.7.0
fastapi>=0.111.0
uvicorn>=0.30.0
```

Directory Structure:
```
projects/<project-slug>/
├── workflows/
│   ├── __init__.py
│   └── main_workflow.py
├── activities/
│   ├── __init__.py
│   └── business_activities.py
├── models/
│   └── schemas.py
├── worker.py
├── client.py
├── tests/
│   └── test_workflow.py
└── requirements.txt
```
