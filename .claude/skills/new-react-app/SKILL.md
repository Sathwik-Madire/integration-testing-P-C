---
name: new-react-app
license: Proprietary
compatibility: Requires Node.js and npm.
description: Builds or fixes the React, Vite and Tailwind frontend for a Camunda 8 backend (task list, forms, FORM_MAP, CSP, npm build). Use when a project needs its frontend, screens must change, or the UI fails to build or call the backend. Not for REST endpoints (use new-api).
argument-hint: "[frontend requirements or project slug]"
---

# New React Application for Camunda 8 Processes

Builds the Stage 7 frontend in `projects/<project-slug>/frontend/`: React, Vite, Tailwind CSS and Lucide icons, in TypeScript. The UI talks only to the backend REST boundary of `new-api`, never to the Camunda cluster. Performance rules: `vercel-react-best-practices`. Test-first work on hooks and payloads: `tdd`.

Conventions come from `.claude/standards/camunda-implementation.md` (React sections) and `.claude/standards/camunda-artifacts.md` (naming, layout). When the project has Organization Artifacts, apply `.claude/standards/organization-inputs.md` ("Frontend" and "Applying a UI template safely"): a UI template there is the base the screens are built on and wins over the default Tailwind choices below.

## Steps

1. Read the backend DTOs and endpoints (`new-api` output) and the approved BPMN identifier table. Derive `PROCESS_ID`, the process-start fields, one form per user task and the completion payload keys. Never invent an identifier.
2. Scaffold the app: `index.html`, `package.json`, `tsconfig.json`, `vite.config.ts`, `src/`. Install with `npm install <package names>` so npm writes the current versions; never type a version from memory. Packages: `react`, `react-dom`, `lucide-react`; dev: `vite`, `@vitejs/plugin-react`, `typescript`, `@types/react`, `@types/react-dom`, `tailwindcss` and the Tailwind packages below. Scripts: `dev` = `vite`, `build` = `tsc -b && vite build`, `lint`, `test` (Vitest, added by `tdd`).
3. Write `src/` as in the layout, using [references/entity-list-example.md](references/entity-list-example.md) for a complete service, hook and component (read it only when generating a list of records).
4. Verify: `npm run build` in `projects/<project-slug>/frontend/`; fix every error and run it again until it succeeds. Then `npm test` and the [ui-quality](references/ui-quality.md) checks.
5. Record and report the screens' addresses as `.claude/standards/live-urls.md` says (checked live, in the same turn).

- **Pega-origin builds** (or a plan naming case stages): one login for everyone and data-driven stage chevrons, see [references/case-workspace.md](references/case-workspace.md) before step 3.

## Layout

```
projects/<project-slug>/frontend/
├── src/
│   ├── constants.ts          PROCESS_ID and the task-key lists, copied from the approved BPMN table
│   ├── services/api.ts       typed calls to the backend; API keys stay strings
│   ├── hooks/                useTaskList, useStartProcess, useCompleteTask, use<Domain>; each returns { data, loading, error }
│   ├── components/           ProcessLauncher, TaskList, ProcessStatus, shared UI
│   ├── components/forms/     <TaskName>Form.tsx and index.ts holding FORM_MAP
│   ├── index.css, App.tsx, main.tsx, vite-env.d.ts
├── .env.example              VITE_DEV_PROXY_TARGET (backend address), VITE_API_BASE_URL empty
├── index.html, package.json, tsconfig.json, vite.config.ts
```

## What the screens do

- **Process launcher**: a form for the process-start variables of the approved BPMN; calls the backend start endpoint and shows the returned instance key.
- **Task list**: open user tasks from the backend, refreshed on a short interval (the hook owns the interval).
- **Task completion**: `FORM_MAP` maps each task key to its form component; the form receives `taskId` and `variables`, calls `onComplete(taskId, formData)` and shows backend validation errors next to their fields. Forms never call the API directly; they go through `useCompleteTask`.
- **Process status**: the instance's state and variables from the backend read endpoint.
- Hooks hold data concerns only; there is no router unless the plan lists several routes.

## Tailwind

Use the Tailwind major the project's `package.json` already has; a new app takes the current major from `npm view tailwindcss version`.

- Version 4: add `@tailwindcss/vite` as a dev dependency and `tailwindcss()` to the Vite `plugins`; `src/index.css` starts with `@import "tailwindcss";` and holds theme tokens in `@theme`. There is no `tailwind.config.js` and no `postcss.config.js`.
- Version 3: `tailwind.config.js` (`content` lists `./index.html` and `./src/**/*.{ts,tsx}`), `postcss.config.js` with `tailwindcss` and `autoprefixer`, and the `@tailwind base; @tailwind components; @tailwind utilities;` directives in `src/index.css`.

## Content-Security-Policy

The built app ships a Content-Security-Policy so an injected script cannot run or send data elsewhere. Add it to the production build only, with a plugin in `vite.config.ts`: the dev server needs inline scripts (React Fast Refresh) and a WebSocket, so a strict policy there breaks hot reload.

```ts
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const csp = (api: string) => [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  `connect-src 'self'${api ? ` ${api}` : ''}`, "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

export const cspForBuild = (api: string): Plugin => ({
  name: 'csp-for-build',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp(api)}">`),
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const proxy = env.VITE_DEV_PROXY_TARGET;
  return {
    plugins: [react(), cspForBuild(env.VITE_API_BASE_URL ?? '')],   // Tailwind 4: add tailwindcss() from '@tailwindcss/vite'
    server: { proxy: proxy ? { '/api': proxy } : {} },
  };
});
```

- `services/api.ts` reads `import.meta.env.VITE_API_BASE_URL ?? ''` as the prefix of every path. Empty in dev (proxy: `VITE_DEV_PROXY_TARGET`); `vite-env.d.ts` holds `/// <reference types="vite/client" />`.
- The dev server applies no policy; to try it run `vite build && vite preview`.
- A `<meta>` policy cannot set `frame-ancestors` or headers. When a web server serves the built app, send `Content-Security-Policy` and `X-Content-Type-Options: nosniff` as headers, and do not forbid framing: Studio embeds each screen on localhost (`.claude/standards/live-urls.md`, section 3).
- A component library that writes inline `style` attributes needs `style-src-attr 'unsafe-inline'`, not `'unsafe-inline'` for all styles; check every screen's browser console for blocked resources.
- Never a login per role or user: the one shared login of case-workspace.md applies to Pega-origin builds (developer-only local baseline, `.claude/standards/camunda-implementation.md`): keep UI and API on localhost.
