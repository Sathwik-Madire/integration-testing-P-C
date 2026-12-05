---
name: vercel-react-best-practices
description: Vercel React performance rules for the Vite single page app of a Camunda 8 process UI - waterfalls, bundle size, icon imports, re-renders, long lists. Use when writing or reviewing React components, hooks or Vite config for slowness. Not for Next.js, server components or SSR rules.
license: MIT
argument-hint: "[component, page, or performance concern]"
---

# Vercel React Best Practices

A library of rule files (`rules/<section>-<name>.md`, each with an incorrect and a correct example) adapted for the Vite SPA of `new-react-app`. Load only the rule files that match the code at hand; the index below says which section answers which symptom.

## Steps

1. Name the concern: sequential requests, large bundle, needless re-renders, a slow list, or a slow interaction.
2. Read the index section for it and then only the rule files that match the code.
3. Apply the rule. Do not change `FORM_MAP` keys, `PROCESS_ID` or completion payload keys (`.claude/standards/camunda-implementation.md`, "React - Performance Rules").
4. Run `npm run build` in `projects/<slug>/frontend/` (and `npm test` when tests exist); fix errors and run again until both pass. For a bundle change compare the build's reported asset sizes before and after.

## Defaults for this app

- Requests that do not depend on each other (task, then its variables and the instance state) start together with `Promise.all`: [async-parallel](rules/async-parallel.md), [async-dependencies](rules/async-dependencies.md); never await before the branch that needs the value: [async-defer-await](rules/async-defer-await.md).
- Icons: import named icons from `lucide-react` (`import { Check } from 'lucide-react'`); the production build tree-shakes them, and deep subpath imports lack types and fail under `strict`. Reach for [bundle-barrel-imports](rules/bundle-barrel-imports.md) only when dev start-up is slow, and verify any subpath with `npm run build`.
- Load heavy, rarely opened UI (a variable viewer modal, a chart) with `React.lazy` and `Suspense`: [bundle-dynamic-imports](rules/bundle-dynamic-imports.md).
- No `React.memo`, `useCallback` or `useMemo` by default. Add them only where a profile shows a slow subtree ([rerender-memo](rules/rerender-memo.md)); never wrap a simple primitive expression ([rerender-simple-expression-in-memo](rules/rerender-simple-expression-in-memo.md)).
- Compute derived values while rendering, not in an effect: [rerender-derived-state-no-effect](rules/rerender-derived-state-no-effect.md); put interaction logic in the handler: [rerender-move-effect-to-event](rules/rerender-move-effect-to-event.md); never define a component inside a component: [rerender-no-inline-components](rules/rerender-no-inline-components.md).
- A long task list that scrolls: [rendering-content-visibility](rules/rendering-content-visibility.md); a filter box over many rows: [rerender-use-deferred-value](rules/rerender-use-deferred-value.md).

## Rule index

Section definitions and impact levels: [rules/_sections.md](rules/_sections.md).

### Eliminating waterfalls

Read when two or more requests run one after another, or an await blocks code that does not need it.

- [Check Cheap Conditions Before Async Flags](rules/async-cheap-condition-before-await.md) - HIGH
- [Defer Await Until Needed](rules/async-defer-await.md) - HIGH
- [Dependency-Based Parallelization](rules/async-dependencies.md) - CRITICAL
- [Promise.all() for Independent Operations](rules/async-parallel.md) - CRITICAL
- [Strategic Suspense Boundaries](rules/async-suspense-boundaries.md) - HIGH

### Bundle size

Read when the build output is large, a heavy component loads on first paint, or imports come from a big library.

- [Prefer Statically Analyzable Paths](rules/bundle-analyzable-paths.md) - HIGH
- [Avoid Barrel File Imports](rules/bundle-barrel-imports.md) - CRITICAL
- [Conditional Module Loading](rules/bundle-conditional.md) - HIGH
- [Defer Non-Critical Third-Party Libraries](rules/bundle-defer-third-party.md) - MEDIUM
- [Dynamic Imports for Heavy Components](rules/bundle-dynamic-imports.md) - CRITICAL
- [Preload Based on User Intent](rules/bundle-preload.md) - MEDIUM

### Re-renders

Read when a component re-renders too often, state is derived in an effect, or an interaction feels slow.

