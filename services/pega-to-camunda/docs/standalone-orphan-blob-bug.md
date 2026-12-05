# `pega_zip_parser.py` silently drops binary values, and its verification cannot see it

## Summary

`pega_zip_parser.py` states that it loses nothing: *"every string is either referenced or kept as an orphan"*, and it aborts if its XML round-trip check fails.
That is true for **strings**. It is not true for **binary values** that sit in a record's string table without being referenced by a property.
Those values are found, counted, and then **never written to the XML**. The verification still passes, so the loss is invisible.

On the three real exports tested (all Pega 8.24), **49 binary values were dropped from 20 records, and the standalone's own verification passed on all 20.**

## Evidence

Reproduce with the standalone's own decoder, XML writer and round-trip check (imported, not re-implemented):

```
python docs/prove_orphan_blob_loss.py ../test/pega_zip_parser.py <export>_rules.jar [more jars]
```

Recorded run: [prove_orphan_blob_loss.output.txt](prove_orphan_blob_loss.output.txt)

| Export | Engine | Records with dropped values | Binary values dropped | Standalone verification |
|---|---|---:|---:|---|
| BankProc (5800 instances) | 8.24.52 | 12 | 25 | passed on every record |
| USBank (443 instances) | 8.24.52 | 3 | 4 | passed on every record |
| HSBCPaym / Payment-Exception (4015 instances) | 8.24.52 | 5 | 20 | passed on every record |
| **Total** | | **20** | **49** | **20 of 20 passed** |

Example, BankProc `instances_00000.bin` record 445, `RULE-OBJ-REPORT-DEFINITION BANK-BANKPROC-WORK-CLAIMS DATATABLE`:

```
binary values in the record: 9 (8 unreferenced, java-serialized, 656 bytes) | in the XML: 1 | LOST: 8 | standalone verification passes: True
```

The record holds 9 binary values, the XML holds 1, and the check reports success.
All 49 dropped values are Java-serialized objects of 82 bytes each, the same size and header as the referenced `ValidationMap` values that *are* written.

How the count is made: the number of binary entries in the record's string table, minus the number of `encoding="base64"` elements in the XML the standalone produces for that record. Both numbers come from the standalone's own functions.

## Root cause

All in `test/pega_zip_parser.py`:

| Line | What it does | Problem |
|---|---|---|
| 241 | `self.orphans = [...] if isinstance(self.S[a], str)` | keeps only unreferenced **strings** |
| 242 | `self.orphan_blobs = sum(1 ...)` | unreferenced binary values are only **counted** |
| 371-375 | `record_xml` writes `<orphanStrings>` from `rec.orphans` | nothing is written for `orphan_blobs` |
| 530-538 | verification compares the XML with `rec.orphans` | the comparison is blind to anything not in `rec.orphans` |

A value that is not stored anywhere cannot fail a comparison against what was stored. That is why the check passes while data is missing.

(`orphan_blobs` also counts unreferenced *value arrays*, which are not binary values; the proof script ignores those so the figures above do not overstate the loss.)

## Fix

In `parsers/rule_xml_export.py` (the exporter in this project):

- unreferenced binary values are written to the XML in an `<orphanBlobs>` element, as base64 (lossless) and, when they are Java-serialized, also as structured content;
- the round-trip check compares them, so an omission fails verification instead of passing.

**After the fix, on the same three exports:**

| Export | Standalone: values dropped | Exporter: `<orphanBlobs>` written |
|---|---:|---:|
| BankProc | 25 | 25 |
| USBank | 4 | 4 |
| HSBCPaym / Payment-Exception | 20 | 20 |
| **Total** | **49** | **49** |

All 49 decode as `java.util.HashMap` with no entries (an empty map), so no business content was lost in these exports. That is a finding about these
exports, not a property the tool guarantees.

**The check now detects the omission.** Mutation test: with the `<orphanBlobs>` output removed from the exporter (behaving like the standalone), the record is
reported `partial` with the reason *"the written XML did not read back to the same content"*; as shipped it is `decoded`. The regression test is
`tests/test_p2c_pr7d.py::test_binary_values_no_property_references_are_written_to_the_xml_not_dropped`.

## What this does and does not show

- It shows data missing from the XML and a verification that cannot detect it, on real exports.
- It does **not** show that the dropped values matter to a migration. They are most likely leftovers (for example a report definition's validation map). The point is that the tool claims a lossless export and is not one.
- All three exports are Pega 8.24. The behaviour is in the decoder logic, not in a version-specific layout, so other releases are expected to be affected the same way, but that has not been observed.
