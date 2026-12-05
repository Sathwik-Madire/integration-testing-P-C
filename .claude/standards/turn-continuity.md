# Turn continuity and stage outputs (all pipelines)

Why: a run that stops between stages, or ends on "next I will...", leaves the person with half a build and no result.

## Keep going

- Only three things end a turn: a document stage waiting for approval, a question only the person can answer, or the last stage finished. Anything else, continue in the same turn.
- After a stage completes, run `engine.js status --project projects/<slug> --json`, read the next stage from it and start that stage at once. Do not stop to summarise, to ask "shall I continue", or to wait for a prompt that is not an approval.
- A failing command is not a stopping point: read the error, fix the cause, re-run, up to three attempts per failure. Then stop with the exact command, its exit code and one question.
- Waiting is not stopping: wait only for an approval or a question only the person can answer. Run tests and builds in the foreground with a fitting timeout, never in the background with "I'll report when it finishes" (the run ends with the turn).
- No inline interpreter code (`python -c`, `node -e`): the project refuses it. Read data files with the file reader; scripting goes in a file under `tools/`.
- Never run or mention git or GitHub (no commit, init, checkout, pull request, repository): the person handles source control.
- Never end a message with a promise ("next I will", "I'll continue", "let me know"). Nothing resumes you.
- Long work may go to the `brickwright` and `plumbline` subagents when your agent has them (otherwise do it yourself); give commands a timeout that fits them (build and test runs often need several minutes) and use background runs only for servers that must keep running, polled in the same turn.
- Several independent files or checks are written or run in one step, not one per turn.

## Report outputs, not activity

Every stage ends with a short message that lists:

1. The files it produced or changed, as paths under `projects/<slug>/`.
2. Each gate or check that ran, with its command and exit code (a check that did not run is said not to have run).
3. What is waiting: the exact version to approve, the open questions and assumptions, or the next stage that is starting.

A stage with a missing output (a document not registered, a model that was not written, a gate that was not run) is not complete: finish it before reporting.