- [Defer State Reads to Usage Point](rules/rerender-defer-reads.md) - MEDIUM
- [Narrow Effect Dependencies](rules/rerender-dependencies.md) - LOW
- [Calculate Derived State During Rendering](rules/rerender-derived-state-no-effect.md) - MEDIUM
- [Subscribe to Derived State](rules/rerender-derived-state.md) - MEDIUM
- [Use Functional setState Updates](rules/rerender-functional-setstate.md) - MEDIUM
- [Use Lazy State Initialization](rules/rerender-lazy-state-init.md) - MEDIUM
- [Extract Default Non-primitive Parameter Value from Memoized Component to Constant](rules/rerender-memo-with-default-value.md) - MEDIUM
- [Extract to Memoized Components](rules/rerender-memo.md) - MEDIUM
- [Put Interaction Logic in Event Handlers](rules/rerender-move-effect-to-event.md) - MEDIUM
- [Don't Define Components Inside Components](rules/rerender-no-inline-components.md) - HIGH
- [Do not wrap a simple expression with a primitive result type in useMemo](rules/rerender-simple-expression-in-memo.md) - LOW-MEDIUM
- [Split Combined Hook Computations](rules/rerender-split-combined-hooks.md) - MEDIUM
- [Use Transitions for Non-Urgent Updates](rules/rerender-transitions.md) - MEDIUM
- [Use useDeferredValue for Expensive Derived Renders](rules/rerender-use-deferred-value.md) - MEDIUM
- [Use useRef for Transient Values](rules/rerender-use-ref-transient-values.md) - MEDIUM

### Rendering

Read when a long list, an animation or a script tag slows the first paint.

- [Use Activity Component for Show/Hide](rules/rendering-activity.md) - MEDIUM
- [Animate SVG Wrapper Instead of SVG Element](rules/rendering-animate-svg-wrapper.md) - LOW
- [Use Explicit Conditional Rendering](rules/rendering-conditional-render.md) - LOW
- [CSS content-visibility for Long Lists](rules/rendering-content-visibility.md) - HIGH
- [Hoist Static JSX Elements](rules/rendering-hoist-jsx.md) - LOW
- [Use React DOM Resource Hints](rules/rendering-resource-hints.md) - HIGH
- [Use defer or async on Script Tags](rules/rendering-script-defer-async.md) - HIGH
- [Optimize SVG Precision](rules/rendering-svg-precision.md) - LOW
- [Use useTransition Over Manual Loading States](rules/rendering-usetransition-loading.md) - LOW

### JavaScript hot paths

Read only for code that runs in a tight loop or on large arrays (a profile shows it).

- [Avoid Layout Thrashing](rules/js-batch-dom-css.md) - MEDIUM
- [Cache Repeated Function Calls](rules/js-cache-function-results.md) - MEDIUM
- [Cache Property Access in Loops](rules/js-cache-property-access.md) - LOW-MEDIUM
- [Cache Storage API Calls](rules/js-cache-storage.md) - LOW-MEDIUM
- [Combine Multiple Array Iterations](rules/js-combine-iterations.md) - LOW-MEDIUM
- [Early Return from Functions](rules/js-early-exit.md) - LOW-MEDIUM
- [Use flatMap to Map and Filter in One Pass](rules/js-flatmap-filter.md) - LOW-MEDIUM
- [Hoist RegExp Creation](rules/js-hoist-regexp.md) - LOW-MEDIUM
- [Build Index Maps for Repeated Lookups](rules/js-index-maps.md) - LOW-MEDIUM
- [Early Length Check for Array Comparisons](rules/js-length-check-first.md) - MEDIUM-HIGH
- [Use Loop for Min/Max Instead of Sort](rules/js-min-max-loop.md) - LOW
- [Defer Non-Critical Work with requestIdleCallback](rules/js-request-idle-callback.md) - MEDIUM
- [Use Set/Map for O(1) Lookups](rules/js-set-map-lookups.md) - LOW-MEDIUM
- [Use toSorted() Instead of sort() for Immutability](rules/js-tosorted-immutable.md) - MEDIUM-HIGH

### Client-side data and events

Read when listeners, storage or polling are added.

- [Deduplicate Global Event Listeners](rules/client-event-listeners.md) - LOW
- [Version and Minimize localStorage Data](rules/client-localstorage-schema.md) - MEDIUM
- [Use Passive Event Listeners for Scrolling Performance](rules/client-passive-event-listeners.md) - MEDIUM

### Advanced patterns

Read only when a specific case needs it (stable callbacks, once-only initialisation).

- [Do Not Put Effect Events in Dependency Arrays](rules/advanced-effect-event-deps.md) - LOW
- [Store Event Handlers in Refs](rules/advanced-event-handler-refs.md) - LOW
- [Initialize App Once, Not Per Mount](rules/advanced-init-once.md) - LOW-MEDIUM
- [useEffectEvent for Stable Callback Refs](rules/advanced-use-latest.md) - LOW

### Not applicable to a Vite SPA

Server components, Next.js and SSR rules; read one only if the project actually adds such a server. `client-swr-dedup` is not adopted (the `use<Domain>` hooks fetch).

[async-api-routes](rules/async-api-routes.md), [client-swr-dedup](rules/client-swr-dedup.md), [rendering-hydration-no-flicker](rules/rendering-hydration-no-flicker.md), [rendering-hydration-suppress-warning](rules/rendering-hydration-suppress-warning.md), [server-after-nonblocking](rules/server-after-nonblocking.md), [server-auth-actions](rules/server-auth-actions.md), [server-cache-lru](rules/server-cache-lru.md), [server-cache-react](rules/server-cache-react.md), [server-dedup-props](rules/server-dedup-props.md), [server-hoist-static-io](rules/server-hoist-static-io.md), [server-no-shared-module-state](rules/server-no-shared-module-state.md), [server-parallel-fetching](rules/server-parallel-fetching.md), [server-parallel-nested-fetching](rules/server-parallel-nested-fetching.md), [server-serialization](rules/server-serialization.md)
