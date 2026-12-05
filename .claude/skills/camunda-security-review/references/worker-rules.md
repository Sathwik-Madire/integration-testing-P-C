# Non-Java workers (partial coverage)

Load when `inventory.json` has `workers` files (Camunda workers written in TypeScript, JavaScript, Python or Go).
These are covered by fewer rules than Java workers. Say so in the hand-over; the report already lists it under "Not checked".

`scan_engines.py` applies the Java rule ids to these languages with pattern search only (no data-flow): JW-01 SQL built by string
joining, JW-02 shell commands, JW-03 `eval`/`exec`, JW-04 `pickle`/`yaml.load`, JW-05 outbound URLs from input, JW-11 disabled
certificate checks, JW-14 weak hash or `Math.random` near tokens. Secrets (JW-06) come from `scan_config.py` for every text file.
Browser apps (React, Vue, folders named frontend/web/ui) are not workers; their rules are EX-13 and FM-07.

Authentication and authorization are out of scope by default, see SKILL.md.
