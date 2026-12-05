# RAP binary format: findings ledger

How `.claude/skills/orkest-core/scripts/pega_zip_parser.py` (the decoder) and `.claude/skills/orkest-core/scripts/pega_zip_parser.py` (the integration layer on top of it)
read Pega rule bodies. The decoder was written and verified independently of this package; this ledger records what is
established and what is not. Claims are tagged **Verified** (checked by the decoder's own consistency tests on a real
export), **Observed** (seen in samples), **Inferred** (best explanation) or **Unknown**. The format is undocumented by
Pega: re-verify on every engine version (reference export: Pega 8.24, 4,177 records).

## Contents
1. Verification evidence
2. File and record layout
3. String table (S)
4. Property pages (P) and lists (L)
5. Descriptors and value kinds
6. What the integration layer adds
7. Known quirks
8. Unknowns and failure modes
9. Extending the parser

## 1. Verification evidence (reference export)
- **Verified:** all 4,177 records decode; the set of decoded instance keys equals `META-INF/contents.txt` exactly (no missing, no extra).
- **Verified:** per record, every section is consumed exactly, sections are contiguous, every non-empty page and list is reachable exactly once, every referenced string address exists. Any violation raises an error.
- **Verified:** each decoded tree was written to XML, re-parsed and compared with the tree; equal for all 4,177 (`pega_zip_parser.py` without `--no-verify`).
- Not verified: Pega versions other than the reference one; classes absent from the reference export.

## 2. File and record layout (all integers big-endian)
```
file   : u32 0 | u32 end_of_records | { u32 record_len | record }* | java-serialized trailer
record : "PR7d" | u32 nsections (5) | 5 x (char tag, u32 offset) | sections P, S, L, M, H
```
- **Verified:** record lengths chain exactly from byte 8 to `end_of_records`; offsets are relative to the start of `PR7d`; sections are contiguous and each starts with its own u32 length.
- **Verified:** `M` is empty (`8, 0`). Bytes after `H` are lookup/index tables, not rule content, and are ignored (proved by the consumption checks).
- The Java-serialized trailer (a `ParInventory` listing keys per file) is **not needed**: the instance key is inside each record (`pzInsKey`, else `pxInsName`) and is cross-checked against `contents.txt`. An earlier version of this package parsed the trailer and relied on entry order; that dependency was removed.

## 3. String table (S)
- **Verified:** `u32 len | u32 count | entries`. A string entry is `u32 n | u32 hash | n bytes UTF-16BE`; strings are **de-duplicated per record** and stored in hash-table order, so names, values and descriptors share one pool. Entries are addressed by `position - 8` relative to the start of `S`.
- **Verified:** a negative length (`u32 = 2^32 - size`) introduces a binary entry of `size` payload bytes with no hash word. If `size == 4 + 4k` and the first payload word is `k`, it is an array of `k` S addresses; otherwise it is an opaque blob (java-serialized objects etc.), kept as base64 in XML.
- Strings that no property references are kept as "orphans" (left-overs of transient properties); nothing in S is dropped.

## 4. Property pages (P) and page lists (L)
- **Verified:** `P` = `u32 len | u8 flag | u32 N | N x u32 page_offset | pages`. A page is `'Y'|'N' 0x00 | header (4 words: hash, entry count, page-reference S address, x) | count x entry`. An entry is 4 words `[hash, name, value, type]` (S addresses; `0xFFFFFFFF` = unset, `0xFFFFFFFE` = present but empty). Some pages are followed by unused padding bytes inside their slot.
- **Verified:** page 0 is the rule itself; nesting is explicit: a property's value is a page index (single page or group) or a list index into `L`. `L` = `u32 len | u32 nlists | offsets | lists`, a list being `u32 n | n x page index`.
- The page header's reference word is the page's reference path (emitted as `pegaPageRef`).

## 5. Descriptors and value kinds
Type descriptor `@Z:<mode><type><flag>[len]:[class]`. **Verified** modes: `s` scalar (value = S string), `l` list of values (S array), `g`/`G`/`S` page / page group / page (value = page index), `L` page list (value = list index), plus `?`, `u`, `J` treated as scalars. Page **groups** are pages whose properties are the group's keys (for example the REST method names of a service). Type letters (`T` text, `M` datetime, `N` number, `I` identifier, `C` time, ...) are **Inferred** and unused.

## 6. What the integration layer adds
- Category by `pxObjClass`, key/ruleset cross-checked against `contents.txt`, history rows (`History-*`) skipped.
- Tree to JSON with `px*`/`pz*` bookkeeping dropped (except `pxObjClass`, `pxSubscript`), empties dropped, **secret-like property values replaced by `***REDACTED***`** (the XML export of `pega_zip_parser.py` is lossless and does not redact).
- Curated summaries (see `summarize()`), generator specs, and `parse-report.json` (per-file counts, failures, contents.txt cross-check).
- **Inferred** fields, always labelled: REST connector methods (a method is "configured" when its request/response pages carry a mapping key; unused methods keep empty template pages), REST service methods (methods that have a service activity), and the roles of an access group when the array is stored inconsistently (below).

## 7. Known quirks
- **Observed:** an access group stored its roles array with count 2 but three entries (`UsersManaged`, `User4`, `PegaAPI`). The decoder keeps such arrays as an opaque blob. The parser re-reads the blob, keeps the three entries and flags `roles_note`; the same group has `pyUserRoleManagedFromAppStudio = UsersManaged`, which may be why the stored count excludes it. **Unknown** which interpretation Pega intends: confirm in Dev Studio.
- **Observed:** a REST service declares a page for every HTTP method (POST, PATCH, GET, DELETE, PUT); only methods with a service activity are in use. The declared list alone would be misleading.
- **Observed:** a job scheduler's schedule lives in a nested page (`pyRecurrencePattern`); a disabled scheduler has `pyIsEnabled=false`.

## 8. Unknowns and failure modes
- **Unknown:** weekly day selections, monthly day and multi-time-per-day run times of job schedulers (only a Daily pattern was available). The full `schedule_pattern` is exported; unmapped modes are flagged `unresolved`.
- **Unknown:** the type of an authentication profile (the profile is a separate data instance, absent from the reference export).
- Another Pega version may change the section count, tags, page markers or entry layout. The decoder then raises errors (reported per record) or the contents.txt check fails (exit 5). Stop and re-derive on a sample rather than trusting output.
- Secrets exist in the archive (client secrets, SMTP passwords). Treat the raw archive and any `pega_zip_parser.py` XML export as sensitive.

## 9. Extending the parser
1. `python .claude/skills/orkest-core/scripts/pega_zip_parser.py parse RAP.zip --out-dir out --debug-class Rule-Connect-REST` decodes every record of a class.
2. Read `properties` (the nested rule tree) in `integration-extract.json`; add a branch in `summarize()` and a row in `CATEGORY`.
3. Map the new fields in `build_specs()` and re-run `.claude/skills/orkest-core/scripts/pega_zip_parser.py` on a sample export.
4. For a full, lossless XML export of every rule (decision tables, flows, UI) use `.claude/skills/orkest-core/scripts/pega_zip_parser.py <rap_folder> <out_dir>` (see its docstring for options).
