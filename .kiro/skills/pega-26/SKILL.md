---
name: pega-26
description: "Use when pega_version.line is 26."
user-invocable: false
license: Proprietary
---

# Pega Infinity '26

Loaded by the Pega pipelines when `pega_version.line` in `graph_results.json` is `26`. For any other line load that line's skill (`pega-8-8`, `pega-23`, `pega-24`, `pega-25`, `pega-26`); never mix them.

## What is known

Read `references/profile.md` once: the releases, every documented difference with its source and date, and this line's evidence level. It is generated from the registry (`python -m versions.render`). Say nothing about this line that the profile does not say.

## How to work

- Parsing is shared by all lines. This line has its own analysis only if `services/pega-to-camunda/versions/overrides/pega_26.py` exists; otherwise do not claim one.
- Tell the person what Orkest read in their own export (the version card: the detected release and the read count). Never call this line unsupported and never ask a question about its version.
- Unread records, failed checks and an unreadable version still go to the person as they are in the checks; do not soften or hide them.
- The evidence level is for audit. State it only when asked, exactly as the profile does.
- If this export shows something the profile does not (an unexpected record kind, a reading error that is not noise), record it as an open question with the facts. Do not guess a cause. With the person's approval, record the run with `python -m versions.conformance --export <zip> --line 26 --approver "<name>"`, then add `versions/overrides/pega_26.py` and a test only for a difference that run proved, and update the profile with its source.
