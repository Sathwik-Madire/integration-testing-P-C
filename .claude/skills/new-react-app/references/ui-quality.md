# UI quality: template fidelity, working controls, a proven connection, no hardcoding, no dead code

Read this at Stage 7 before writing screens, and again before reporting them. Each rule has a check; a rule with no passing check is not done.

## 1. An uploaded UI template is cloned: its own code is reused

When `organization/frontend/` holds a template (`.claude/standards/organization-inputs.md`, section 2), the organization's frontend code is the product's base, not a picture to redraw. Take its inventory, then:

- Copy its source into `projects/<slug>/frontend/` as it is (files, folder layout, component code, class names, styles, tokens, icons, fonts, assets) and make the copy build and run first. Then change only what this project needs changed: its screens, its data, its labels, its calls to the backend.
- Build each screen from the template's closest page, reusing its components and states (hover, focus, disabled, loading, empty, error) unchanged. Do not rewrite a component in a different style; adapt its props or content.
- Replace its sample content and sample links with real data and real actions. Remove what the process has no use for (a section, a banner, a menu entry), do not leave it as decoration. Keep the template's tone for new copy.
- Record every file that differs from the template and why in the Stage 7 review document, so a reviewer can compare it with the upload.

Check: the screens use the template's own components and tokens (a search for each shows the reuse), and the difference list above is complete. A screen that looks alike but shares no template code fails.

## 2. Every control works and makes sense

Every button, link, menu entry, tab, form field and filter on a screen does a real thing against real data, or is not on the screen.

- A control is wired to a hook that calls the backend (or changes visible state that a test proves); no empty handler, no `href="#"`, no `alert`, no "coming soon", no template link that goes nowhere.
- A control that cannot act now is `disabled` with a visible reason (for example, "Select a task first"); it never fails silently.
- Every action shows its three outcomes: working, done, failed with the backend's message next to the field or at the top of the form. No unhandled promise, no blank screen on an error.
- Every list has an empty state, a loading state and an error state.

Check, all three before the stage is reported:

1. A test per screen (`tdd`, Testing Library) clicks each control and asserts the call it makes (mock the `services/api.ts` boundary) and the screen after success and after a failed call.
2. `grep -rnE 'href="#"|=>\s*\{\s*\}|alert\(|console\.log|TODO|lorem|coming soon' src` finds nothing.
3. A list of the screen's controls, each with the function it calls, is in the Stage 7 review document.

## 3. The frontend, the backend and the engine are proven to work together

Matching identifiers is not a connection. Prove the whole chain with the real services, through the frontend's own address and never straight at the backend:

1. Start what the engine's runtime stage names: the backend and the engine it talks to (Camunda 8 Run, Camunda 7 or its embedded engine, the Temporal dev server, the Kogito application), then the frontend (dev server or `vite preview`).
2. From the frontend address, call the relative `/api` paths the app uses. Start a process or workflow with the launcher's own payload, find it in the engine (its console or API; `camunda-process-mgmt`, `kogito-process-mgmt`, `temporal-workflow-mgmt`), see its task or status in the app, complete the task or send the signal through the app's own form payload, and see it end.
3. Any failure (CORS, a wrong path, a 4xx on a valid payload, a task that never appears) is fixed in the code and the path run again from the start. Do not report a screen as working until the whole path ran in the same turn.

In dev, the client calls relative `/api` paths and the Vite proxy (`VITE_DEV_PROXY_TARGET`) forwards them, so there is no CORS. `VITE_API_BASE_URL` stays empty in dev: if it were also the proxy target, the browser would skip the proxy and call the backend directly, and CORS would block every call. Set it only for a build whose API is on another origin, and then the backend allows that origin from configuration.

The browser console of each screen shows no error and no blocked resource. Drive this in a real browser (puppeteer-core with a browser installed on the computer works): curl through the proxy cannot see a CORS failure.

## 4. No hardcoding

- Addresses, ports, process ids, task keys, form keys, statuses, stage names and limits come from `VITE_*` variables, `src/constants.ts` (copied from the approved BPMN table), or the backend's responses; never typed again inside a component.
- Choice lists (statuses, reasons, stages) come from the backend or the plan's data, not from an array written in the component.
- Check: `grep -rnE "https?://|localhost|127\.0\.0\.1|:[0-9]{4}\b" src` finds only `.env.example`-backed reads and the template's own asset paths.

## 5. No dead code

- `tsconfig.json` sets `"noUnusedLocals": true` and `"noUnusedParameters": true`, so the build fails on an unused variable, import or parameter.
- Each file, component, hook and exported name that the screens do not use is deleted, as are leftover template sections, sample data and unused styles.
- Check: `npm run build` and `npm test` pass, and each exported name has a reference besides its own definition (search for it; a template page nobody routes to is dead).
