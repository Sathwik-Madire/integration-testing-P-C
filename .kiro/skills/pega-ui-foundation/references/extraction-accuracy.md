# Extraction accuracy (pega_zip_parser.py)

## What is proven on every run
The extractor refuses to finish unless all of these hold:
- every record listed in `META-INF/contents.txt` is decoded, and nothing else;
- every byte of the string (S), page (P) and list (L) sections is consumed exactly;
- every non-empty page/list is reachable from the record root;
- every string is either referenced by a property or written to `<orphanStrings>`;
- every XML file is parsed back and compared with the decoded tree (round-trip).

Reference export HSBCPaym: **4177 / 4177 records**, round-trip exact.

## Audit (`<xml_out>/extraction_audit.json`)
| Item | HSBCPaym | Meaning |
|---|---|---|
| value lists repaired | 1 | `pyUserRoles` of access group `HSBCPaym:Users` |
| opaque values kept as base64 | 29 | all `ValidationMap` = **empty** `java.util.HashMap` (0 entries) - no data |
| orphan strings | 3649 | save-history leftovers: old timestamps/keys, operator names, hash numbers |
| page padding / index tables skipped | bytes | unused page-slot bytes and lookup tables after the H section |

## The fix made in this package (vs the original extractor)
A value list is normally `count | count x string-address`. In `pyUserRoles` the count word said 2 but 3 addresses
followed (an App Studio edit). The original decoder kept the list as an unreadable base64 blob, so the access group's
roles were lost (they only showed up as orphan strings). Now, when the payload is whole words **and every address
resolves to a string of the same record**, all items are decoded and the repair is logged. Nothing is guessed.
Result: `HSBCPaym:UsersManaged`, `HSBCPaym:User4`, `HSBCPaym:PegaAPI`.

Also added: Java-serialized values get `javaClass` / `javaEntries` attributes (bytes still kept as base64).
Everything else decodes byte-identically to the original (diffed over all 4177 files).

## Robustness: works on any RAP, never stops for one bad record
| Situation | Behaviour |
|---|---|
| RAP inside another zip / folder | nested zips are expanded (`run_ui_migration.py`), jars found in sub-folders |
| jars with other names, several rules jars (split export) | jars recognised **by content** (`instances_NNNNN.bin`), all rules jars processed |
| no schema jar | converts; note in audit (no table DDL) |
| no / unusual `META-INF/contents.txt` | converts; cross-check skipped or tolerant of extra fields |
| one record fails a decoding check | written to `failed/<bin>_<recno>.json` (error, guessed class/key, salvaged strings); all others continue |
| one `.bin` file has a broken header | that file skipped and reported; other files converted |
| XML read-back differs for a record | file kept, reported as `roundtrip_mismatches` |
| converter meets an unexpected rule shape | that rule reported as `rule-not-converted` (error), the rest of the app converts |
| e-mail template with malformed HTML | converted to its well-formed equivalent, reported as `fidelity-source-malformed` |
| zip that is not a Pega export | exit code 2 with a clear message |
Everything is listed in `extraction_audit.json -> problems` and in `MIGRATION_REPORT.md`.
`--strict` (extractor) / `PEGA_UI_STRICT=1` (converters) restore stop-at-first-problem for debugging.
Tested by `tests/robustness_tests.py <any RAP.zip>`.

## What a RAP never contains (do not look for it)
- Case/work data (only data-table rows that were packaged).
- Runtime-only properties shown by Dev Studio "View XML" (session flags, form status).
- Decrypted secrets: passwords are `{pr}` (encrypted) or `{br}` bcrypt hashes - never migrate them.
- Platform rules the app inherits (e.g. `pyHome`, `SendSimpleEmail` internals) unless they were overridden.
- SLA goal/deadline durations when only the rule name is referenced in the export.
