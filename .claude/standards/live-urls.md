# Live URLs Standard

How a pipeline tells the person where the running application is. A person who is told "the screens were built" cannot open them. They need the addresses: one for the application and one for each screen. This standard applies to the frontend stage and the live-run stage of every engine.

---

## 1. Who writes it, and when

- The agent running the frontend stage or the live-run stage writes `projects/<slug>/.agents/live-urls.json`.
- Write it after the frontend stage's build and again at the end of the live-run stage. Write it again after every later UI change, so the list never names a screen that was removed or misses one that was added.
- Write it only **after** every address in it was requested (any HTTP client you may use) in the same turn and answered. Never write an address that was not checked live. A screen that did not answer is left out, and the final message says it did not start.
- Orkest AI Studio reads this file, checks each address again from the person's computer, and shows the result. Studio never runs anything from it.

## 2. The file

```json
{
  "updatedAt": "<ISO 8601 time of the live check>",
  "baseUrl": "<the application's front address, ending in />",
  "services": [{ "name": "<readable name>", "url": "<full address>" }],
  "screens": [{ "name": "<readable name>", "path": "</path>", "description": "<one short line>" }],
  "start": [{ "name": "<readable name>", "cwd": "<folder relative to the project>", "command": "<what the person could run>" }],
  "backend": {
    "baseUrl": "<the backend's address, ending in />",
    "healthUrl": "<its health address, when it has one>",
    "start": [{ "name": "Backend", "cwd": "<folder relative to the project>", "command": "<what the person could run>" }],
    "prerequisites": [{ "name": "<program that must run first>", "command": "<what the person could run>" }]
  }
}
```

| Field | Rule |
|-------|------|
| `baseUrl` | The address of the application's front end. Read the port from the generated project's own configuration or from the engine's implementation standard; never assume one. |
| `screens` | The application's pages, one entry each. Give a `path` (starts with one `/`, resolved against `baseUrl`) or a full `url`, never both. Name each screen the way a user would ("Ticket form"). `description` is optional. |
| `services` | Addresses that are not screens: the backend health or API documentation address, and the engine's own console (Camunda Operate or Tasklist) when it is running. |
| `backend` | The backend, shown on Studio's Live run page (the screens stay on the Screens page). `baseUrl` is the address the backend answers on, read from its own configuration (a backend with no web address, such as a worker, leaves it out); `healthUrl` is its health address when it has one and is what Studio asks first. `start` is how to start the backend, in order. `prerequisites` are the programs that must already run, each with its command: the local Camunda 8 Run of the project's version (its start program, from the install Studio's prompt names); for a Camunda 7 engine, the local Camunda 7 Run of exactly the project's version (its start script; web apps at `http://localhost:8080/camunda/app/`, REST at `http://localhost:8080/engine-rest`, see `.claude/docs/env-c7run.md`). The two runtimes share port 8080 and run one at a time; list the console of the one that answered. Every field is optional; without `backend` Studio works the same out of the code (marked as expected). |
| `start` | How to bring each server back: the folder (relative to `projects/<slug>/`) and the command, as text a person could paste into a terminal. Take them from the project's README or build files. |

## 3. Rules

- Every address is plain `http` on `localhost`, `127.0.0.1` or `[::1]`. Studio drops anything else.
- Never invent a screen. List only pages that exist in the generated code and that you opened.
- At most 50 entries per list, names under 80 characters, the whole file under 64 KB.
- No credentials, tokens or machine-specific paths anywhere in the file.
- `start` commands (the top-level ones and those under `backend`) never delete, deploy, or reach another machine, and `prerequisites` never install anything.
- Maven `start` commands with system properties (e.g. `-Dspring-boot.run.profiles=...`) must always wrap the property in quotes (`"-Dspring-boot.run.profiles=jpa"`). Unquoted dotted flags cause PowerShell to split the argument and fail with "Unknown lifecycle phase".
- Studio asks `backend` once per check and shows only its address, whether it answers, and the steps as text. It never reads the backend's logs or process output, and neither does the file hold any.

Studio shows each listed screen's real page inside its Screens tab, so list real pages a person opens in a browser (routes of the frontend), never API endpoints, and let the application be framed on localhost: send no `X-Frame-Options: DENY`, and no `Content-Security-Policy: frame-ancestors` that leaves out `http://localhost:*` and `http://127.0.0.1:*`. With Spring Security, `frameOptions().sameOrigin()` is not enough, because Studio and the application are on different ports and so are different origins; use `frameOptions().disable()` for local development or a `frame-ancestors` list that allows the loopback addresses. Write screen addresses with `localhost` or `127.0.0.1`: Studio cannot frame an `[::1]` address. A page that cannot be framed is still listed and opens in a new tab. When this file is missing, Studio works out the expected frontend addresses from the generated code (marked as expected, not confirmed), so write the file anyway.

## 4. The final message

The message that ends the frontend stage and the live-run stage lists, as plain links a person can click:

1. the base address,
2. every screen, by name, with its address,
3. the other addresses (services).

Say which of them were checked and answered, and which did not. Never say a screen is available when it was not checked in this turn.

## 5. Leaving servers running

When the person asked for a live run, leave the application's servers running at the end of the live-run stage instead of stopping them, so the addresses keep working. Servers started by the agent can still stop when the agent's run ends: that depends on how the agent started them. Studio then shows those addresses as not running, and the `start` entries let the person bring them back. Do not build a process manager for this.
