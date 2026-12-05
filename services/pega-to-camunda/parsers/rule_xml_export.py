"""Write every record of a Pega export as an XML file and report what could and could not be decoded.

Same output as ``pega_zip_parser.py``, but built for a pipeline: a problem is reported, not fatal.

    <output>/schema_xml/            every *.xml of the *_schema.jar, byte for byte
    <output>/decision_tables/       Rule-Declare-DecisionTable records
    <output>/decision_trees/        Rule-Declare-DecisionTree records
    <output>/other/<class>/         every other record, one folder per pxObjClass
    <output>/manifest.csv           one row per record: file, status, reasons, identity
    <output>/decode_report.json     counts, per-class status, every partial / not-decoded record with its reason, layout fingerprints
    <output>/decode_report.md       the same, readable

Status of each instance listed in ``contents.txt``:

* ``decoded``     the record was read with the known layout and every value was interpreted; its XML round-trips exactly.
* ``partial``     the content is in the XML, but part of it is a layout variant not yet verified, a binary value kept raw (base64),
                  or the XML did not round-trip. The reasons are listed.
* ``not_decoded`` no XML could be written: the record failed to decode, or no record carries that key. The reason is listed.
"""
from __future__ import annotations

import base64
import collections
import csv
import json
import os
import re
import shutil
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from parsers import pr7d
from projects import check_archive_size

VALID_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_.\-]*$")
INVALID_XML = re.compile("[^\u0009\u000A\u000D -퟿-�\U00010000-\U0010ffff]")
DECISION_TABLE = "rule-declare-decisiontable"
DECISION_TREE = "rule-declare-decisiontree"
REPORT_NAME = "decode_report.json"


