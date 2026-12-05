"""Integration inventory built from the pipeline's rule XML (``manifest.csv`` + the Rule-Application record).

Replaces ``extract_rap_inventory.py``, which re-opened the export zip to read ``contents.txt``. The manifest has one row
per instance with the same key, so names and classes are identical. The export's own ruleset/version/availability/updated come
from ``META-INF/contents.txt`` (an index, read from the pipeline's ``source`` folder when it exists; ``contents.read_contents``);
without it the ruleset and version are the rule XML's own properties and ``availability`` / ``updated`` stay empty.

Export metadata (artifact, engine version, export date) lives in ``META-INF/MANIFEST.MF`` of the export, not in the rule
XML; it is read from the pipeline's ``source`` folder next to ``xml`` when that folder exists.
"""
import os
import re
from collections import Counter

from .contents import read_contents
from .xml_reader import element_to_json, load_rows, parse_file

TS_RE = re.compile(r"\s+#(\d{8}T\d{6}\.\d{3} GMT)$")
_DECODED = ("decoded", "partial")


def _manifest_mf(source_dir):
    out = {}
    if not source_dir:
        return out
    for rel in ("META-INF/MANIFEST.MF", "MANIFEST.MF"):
        p = os.path.join(source_dir, *rel.split("/"))
        if os.path.isfile(p):
            with open(p, encoding="utf-8", errors="replace") as f:
                for line in f.read().splitlines():
                    if ":" in line:
                        k, v = line.split(":", 1)
                        out.setdefault(k.strip(), v.strip())
            break
    return out


def _app_summary(xml_dir, rows):
    out = []
    for r in rows:
        if r.get("class", "").lower() != "rule-application" or r["status"] not in _DECODED:
            continue
        try:
            a = element_to_json(parse_file(xml_dir, r["file"]), keep_system=True)
        except Exception:  # noqa: BLE001 - an unreadable application record is skipped, not fatal
            continue
        rs_list = a.get("pyRuleSetList", [])
        if isinstance(rs_list, dict):
            rs_list = rs_list.get("entries", [])
        out.append({
            "name": a.get("pyRuleName") or a.get("pxInsName"),
            "label": a.get("pyLabel"),
            "ruleset": a.get("pyRuleSet"),
            "version": a.get("pyProductVersion"),
            "description": a.get("pyDescription"),
            "ruleset_list": rs_list,
            "built_on": [d.get("pyAppName") for d in a.get("pyDependsOnList", []) if isinstance(d, dict)],
            "class_of_app": {k: a.get(k) for k in ("pyDataClassOfApp", "pyIntClassOfApp", "pyLinkClassOfApp") if a.get(k)},
            "work_types": [w.get("pyWorkTypeImplementationClassName") for w in a.get("pyWorkMetaData", []) if isinstance(w, dict)],
        })
    return out


def build_inventory(xml_dir, *, source_dir=None, include_history=False, rows=None, contents=None):
    """Same JSON the original ``extract_rap_inventory.py`` wrote (schema pega-rap-inventory/1)."""
    rows = load_rows(xml_dir) if rows is None else rows
    inst, skipped = [], Counter()
    contents = contents if contents is not None else read_contents(source_dir)
    for r in rows:
        key = r.get("instanceKey", "")
        if not key:
            continue
        cls, _, rest = key.partition(" ")
        if cls.startswith("HISTORY-") and not include_history:
            skipped["HISTORY-*"] += 1
            continue
        m = TS_RE.search(rest)
        c = contents.get((r.get("sourceBin", ""), key), {})
        inst.append({
            "class": cls,
            "name": TS_RE.sub("", rest),
            "ruleset": c.get("ruleset", r.get("ruleSet", "")),
            "version": c.get("version", r.get("ruleSetVersion", "")),
            "availability": c.get("availability", ""),
            "updated": c.get("updated", ""),
            "owning_file": r.get("sourceBin", ""),
            "rule_timestamp": m.group(1) if m else "",
            "kind": "rule" if m else "data",
        })
    mf = _manifest_mf(source_dir)
    return {
        "schema": "pega-rap-inventory/1",
        "source": {
            "file": os.path.basename(os.path.normpath(os.path.dirname(os.path.abspath(str(xml_dir))))),
            "artifact": mf.get("ArtifactName"),
            "artifact_version": mf.get("ArtifactVersion"),
            "archive_type": mf.get("Pega-Archive-Type"),
            "engine_version": mf.get("Engine-Version") or mf.get("PRPC-Engine"),
            "declared_instance_count": mf.get("Instance-Count"),
            "export_date": mf.get("Export-Date"),
        },
        "applications": _app_summary(xml_dir, rows),
        "counts_by_class": dict(Counter(i["class"] for i in inst).most_common()),
        "counts_by_ruleset": dict(Counter(i["ruleset"] for i in inst).most_common()),
        "skipped": dict(skipped),
        "note": "Names and classes only. Settings come from parsed/integration-extract.json.",
        "instances": inst,
    }
