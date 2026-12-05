# CORS: a frontend on another origin

Needed only when the UI is **not** served by the same Spring Boot app (a Vite/React dev
server on `:5173`, a separately hosted SPA, another port). A UI served from the app's own
`static/` folder is same-origin and needs nothing. If you are unsure which it is, ask in
the conventions step - "same app or separate frontend?" - and state the answer.

A browser calling another origin first sends an **unauthenticated `OPTIONS` preflight**.
If nothing answers it with the right `Access-Control-*` headers the real call is never
made, and the failure only shows in the browser console as a CORS error.

## Wiring (use `.claude/skills/camunda7-development/assets/CorsConfig.template.java`)
1. Copy the template, set the package and your API prefix(es). Keep `/engine-rest/*` in
   the URL patterns if the frontend talks to the engine REST API (forms, tasks, groups).
2. `application.yaml`:
   ```yaml
   app:
     cors:
       # exact origins, comma separated, NEVER "*"; empty = same-origin only
       allowed-origins: ${APP_CORS_ORIGINS:http://localhost:5173,http://localhost:3000}
   ```
   Production origins come from the environment, not from source control.
3. If the app uses engine-rest Basic auth (`ProcessEngineAuthenticationFilter`), the CORS
   filter must run **first** - the template uses `Ordered.HIGHEST_PRECEDENCE`.
4. The frontend must send credentials explicitly (`Authorization: Basic ...`, `X-Api-Key`)
   and make its API base configurable (e.g. `?api=http://localhost:8080`), not hard-coded.

## Why it is a servlet filter, and four traps
| Trap | What happens | Rule |
|---|---|---|
| `WebMvcConfigurer#addCorsMappings` | works for your `@RestController`s, **never** for `/engine-rest` (Jersey) | use a `FilterRegistrationBean<CorsFilter>` |
| Source pattern `"/engine-rest/**"` | the lookup path is relative to the servlet mapping (`/task`, not `/engine-rest/task`), so it never matches and the preflight gets 403 `Invalid CORS request` | register `"/**"` on the source, limit URLs on the filter registration |
| CORS filter ordered after the auth filter | preflight (no credentials) gets 401 | `HIGHEST_PRECEDENCE` |
| `allowedOrigins("*")` + credentials / tokens | any site can drive the user's session | explicit allow-list, `allowCredentials(false)` |

Also expose the observability headers (`X-Trace-Id`, `X-Process-*`) with
`setExposedHeaders`, otherwise JS cannot read them (`references/observability.md`). The
template already does.

## Verify on the RUNNING server, not only in a test
A `MockMvc` test does not set a servlet mapping, so it passes even when the real Jersey
path is broken (this exact bug shipped once). Do both:

1. A small test (`@AutoConfigureMockMvc`): preflight from an allowed origin -> 200 + the
   `Access-Control-Allow-Origin` echo; disallowed origin -> 403 and no allow-origin header;
   an actual request without credentials -> still 401 (CORS must not weaken auth).
2. Against the started app, for `/engine-rest/...` **and** your `/api/...`:
   ```bash
   curl -i -X OPTIONS -H "Origin: http://localhost:5173" -H "Access-Control-Request-Method: POST" \
        -H "Access-Control-Request-Headers: authorization,content-type" http://localhost:8080/engine-rest/task
   #  -> 200 + Access-Control-Allow-Origin: http://localhost:5173
   curl -s -o /dev/null -w "%{http_code}\n" -X OPTIONS -H "Origin: http://evil.example" \
        -H "Access-Control-Request-Method: GET" http://localhost:8080/engine-rest/task      # -> 403
   curl -i -u "$ENGINE_USER:$ENGINE_PASSWORD" -H "Origin: http://localhost:5173" http://localhost:8080/engine-rest/identity/groups?userId=user
   #  -> 200 + Access-Control-Allow-Origin   (no creds -> must still be 401)
   ```
3. **Restart really restarted?** An old process can keep the port (and an H2 file DB lock),
   so the new build silently fails to start and you keep testing stale code. After a
   restart, confirm the listener's PID changed / the new log contains `Started ...`.

## Say in the follow-up
Which origins are allowed and where to change them, that no wildcard/credentials mode is
used, that preflight is answered before authentication, and how it was verified (real
preflights, not just the mock test). If you did not open the UI in a browser, say so.