# --------------------------------------------------------------------------- XML writing
def _esc_text(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\r", "&#13;")


def _esc_attr(s: str) -> str:
    return _esc_text(s).replace('"', "&quot;").replace("\n", "&#10;").replace("\t", "&#9;")


def _tag_for(name: str) -> tuple[str, str]:
    if VALID_NAME.match(name) and not name.lower().startswith("xml"):
        return name, ""
    return "prop", f' name="{_esc_attr(name)}"'


def _text_node(tag: str, attrs: str, s: str) -> str:
    """Element for a string value; hex-encoded when it holds characters XML cannot carry."""
    if INVALID_XML.search(s):
        return f'<{tag}{attrs} encoding="utf16be-hex">{s.encode("utf-16-be", "surrogatepass").hex()}</{tag}>'
    return f"<{tag}{attrs}>{_esc_text(s)}</{tag}>"


def _java_lines(value, pad: str) -> list[str]:
    """Structured XML for a decoded Java value (see parsers.java_serial)."""
    if value is None:
        return [pad + "<null/>"]
    if isinstance(value, bool):
        return [f'{pad}<value type="boolean">{"true" if value else "false"}</value>']
    if isinstance(value, (int, float)):
        return [f'{pad}<value type="number">{value!r}</value>']
    if isinstance(value, str):
        return [pad + _text_node("string", "", value)]
    if isinstance(value, list):
        out = [f"{pad}<array>"]
        for item in value:
            out += _java_lines(item, pad + "  ")
        return out + [f"{pad}</array>"] if value else [f"{pad}<array/>"]
    cls = _esc_attr(str(value.get("@class", "")))
    if "@enum" in value:
        return [f'{pad}<enum class="{_esc_attr(value["@enum"])}" name="{_esc_attr(value["name"])}"/>']
    if "@classref" in value:
        return [f'{pad}<classRef name="{_esc_attr(value["@classref"])}"/>']
    if "@bytes" in value:
        return [f'{pad}<bytes hex="{value["@bytes"]}"/>']
    if "entries" in value:
        if not value["entries"]:
            return [f'{pad}<map class="{cls}"/>']
        out = [f'{pad}<map class="{cls}">']
        for e in value["entries"]:
            out.append(pad + "  <entry>")
            out.append(pad + "    <key>")
            out += _java_lines(e["key"], pad + "      ")
            out.append(pad + "    </key>")
            out.append(pad + "    <value>")
            out += _java_lines(e["value"], pad + "      ")
            out += [pad + "    </value>", pad + "  </entry>"]
        return out + [f"{pad}</map>"]
    if "items" in value:
        if not value["items"]:
            return [f'{pad}<collection class="{cls}"/>']
        out = [f'{pad}<collection class="{cls}">']
        for item in value["items"]:
            out += _java_lines(item, pad + "  ")
        return out + [f"{pad}</collection>"]
    fields = value.get("fields", {})
    out = [f'{pad}<object class="{cls}">']
    for name, item in fields.items():
        out.append(f'{pad}  <field name="{_esc_attr(name)}">')
        out += _java_lines(item, pad + "    ")
        out.append(pad + "  </field>")
    for cname, items in (value.get("annotations") or {}).items():
        out.append(f'{pad}  <annotation class="{_esc_attr(cname)}">')
        for item in items:
            out += _java_lines(item, pad + "    ")
        out.append(pad + "  </annotation>")
    return out + [f"{pad}</object>"]


def _blob_element(tag: str, attrs: str, blob: pr7d.Blob, pad: str) -> list[str]:
    """A binary value: always written as base64 (lossless); a decoded Java value also gets its structure."""
    raw = base64.b64encode(blob).decode("ascii")
    if isinstance(blob, pr7d.JavaBlob):
        return [f'{pad}<{tag}{attrs} encoding="java-serialized" raw="{raw}">', *_java_lines(blob.decoded, pad + "  "), f"{pad}</{tag}>"]
    return [f'{pad}<{tag}{attrs} encoding="base64">{raw}</{tag}>']


def _write_nodes(out: list[str], nodes, ind: int, omit_null: bool) -> None:
    pad = "  " * ind
    for kind, name, typ, val in nodes:
        if kind == "R":
            out.append(pad + _text_node("pegaPageRef", "", val))
            continue
        tag, nattr = _tag_for(name)
        attrs = f'{nattr} pegaType="{_esc_attr(typ)}"'
        if val is None:
            if not omit_null:
                out.append(f'{pad}<{tag}{attrs} null="true"/>')
            continue
        if val is pr7d.EMPTY:
            out.append(f'{pad}<{tag}{attrs} empty="true"/>')
            continue
        if isinstance(val, pr7d.Blob):
            out.extend(_blob_element(tag, attrs, val, pad))
            continue
        if kind == "s":
            out.append(pad + _text_node(tag, attrs, val))
        elif kind == "l":
            out.append(f"{pad}<{tag}{attrs}>")
            for item in val:
                out.append(f'{pad}  <item null="true"/>' if item is None else pad + "  " + _text_node("item", "", item))
            slack = getattr(val, "slack", [])
            if slack:
                out.append(f'{pad}  <slack note="stored after the declared item count: allocated but unused capacity">')
                for word in slack:
                    if word is None:
                        out.append(f'{pad}    <item null="true"/>')
                    elif isinstance(word, int):
                        out.append(f"{pad}    <word>0x{word:x}</word>")
                    else:
                        out.append(pad + "    " + _text_node("item", "", word))
                out.append(f"{pad}  </slack>")
            out.append(f"{pad}</{tag}>")
        elif kind == "P":
            out.append(f"{pad}<{tag}{attrs}>")
            _write_nodes(out, val, ind + 1, omit_null)
            out.append(f"{pad}</{tag}>")
        else:
            out.append(f"{pad}<{tag}{attrs}>")
            for i, page in enumerate(val, 1):
                out.append(f'{pad}  <page index="{i}">')
                _write_nodes(out, page, ind + 2, omit_null)
                out.append(f"{pad}  </page>")
            out.append(f"{pad}</{tag}>")


def record_xml(record: pr7d.Record, meta: dict, omit_null: bool) -> str:
    out = ['<?xml version="1.0" encoding="UTF-8"?>']
    out.append("<pegaRule " + " ".join(f'{k}="{_esc_attr(str(v))}"' for k, v in meta.items()) + ">")
    _write_nodes(out, record.root, 1, omit_null)
    if record.orphans:
        out.append('  <orphanStrings note="in the record string table but not referenced by any property">')
        out.extend("    " + _text_node("s", "", t) for t in record.orphans)
        out.append("  </orphanStrings>")
    if record.orphan_binary:
        out.append('  <orphanBlobs note="binary values in the record string table that no property references">')
        for blob in record.orphan_binary:
            out.extend(_blob_element("blob", "", blob, "    "))
        out.append("  </orphanBlobs>")
    out.append("</pegaRule>")
    return "\n".join(out) + "\n"


# --------------------------------------------------------------------------- XML read-back (round-trip check)
_KIND = {"s": "s", "?": "s", "u": "s", "J": "s", "l": "l", "L": "L", "g": "P", "G": "P", "S": "P"}


def _read_nodes(el) -> list:
    nodes = []
    for c in el:
        if c.tag == "pegaPageRef":
            nodes.append(("R", "pegaPageRef", "", c.text or ""))
            continue
        name = c.get("name") if c.tag == "prop" else c.tag
        typ = c.get("pegaType")
        kind = _KIND.get(re.match(r"^@Z:(.)", typ).group(1), "s")

        def txt(e):
            if e.get("null") == "true":
                return None
            t = e.text or ""
            return bytes.fromhex(t).decode("utf-16-be", "surrogatepass") if e.get("encoding") == "utf16be-hex" else t

        if c.get("null") == "true":
            nodes.append((kind, name, typ, None))
        elif c.get("empty") == "true":
            nodes.append((kind, name, typ, pr7d.EMPTY))
        elif c.get("encoding") == "base64":
            nodes.append((kind, name, typ, pr7d.Blob(base64.b64decode(c.text or ""))))
        elif c.get("encoding") == "java-serialized":
            nodes.append((kind, name, typ, pr7d.classify_blob(base64.b64decode(c.get("raw") or ""))))
        elif kind == "s":
            nodes.append(("s", name, typ, txt(c)))
        elif kind == "l":
            slack_el = c.find("slack")
            slack = [] if slack_el is None else [int(w.text, 16) if w.tag == "word" else txt(w) for w in slack_el]
            nodes.append(("l", name, typ, pr7d.ValueList([txt(i) for i in c if i.tag == "item"], slack)))
        elif kind == "L":
            nodes.append(("L", name, typ, [_read_nodes(p) for p in c]))
        else:
            nodes.append(("P", name, typ, _read_nodes(c)))
    return nodes


def _strip_null(nodes) -> list:
    out = []
    for k, n, t, v in nodes:
        if v is None:
            continue
        v = _strip_null(v) if k == "P" else [_strip_null(p) for p in v] if k == "L" else v
        out.append((k, n, t, v))
    return out


def _roundtrips(path: str, record: pr7d.Record, omit_null: bool) -> bool:
    try:
        tree = ET.parse(path).getroot()
        orph = tree.find("orphanStrings")
        back_orph: list[str] = []
        if orph is not None:
            tree.remove(orph)
            back_orph = [bytes.fromhex(i.text or "").decode("utf-16-be", "surrogatepass") if i.get("encoding") == "utf16be-hex" else (i.text or "") for i in orph]
        blobs = tree.find("orphanBlobs")
        back_blobs: list[bytes] = []
        if blobs is not None:
            tree.remove(blobs)
            back_blobs = [base64.b64decode((b.get("raw") if b.get("encoding") == "java-serialized" else b.text) or "") for b in blobs]
        want = _strip_null(record.root) if omit_null else record.root
        return _read_nodes(tree) == want and back_orph == record.orphans and back_blobs == [bytes(b) for b in record.orphan_binary]
    except (ET.ParseError, ValueError, AttributeError, TypeError):
        return False


# --------------------------------------------------------------------------- files
def _lp(path: str) -> str:
    """Long-path form on Windows (avoids the 260 character MAX_PATH limit)."""
    path = os.path.abspath(path)
    prefix = "\\\\?\\"
    return prefix + path if os.name == "nt" and not path.startswith(prefix) else path


def _safe_name(s: str, limit: int = 140) -> str:
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", s).strip(" .")
    return re.sub(r"\s+", " ", s)[:limit] or "_"


def _find_jars(source_dir: Path, suffix: str) -> list[Path]:
    return sorted(p for p in source_dir.rglob("*") if p.is_file() and p.name.lower().endswith(suffix))


def _contents(z: zipfile.ZipFile) -> list[tuple[str, str]]:
    """(bin file, instance key) for every line of META-INF/contents.txt."""
    try:
        lines = z.read("META-INF/contents.txt").decode("utf-8", "replace").splitlines()
    except KeyError:
        return []
    out = []
    for line in lines[1:]:
        parts = line.split("*")
        if len(parts) >= 5 and parts[0].strip():
            out.append((parts[4].strip(), parts[0].strip()))
    return out


def _export_schema(jar: Path, out_root: Path, report: dict) -> None:
    with zipfile.ZipFile(jar) as z:
        check_archive_size(z, jar.name)
        for info in z.infolist():
            if not info.filename.lower().endswith(".xml"):
                continue
            raw = z.read(info)
            entry = {"file": info.filename, "jar": jar.name}
            try:
                ET.fromstring(raw)
                entry["well_formed"] = True
            except ET.ParseError as exc:
                entry["well_formed"] = False
                entry["error"] = str(exc)
            dst = out_root / "schema_xml" / _safe_name(info.filename.replace("/", "_"), 200)
            os.makedirs(_lp(str(dst.parent)), exist_ok=True)
            with open(_lp(str(dst)), "wb") as handle:
                handle.write(raw)
            report["schema"].append(entry)


def _export_rules(jar: Path, out_root: Path, omit_null: bool, report: dict, manifest: list, used: set) -> None:
    with zipfile.ZipFile(jar) as z:
        check_archive_size(z, jar.name)
        expected = _contents(z)
        bins = sorted(n for n in z.namelist() if re.match(r"(?:.*/)?instances_\d+\.bin$", n))
        pending = collections.defaultdict(collections.Counter)      # bin -> key -> instances not yet matched
        for b, key in expected:
            pending[Path(b).name][key.upper()] += 1
        for bin_name in bins:
            base = Path(bin_name).name
            result = pr7d.decode_bin(z.read(bin_name), base)
            report["layout"][f"{jar.name}:{bin_name}"] = result.fingerprint()
            report["failed_records"].extend(result.failures)
            if result.framing_error:
                report["unreadable_files"].append({"file": bin_name, "jar": jar.name, "reason": result.framing_error})
            for rec in result.records:
                key = rec.key
                status, reasons = pr7d.assess(rec)
                cls = rec.cls or "(unknown)"
                low = cls.lower()
                if low == DECISION_TABLE:
                    kind, sub = "decision_table", "decision_tables"
                elif low == DECISION_TREE:
                    kind, sub = "decision_tree", "decision_trees"
                else:
                    kind, sub = "other", os.path.join("other", _safe_name(cls, 80))
                meta = collections.OrderedDict([
                    ("class", cls), ("classification", kind), ("instanceKey", key), ("sourceBin", base), ("recordNo", rec.recno),
                    ("ruleSet", rec.find("pyRuleSet") or rec.find("pxTargetRuleSet") or ""),
                    ("ruleSetVersion", rec.find("pyRuleSetVersion") or rec.find("pxTargetRuleSetVersion") or ""),
                    ("decodeStatus", status),
                ])
                fname = _safe_name(f"{base[:-4]}_{rec.recno:05d}_{key or 'no-key'}") + ".xml"
                while fname.lower() in used:
                    fname = fname[:-4] + "_dup.xml"
                used.add(fname.lower())
                dst = out_root / sub / fname
                os.makedirs(_lp(str(dst.parent)), exist_ok=True)
                with open(_lp(str(dst)), "w", encoding="utf-8", newline="") as handle:
                    handle.write(record_xml(rec, meta, omit_null))
                if not _roundtrips(_lp(str(dst)), rec, omit_null):
                    status = "partial"
                    reasons = reasons + ["the written XML did not read back to the same content"]
                listed = pending[base][key.upper()] > 0
                if listed:
                    pending[base][key.upper()] -= 1
                else:
                    reasons = reasons + ["this record is not listed in contents.txt"]
                rel = os.path.relpath(dst, out_root).replace("\\", "/")
                manifest.append({"file": rel, "status": status, "reasons": "; ".join(reasons), "classification": kind, "class": cls,
                                 "instanceKey": key, "sourceBin": base, "recordNo": rec.recno, "ruleSet": meta["ruleSet"],
                                 "ruleSetVersion": meta["ruleSetVersion"]})
                report["records"].append({"file": rel, "status": status, "reasons": reasons, "class": cls, "instanceKey": key,
                                          "sourceBin": base, "recordNo": rec.recno, "classification": kind})
        failed_in = {Path(f["bin"]).name for f in report["failed_records"]}
        unreadable = {Path(u["file"]).name for u in report["unreadable_files"]}
        for base, keys in pending.items():
            for key, count in keys.items():
                for _ in range(count):
                    if base in unreadable:
                        why = "the binary file's framing cannot be read"
                    elif base not in {Path(b).name for b in bins}:
                        why = "the binary file named in contents.txt is not in the archive"
                    elif base in failed_in:
                        why = "no decoded record has this key; some records of this file failed to decode"
                    else:
                        why = "no record in the binary file has this key"
                    manifest.append({"file": "", "status": "not_decoded", "reasons": why, "classification": "", "class": "",
                                     "instanceKey": key, "sourceBin": base, "recordNo": "", "ruleSet": "", "ruleSetVersion": ""})
                    report["records"].append({"file": "", "status": "not_decoded", "reasons": [why], "class": "", "instanceKey": key,
                                              "sourceBin": base, "recordNo": None, "classification": ""})
        report["instances_listed"] += len(expected)


def _summarise(report: dict) -> None:
    counts = collections.Counter(r["status"] for r in report["records"])
    by_class: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    for r in report["records"]:
        by_class[r["class"] or "(not decoded)"][r["status"]] += 1
    reasons = collections.Counter(re.sub(r"^\d+ ", "", why) for r in report["records"] if r["status"] != "decoded" for why in r["reasons"])
    report["summary"] = {
        "instances_listed": report["instances_listed"],
        "decoded": counts["decoded"], "partial": counts["partial"], "not_decoded": counts["not_decoded"],
        "xml_files_written": sum(1 for r in report["records"] if r["file"]),
        "schema_xml_files": len(report["schema"]),
        "failed_records": len(report["failed_records"]),
        "unreadable_files": len(report["unreadable_files"]),
    }
    report["by_class"] = {cls: dict(c) for cls, c in sorted(by_class.items(), key=lambda kv: -sum(kv[1].values()))}
    report["reason_counts"] = dict(reasons.most_common())


def _markdown(report: dict) -> str:
    s = report["summary"]
    lines = ["# Decode report", "",
             f"- Instances listed in contents.txt: **{s['instances_listed']}**",
             f"- Decoded: **{s['decoded']}**",
             f"- Partially decoded: **{s['partial']}**",
             f"- Not decoded: **{s['not_decoded']}**",
             f"- XML files written: {s['xml_files_written']} (+ {s['schema_xml_files']} schema XML files copied as-is)",
             f"- Records that failed to decode: {s['failed_records']}; unreadable binary files: {s['unreadable_files']}", "",
             "`decoded` = fully read with the known layout and every value interpreted. `partial` = content kept in the XML, but part of it is "
             "an unverified layout variant or a binary value kept raw. `not_decoded` = no XML could be written.", ""]
    if report["reason_counts"]:
        lines += ["## Why records are not fully decoded", ""] + [f"- {n} records: {why}" for why, n in report["reason_counts"].items()] + [""]
    lines += ["## By class", "", "| Class | Decoded | Partial | Not decoded |", "|---|---:|---:|---:|"]
    for cls, c in report["by_class"].items():
        lines.append(f"| {cls} | {c.get('decoded', 0)} | {c.get('partial', 0)} | {c.get('not_decoded', 0)} |")
    problems = [r for r in report["records"] if r["status"] != "decoded"]
    if problems:
        lines += ["", f"## Records needing attention ({len(problems)})", ""]
        for r in problems[:500]:
            lines.append(f"- **{r['status']}** `{r['instanceKey']}` - {'; '.join(r['reasons'])}")
        if len(problems) > 500:
            lines.append(f"- ... and {len(problems) - 500} more (see {REPORT_NAME})")
    if report["failed_records"]:
        lines += ["", "## Records whose structure could not be read", ""]
        lines += [f"- {f['bin']} record {f['record']}: {f['error']}" for f in report["failed_records"][:200]]
    lines += ["", "## Binary layout seen", "",
              "Compare these across exports of different Pega releases; a new release that changes the layout shows up here.", ""]
    for name, fp in report["layout"].items():
        lines.append(f"- `{name}`: sections {fp['section_sets']}, page flags {fp['page_flags']}, type modes {fp['type_modes']}, warnings {fp['warning_codes'] or 'none'}")
    return "\n".join(lines) + "\n"


def export_rule_xml(source_dir: str | Path, output_dir: str | Path, *, omit_null: bool = False) -> dict:
    """Write every record of the export under ``source_dir`` as XML into ``output_dir`` and return the decode report."""
    source_dir, out_root = Path(source_dir), Path(output_dir)
    if out_root.is_dir() and (out_root / REPORT_NAME).is_file():
        shutil.rmtree(_lp(str(out_root)))               # our own previous output only; long rule file names need the long-path form
    out_root.mkdir(parents=True, exist_ok=True)
    report: dict = {"source": str(source_dir), "schema": [], "records": [], "failed_records": [], "unreadable_files": [],
                    "layout": {}, "instances_listed": 0}
    manifest: list[dict] = []
    used: set[str] = set()
    for jar in _find_jars(source_dir, "_schema.jar"):
        _export_schema(jar, out_root, report)
    rules = _find_jars(source_dir, "_rules.jar")
    if not rules:
        report["unreadable_files"].append({"file": "", "jar": "", "reason": f"no *_rules.jar found under {source_dir}"})
    for jar in rules:
        try:
            _export_rules(jar, out_root, omit_null, report, manifest, used)
        except (zipfile.BadZipFile, OSError) as exc:
            report["unreadable_files"].append({"file": jar.name, "jar": jar.name, "reason": str(exc)})
    _summarise(report)
    columns = ["file", "status", "reasons", "classification", "class", "instanceKey", "sourceBin", "recordNo", "ruleSet", "ruleSetVersion"]
    with open(out_root / "manifest.csv", "w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        writer.writerows(manifest)
    (out_root / REPORT_NAME).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    (out_root / "decode_report.md").write_text(_markdown(report), encoding="utf-8")
    return report
