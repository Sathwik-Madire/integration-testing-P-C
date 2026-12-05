"""Read the pipeline's rule XML (``<output>/xml``) as the nested dict the integration mappers work on.

The pipeline decodes the export once (``parsers.rule_xml_export``). This module only *reads* that XML. It turns a record
into the same dict the original zip-based ``parser_integration`` built from the binary tree:

* ``px*`` / ``pz*`` system properties are dropped (except ``pxObjClass`` and ``pxSubscript``);
* unset (``null``) / empty values and empty containers are dropped;
* page lists become lists of dicts, value lists become lists, embedded pages become dicts, ``pegaPageRef`` is kept;
* values of properties named like a password / secret / token are replaced by ``***REDACTED***``;
* a value list whose items run past its declared count (the target XML keeps them in ``<slack>``) becomes the
  ``_array_count_mismatch`` shape (stored count + every entry) so access-group roles are not lost;
* an opaque binary value becomes ``{"_binary_bytes": n, "_sha256_prefix": ...}``.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import os
import re
import xml.etree.ElementTree as ET

SECRET_RE = re.compile(r"pass(word|wd|phrase)|secret|token|apikey|api_key|credential|privatekey|private_key|pwd", re.I)
BENIGN_RE = re.compile(r"lifetime|expir|option|type|endpoint|url|uri|profile|name|scope|grant|use|enabled|count|size|interval", re.I)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
REDACTED = "***REDACTED***"
KEEP_PX = {"pxObjClass", "pxSubscript"}
_KIND = {"s": "s", "?": "s", "u": "s", "J": "s", "l": "l", "L": "L", "g": "P", "G": "P", "S": "P"}
_TYPE = re.compile(r"^@Z:([slgLGSJu?])")
_SKIP_ROOT = {"orphanStrings", "orphanBlobs"}


def is_secret(name):
    return bool(SECRET_RE.search(name)) and not BENIGN_RE.search(name)


def mask_text(v):
    if isinstance(v, str):
        return EMAIL_RE.sub(lambda m: m.group(0)[0] + "***@" + m.group(0).split("@", 1)[1], v)
    if isinstance(v, list):
        return [mask_text(x) for x in v]
    if isinstance(v, dict):
        return {k: mask_text(x) for k, x in v.items()}
    return v


def long_path(path):
    """Windows long-path prefix: the rule XML file names are long."""
    path = os.path.abspath(str(path))
    if os.name == "nt" and not path.startswith("\\\\?\\"):
        return "\\\\?\\" + path
    return path


def _text(el):
    if el.get("null") == "true":
        return None
    t = el.text or ""
    if el.get("encoding") == "utf16be-hex":
        return bytes.fromhex(t).decode("utf-16-be", "surrogatepass")
    return t


def _blob(el):
    raw = el.get("raw") if el.get("encoding") == "java-serialized" else el.text
    try:
        b = base64.b64decode(raw or "")
    except ValueError:
        b = b""
    return {"_binary_bytes": len(b), "_sha256_prefix": hashlib.sha256(b).hexdigest()[:16]}


def _value_list(el):
    items = [x for x in (_text(i) for i in el if i.tag == "item") if x is not None]
    slack = el.find("slack")
    if slack is None:
        return items
    extra = [_text(i) for i in slack if i.tag == "item"]
    if len(extra) != len(list(slack)) or any(x is None for x in extra):
        return items  # a non-string word in the slack: not a role-style list, keep the declared items
    return {"_array_count_mismatch": True, "stored_count": len(items),
            "entries": [_text(i) for i in el if i.tag == "item"] + extra}


def element_to_json(el, mask=False, keep_system=False):
    out = {}
    for c in el:
        if c.tag in _SKIP_ROOT:
            continue
        if c.tag == "pegaPageRef":
            out["pegaPageRef"] = c.text or ""
            continue
        name = c.get("name") if c.tag == "prop" else c.tag
        if name is None:
            continue
        if not keep_system and name.startswith(("px", "pz")) and name not in KEEP_PX:
            continue
        m = _TYPE.match(c.get("pegaType") or "")
        kind = _KIND[m.group(1)] if m else "s"
        if c.get("null") == "true" or c.get("empty") == "true":
            continue
        if c.get("encoding") in ("base64", "java-serialized"):
            v = _blob(c)
        elif kind == "s":
            v = _text(c)
        elif kind == "l":
            v = _value_list(c)
        elif kind == "L":
            v = [x for x in (element_to_json(p, mask, keep_system) for p in c if p.tag == "page") if x]
        else:
            v = element_to_json(c, mask, keep_system)
        if v is None or v in ("", [], {}):
            continue
        if kind == "s" and is_secret(name):
            v = REDACTED
        elif mask:
            v = mask_text(v)
        if name in out:  # duplicate property name in one page: keep the first, never overwrite
            continue
        out[name] = v
    return out


def top_scalar(root, name):
    """Text of a top-level scalar property (``""`` when absent or unset)."""
    for c in root:
        if c.tag == name and c.get("null") != "true" and len(c) == 0:
            return c.text or ""
    return ""


def read_manifest(xml_dir):
    """Rows of ``manifest.csv`` in the order the pipeline wrote them; ``None`` when there is no manifest."""
    path = os.path.join(str(xml_dir), "manifest.csv")
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def walk_manifest(xml_dir):
    """Fallback when there is no manifest: one row per XML file, built from the root element's attributes."""
    rows = []
    base = str(xml_dir)
    for dp, dn, fs in os.walk(base):
        dn.sort()
        for fn in sorted(fs):
            if not fn.endswith(".xml"):
                continue
            rel = os.path.relpath(os.path.join(dp, fn), base).replace("\\", "/")
            if rel.startswith("schema_xml/"):
                continue
            try:
                root = ET.parse(long_path(os.path.join(dp, fn))).getroot()
            except (ET.ParseError, OSError):
                rows.append({"file": rel, "status": "not_decoded", "reasons": "unreadable XML", "class": "", "instanceKey": "",
                             "sourceBin": "", "recordNo": "", "ruleSet": "", "ruleSetVersion": ""})
                continue
            rows.append({"file": rel, "status": root.get("decodeStatus", "decoded"), "reasons": "", "class": root.get("class", ""),
                         "instanceKey": root.get("instanceKey", ""), "sourceBin": root.get("sourceBin", ""),
                         "recordNo": root.get("recordNo", ""), "ruleSet": root.get("ruleSet", ""),
                         "ruleSetVersion": root.get("ruleSetVersion", "")})
    return rows


def load_rows(xml_dir):
    rows = read_manifest(xml_dir)
    return rows if rows is not None else walk_manifest(xml_dir)


def parse_file(xml_dir, rel):
    return ET.parse(long_path(os.path.join(str(xml_dir), *rel.split("/")))).getroot()
