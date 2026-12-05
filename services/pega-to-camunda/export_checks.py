"""Checks on a Pega export, in plain words: nothing here asks an AI and nothing is guessed.

Four checks read what the analysis already produced:

1. version   - the Pega release the export was saved by, against the releases Orkest supports (graph_results.json `pega_version`);
2. records   - how many records were read, and what the unread ones are (coverage_report.json);
3. contents  - the full list of what the export holds, by Pega rule type (graph_results.json `instance_inventory`);
4. sources   - whether the stage and status names in the case type agree with the application documents the person added.

Every value comes from those files; the plain titles of rule types come from configuration/pega-rule-types.json.
`build_checks()` is pure (it reads the files it is given and nothing else) and `render_markdown()` turns its result into report sections.
Run as a script it prints the checks as JSON: ``python export_checks.py --out <output dir> [--docs <folder>]``.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path

from versions import registry

REPO = Path(__file__).resolve().parents[2]
RULE_TYPES_FILE = "pega-rule-types.json"
CHECKS_NAME = "export-checks.json"
DOC_SUFFIXES = {".md", ".txt"}


def load_rule_types(path: Path | None = None) -> dict:
    """The plain titles and settings for rule types. A missing file means every type is shown by its raw name."""
    target = path or Path(os.environ.get("PEGA_RULE_TYPES_FILE") or REPO / "configuration" / RULE_TYPES_FILE)
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def _and_list(items: list[str]) -> str:
    items = [str(i) for i in items]
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def humanise(raw: str) -> str:
    """A raw Pega name made readable: RULE-FOO-BAR becomes 'Foo bar'."""
    text = re.sub(r"^(RULE|DATA|LINK|HISTORY)-", "", str(raw or ""), flags=re.I)
    text = re.sub(r"[-_]+", " ", text).strip().lower()
    return text[:1].upper() + text[1:] if text else str(raw or "Unnamed")


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(name or "").casefold()).strip()


def _display_name(row: dict) -> str:
    """The name of a record for a person. A name that is only a version stamp ('#2026...') is replaced by the record's class name."""
    for key in ("rule_name", "instance_name"):
        name = str(row.get(key) or "").strip()
        if name and not name.startswith("#"):
            return name
    return str(row.get("class_name") or "").strip()


# 1. Version ---------------------------------------------------------------------------------------------------------------------------

def _evidence_of(line: str | None) -> dict | None:
    """The registry's evidence level for a listed line (computed from recorded real-export runs), or None when the line is not known."""
    if not line:
        return None
    try:
        info = registry.describe(line)
    except registry.RegistryError:
        return None
    return {"level": info["evidenceLevel"], "runs": info["evidenceRuns"]}


def version_check(graph: dict, coverage: dict | None = None) -> dict:
    """What version saved the export and whether Orkest reads it. A listed line is never called unsupported and raises no decision: the person is told what
    was read in their own export. An unknown, conflicting or unlisted version still needs a decision. Which lines are listed comes from the registry."""
    pv = graph.get("pega_version")
    # A graph with no version, or one built before versions were read by line (no `line` key), cannot be judged: its stored answer may be out of date.
    if not isinstance(pv, dict) or "line" not in pv:
        return {"id": "version", "title": "Pega version", "state": "undetected", "needsDecision": False, "found": None, "supported": [], "line": None, "evidence": None,
                "statement": "This graph was built before the version check read Pega versions by line, so it is not known which Pega version saved the export. Rebuild the graph to run the check."}
    supported = registry.lines()
    wanted = "Pega " + (_and_list(supported) or "none listed")
    status = pv.get("status")
    found = pv.get("version") or pv.get("display")
    line = pv.get("line") if status == "supported" else None
    base = {"id": "version", "title": "Pega version", "found": found if pv.get("detected") else None, "supported": supported, "line": line, "evidence": _evidence_of(line)}
    if status == "supported":
        counts = ""
        if isinstance(coverage, dict):
            counts = f" {int(coverage.get('decoded_records') or 0)} of {int(coverage.get('expected_records') or 0)} records were read in this export."
        return {**base, "state": "ok", "needsDecision": False, "statement": f"Pega Platform {found} detected. Orkest reads this version.{counts}"}
    if status == "unsupported":
        return {**base, "state": "unsupported", "needsDecision": True,
                "statement": f"The export was saved by Pega Platform {found}. Orkest reads {wanted}; this version is not one of them. "
                             "Orkest read the export anyway, but check the results more closely. This becomes an open question for you in the planning interview."}
    if status == "conflicting":
        return {**base, "state": "conflicting", "needsDecision": True,
                "statement": f"The export names more than one Pega version, so Orkest cannot tell which one it is. Orkest reads {wanted}. "
                             "Check the results more closely. This becomes an open question for you in the planning interview."}
    return {**base, "state": "unknown", "needsDecision": True,
            "statement": f"The export does not say which Pega version saved it, and Orkest did not guess. Orkest reads {wanted}. "
                         "Check the results more closely. This becomes an open question for you in the planning interview."}


# 2. Records read ----------------------------------------------------------------------------------------------------------------------

def _is_history(key: str, cfg: dict) -> bool:
    return any(str(key).upper().startswith(p) for p in cfg.get("history_prefixes") or [])


def _record_name(key: str, by_key: dict) -> tuple[str, str]:
    """(plain rule type, name) of an unread record, from the inventory when it has the record, else from its key."""
    row = by_key.get(key) or {}
    kind = str(row.get("instance_class") or str(key).split(" ", 1)[0])
    name = _display_name(row) if row else ""
    if not name:
        parts = str(key).split(" ")
        name = parts[1] if len(parts) > 1 else str(key)
    return kind, name


def _history_of(key: str) -> tuple[str, str]:
    """(rule type, name) a history record is the old history of, from its key: 'HISTORY-RULE RULE-APPLICATION SHOP 01.01.01!2026...' -> ('RULE-APPLICATION', 'SHOP')."""
    parts = str(key).split(" ")
    kind = parts[1] if len(parts) > 1 else "HISTORY"
    name = parts[2].split("!")[0] if len(parts) > 2 else ""
    return kind, name


def _plain_reason(technical: str, cfg: dict) -> str:
    """A reason the reader recorded, in plain words (configuration/pega-rule-types.json `unread_reasons`); an unknown reason gets the general sentence, never raw text alone."""
    for entry in cfg.get("unread_reasons") or []:
        if isinstance(entry, dict) and str(entry.get("match") or "") and str(entry["match"]) in str(technical or ""):
            return str(entry.get("plain") or "")
    return str(cfg.get("unread_default_reason") or technical or "")


def unread_keys(coverage: dict | None) -> set[str]:
    """The keys of every record that was listed in the export but not read."""
    if not isinstance(coverage, dict):
        return set()
    return {str(r.get("instance_key")) for r in (coverage.get("undecoded") or []) + (coverage.get("missing") or []) if isinstance(r, dict) and r.get("instance_key")}


def records_check(graph: dict, coverage: dict | None, cfg: dict) -> dict:
    base = {"id": "records", "title": "Records read"}
    if not isinstance(coverage, dict):
        return {**base, "state": "unknown", "needsDecision": False, "read": None, "total": None, "history": 0, "real": [],
                "statement": "The check of how many records were read has not been run for this export, so it is not known whether every record was read. Rebuild the graph to run it."}
    titles = cfg.get("titles") or {}
    by_key = {r.get("instance_key"): r for r in graph.get("instance_inventory") or [] if isinstance(r, dict)}
    total = int(coverage.get("expected_records") or 0)
    read = int(coverage.get("decoded_records") or 0)
    left = [r for r in (coverage.get("undecoded") or []) + (coverage.get("missing") or []) if isinstance(r, dict)]
    history = [r for r in left if _is_history(r.get("instance_key", ""), cfg)]
    real = []
    for r in left:
        if _is_history(r.get("instance_key", ""), cfg):
            continue
        kind, name = _record_name(r.get("instance_key", ""), by_key)
        real.append({"type": kind, "typeTitle": titles.get(kind.upper()) or humanise(kind), "name": name})
    # Every record that was not read, in plain words: real rules first (they need attention), then old history (nothing is lost).
    effects = cfg.get("unread_effects") or {}
    unread = []
    for r in left:
        key = r.get("instance_key", "")
        if _is_history(key, cfg):
            inner, name = _history_of(key)
            unread.append({"kind": "history", "type": inner, "typeTitle": f"History of: {titles.get(inner.upper()) or humanise(inner)}", "name": name,
                           "reason": _plain_reason(r.get("reason"), cfg), "technicalReason": str(r.get("reason") or ""), "effect": str(effects.get("history") or "")})
        else:
            kind, name = _record_name(key, by_key)
            unread.append({"kind": "rule", "type": kind, "typeTitle": titles.get(kind.upper()) or humanise(kind), "name": name,
                           "reason": _plain_reason(r.get("reason"), cfg), "technicalReason": str(r.get("reason") or ""), "effect": str(effects.get("rule") or "")})
    unread.sort(key=lambda u: (u["kind"] != "rule", u["typeTitle"].casefold(), u["name"].casefold()))
    cap = int(cfg.get("unread_list_cap") or 500)
    errors = [e for e in coverage.get("parse_errors") or [] if isinstance(e, dict)]
    line = f"{read} of {total} records read."
    if not left:
        statement = line + " Every record in the export was read."
        state, needs = "ok", False
    else:
        parts = []
        if history:
            parts.append(f"{len(history)} {'is' if len(history) == 1 else 'are'} old change history (history records, not rules), so nothing is lost")
        if real:
            parts.append(f"{len(real)} {'is a real rule' if len(real) == 1 else 'are real rules'} that could not be read: " + "; ".join(f"{r['typeTitle']} \"{r['name']}\"" for r in real[:10]))
        statement = f"{line} {len(left)} could not be read: " + " and ".join(parts) + "."
        state, needs = ("warning", True) if real else ("history_only", False)
        if real:
            statement += " What these rules do is unknown, so they become an open question for you in the planning interview."
    if errors:
        statement += f" {len(errors)} part{'s' if len(errors) != 1 else ''} of the export reported a reading error (see Technical details)."
        state, needs = "warning", True
    return {**base, "state": state, "needsDecision": needs, "read": read, "total": total, "history": len(history), "real": real, "readingErrors": len(errors),
            "unread": unread[:cap], "unreadTotal": len(unread), "unreadTruncated": len(unread) > cap, "statement": statement}


# 3. What the export contains ----------------------------------------------------------------------------------------------------------

def contents_check(graph: dict, cfg: dict, unread: set[str] | None = None) -> dict:
    inv = [r for r in graph.get("instance_inventory") or [] if isinstance(r, dict)]
    base = {"id": "contents", "title": "What the export contains", "needsDecision": False}
    if not inv:
        return {**base, "state": "unknown", "history": 0, "groups": [], "dataRows": 0, "total": 0,
                "statement": "This graph does not carry the list of records in the export. Rebuild the graph to read it."}
    titles = cfg.get("titles") or {}
    count_only = {t.upper() for t in cfg.get("count_only_types") or []}
    prefixes = tuple(p.upper() for p in cfg.get("pega_prefixes") or [])
    history = 0
    data_rows = 0
    by_type: dict[str, list[str]] = {}
    unread_by_type: dict[str, list[str]] = {}
    for r in inv:
        kind = str(r.get("instance_class") or r.get("rule_type") or "").upper()
        if _is_history(kind, cfg):
            history += 1
            continue
        if prefixes and not kind.startswith(prefixes):
            data_rows += 1
            continue
        name = _display_name(r)
        by_type.setdefault(kind, []).append(name)
        if unread and str(r.get("instance_key")) in unread:
            unread_by_type.setdefault(kind, []).append(name)
    groups = []
    for kind, names in sorted(by_type.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        counted = kind in count_only
        left_over = unread_by_type.get(kind, [])
        groups.append({"type": kind, "title": titles.get(kind) or humanise(kind), "count": len(names), "countedOnly": counted, "readCount": len(names) - len(left_over),
                       "names": [] if counted else sorted({n for n in names if n}, key=str.casefold),
                       "unreadNames": [] if counted else sorted({n for n in left_over if n}, key=str.casefold)})
    return {**base, "state": "ok", "history": history, "groups": groups, "dataRows": data_rows, "total": len(inv),
            "listCap": int(cfg.get("list_cap") or 8), "dataRowsTitle": cfg.get("data_rows_title") or "Data rows", "historyTitle": cfg.get("history_title") or "History records",
            "statement": f"{len(inv)} records in all: {history} history records, {data_rows} data rows and {sum(g['count'] for g in groups)} real records of {len(groups)} kinds."}


# 4. Do the sources agree? -------------------------------------------------------------------------------------------------------------

_STAGE = re.compile(r"^\W*(?:alternate\s+)?stage\s*:\s*(.+?)\s*\|?\s*$", re.I)
_BULLET = re.compile(r"^[\s|]*(?:[•·]\s*|[\-*]\s+)(.+?)\s*\|?\s*$")
_MARKUP_ONLY = re.compile(r"^[\s|\-_=:*·•]*$")  # a table rule such as '---' or '| --- |': markup, never a name


def _is_name(text: str) -> bool:
    """A name has at least one letter or digit: '--' and other table-markup leftovers are not names."""
    return bool(re.search(r"[^\W_]", str(text or "")))


def read_document_names(docs_dir: Path | None) -> dict:
    """Stage and status names the documents state, one line each: 'Stage: X in Y', 'Alternate stage: X in Y', and bullets under 'Status associated:'."""
    out = {"files": [], "stages": [], "statuses": []}
    if docs_dir is None or not docs_dir.is_dir():
        return out
    for f in sorted(docs_dir.iterdir()):
        if not f.is_file() or f.suffix.lower() not in DOC_SUFFIXES:
            continue
        try:
            lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        out["files"].append(f.name)
        under_status = False
        for line in lines:
            m = _STAGE.match(line)
            if m:
                under_status = False
                name = re.split(r"\s+in\s+", m.group(1))
                stage = " in ".join(name[:-1]) if len(name) > 1 else name[0]
                if _is_name(stage):
                    out["stages"].append(stage.strip())
                continue
            if re.match(r"^\W*status associated\s*:", line, re.I):
                under_status = True
                continue
            if _MARKUP_ONLY.match(line):
                continue  # table markup between a heading and its list does not end the list
            b = _BULLET.match(line)
            if under_status and b:
                if _is_name(b.group(1)):
                    out["statuses"].append(b.group(1).strip())
            else:
                under_status = False
    return out


def _export_stages(graph: dict) -> list[str]:
    names: list[str] = []
    for case in ((graph.get("operational_facts") or {}).get("case_service_levels") or []):
        for s in (case or {}).get("stages") or []:
            if isinstance(s, dict) and s.get("name"):
                names.append(str(s["name"]))
    return names


def _export_statuses(graph: dict) -> list[str]:
    out = []
    for r in graph.get("instance_inventory") or []:
        if isinstance(r, dict) and str(r.get("instance_class", "")).upper() == "RULE-OBJ-FIELDVALUE":
            name = str(r.get("instance_name") or r.get("rule_name") or "")
            if name.upper().startswith("PYSTATUSWORK!"):
                out.append(name.split("!", 1)[1].split(" #", 1)[0].strip().title())
    return out


def _compare(export: list[str], doc: list[str]) -> dict:
    ex = {_norm(n): n for n in export}
    dc = {_norm(n): n for n in doc}
    return {"both": sorted(ex[k] for k in ex if k in dc), "onlyExport": sorted(ex[k] for k in ex if k not in dc), "onlyDocument": sorted(dc[k] for k in dc if k not in ex)}


def _lists_only_final(doc_statuses: list[str], cfg: dict) -> bool:
    """True when every status the document lists starts with one of the configured final-status prefixes (Pega's 'Resolved-...')."""
    prefixes = [_norm(p) for p in cfg.get("final_status_prefixes") or [] if _norm(p)]
    return bool(doc_statuses and prefixes and all(any(_norm(s).startswith(p) for p in prefixes) for s in doc_statuses))


def sources_check(graph: dict, docs_dir: Path | None, screens_dir: Path | None = None, cfg: dict | None = None) -> dict:
    cfg = cfg or {}
    base = {"id": "sources", "title": "Do the sources agree?"}
    shots = sorted(f.name for f in screens_dir.iterdir() if f.is_file()) if screens_dir is not None and screens_dir.is_dir() else []
    shot_line = (f"{len(shots)} screenshot{'s were' if len(shots) != 1 else ' was'} added. A program cannot read pictures, so the stage names on them are compared by the AI in the planning interview."
                 if shots else "No screenshots were added. When you add some, the AI compares the stage names on them in the planning interview.")
    docs = read_document_names(docs_dir)
    if not docs["files"]:
        return {**base, "state": "no_document", "needsDecision": False, "documents": [], "screenshots": len(shots),
                "stages": {"both": [], "onlyExport": [], "onlyDocument": []}, "statuses": {"both": [], "onlyExport": [], "onlyDocument": []},
                "statement": f"No document to compare with. {shot_line}"}
    ex_stages, ex_status = _export_stages(graph), _export_statuses(graph)
    stages, statuses = _compare(ex_stages, docs["stages"]), _compare(ex_status, docs["statuses"])
    base.update({"documents": docs["files"], "screenshots": len(shots), "stages": stages, "statuses": statuses})
    if not docs["stages"] and not docs["statuses"]:
        return {**base, "state": "nothing_comparable", "needsDecision": False,
                "statement": f"The document{'s' if len(docs['files']) != 1 else ''} you added do not list stages or statuses in a form a program can compare, so the AI compares them in the planning interview. {shot_line}"}
    if not ex_stages and not ex_status:
        return {**base, "state": "nothing_comparable", "needsDecision": False,
                "statement": f"The export does not list stage or status names to compare with the document. {shot_line}"}
    final_only = _lists_only_final(docs["statuses"], cfg)
    base["statuses"] = {**statuses, "documentListsOnlyFinal": final_only}
    # A stage that differs, or a status the document lists that the export lacks, is a disagreement the person must settle.
    # A status only the export has is information: the document may list only the final statuses (see _lists_only_final).
    differ = bool(stages["onlyExport"] or stages["onlyDocument"] or statuses["onlyDocument"])
    notes = bool(statuses["onlyExport"])
    parts = []
    for one, many, c in (("stage", "stages", stages), ("status", "statuses", statuses)):
        if one == "stage" and c["onlyExport"]:
            parts.append(f"the export has the {one if len(c['onlyExport']) == 1 else many} {_and_list(c['onlyExport'])} but the document does not list {'it' if len(c['onlyExport']) == 1 else 'them'}")
        if c["onlyDocument"]:
            parts.append(f"the document lists the {one if len(c['onlyDocument']) == 1 else many} {_and_list(c['onlyDocument'])} but the export does not")
    info = ""
    if notes:
        n = len(statuses["onlyExport"])
        info = (f" The export also has {n} status{'es' if n != 1 else ''} the document does not list. "
                + ("The document lists only the final statuses, so the statuses a case passes through on the way are expected to be missing from it: this is for your information, not a disagreement."
                   if final_only else "This is for your information, not a disagreement: the document may simply not list every status."))
    if differ:
        statement = ("Needs a decision: " + "; ".join(parts) + ". Decide which names the new process should use. This becomes an open question for you in the planning interview." + info + " " + shot_line)
    else:
        statement = (f"The stage and status names the document lists agree with the export ({len(stages['both'])} stages, {len(statuses['both'])} statuses)." + info + " " + shot_line)
    state = "differs" if differ else ("notes" if notes else "agree")
    return {**base, "state": state, "needsDecision": differ, "statement": statement}


# Everything ---------------------------------------------------------------------------------------------------------------------------

def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def build_checks(graph: dict, coverage: dict | None, docs_dir: Path | None = None, screens_dir: Path | None = None, cfg: dict | None = None) -> dict:
    cfg = load_rule_types() if cfg is None else cfg
    checks = {"version": version_check(graph, coverage), "records": records_check(graph, coverage, cfg), "contents": contents_check(graph, cfg, unread_keys(coverage)), "sources": sources_check(graph, docs_dir, screens_dir, cfg)}
    checks["needsDecision"] = [c["id"] for c in (checks["version"], checks["records"], checks["sources"]) if c["needsDecision"]]
    return checks


def context_dirs(output_dir: Path) -> tuple[Path, Path]:
    """The folders Studio keeps the person's documents and screenshots in, beside the output folder."""
    ctx = output_dir.parent / "context"
    return ctx / "docs", ctx / "screens"


def checks_for_output(output_dir: Path, docs_dir: Path | None = None) -> dict | None:
    """The checks of one project's output folder (None when it has no graph yet). The documents are read now, so documents added later count."""
    graph = _read_json(output_dir / "graph" / "graph_results.json")
    if graph is None:
        return None
    docs, screens = context_dirs(output_dir)
    return build_checks(graph, _read_json(output_dir / "coverage_report.json"), docs_dir or docs, screens)


def _evidence_lines(v: dict) -> list[str]:
    """For auditors: how well the detected line is evidenced (never a warning to the person)."""
    e = v.get("evidence")
    if not isinstance(e, dict) or not v.get("line"):
        return []
    text = f"verified on {e['runs']} real export{'' if e['runs'] == 1 else 's'}." if e.get("level") == "verified" else "not yet verified on a real export."
    return [f"Evidence for Pega {v['line']}: {text}", ""]


def render_markdown(checks: dict) -> list[str]:
    """The report sections for the four checks."""
    v, r, c, s = checks["version"], checks["records"], checks["contents"], checks["sources"]
    flag = lambda x: " (needs your decision)" if x["needsDecision"] else ""  # noqa: E731
    out = ["## Checks on your export", "", "Read these first. Each one that says it needs your decision is also an open question in the planning interview.", "",
           f"### Pega version{flag(v)}", "", v["statement"], "", *_evidence_lines(v),
           f"### Records read{flag(r)}", "", r["statement"], ""]
    if r.get("history") or r.get("real"):
        out += [f"- History records not read: {r.get('history', 0)}", f"- Real rules not read: {len(r.get('real', []))}", ""]
    out += [f"### Do the sources agree?{flag(s)}", "", s["statement"], ""]
    for label, key in (("Stages", "stages"), ("Statuses", "statuses")):
        cmp_ = s.get(key) or {}
        if cmp_.get("both") or cmp_.get("onlyExport") or cmp_.get("onlyDocument"):
            out.append(f"- {label} in both: {', '.join(cmp_['both']) or 'none'}")
            out.append(f"- {label} only in the export: {', '.join(cmp_['onlyExport']) or 'none'}")
            out.append(f"- {label} only in the document: {', '.join(cmp_['onlyDocument']) or 'none'}")
    out += ["", "## What the export contains", "", c["statement"], ""]
    if c["groups"] or c.get("history"):
        cap = c.get("listCap", 8)
        out += [f"- {c['historyTitle']}: {c['history']}"]
        if c.get("dataRows"):
            out.append(f"- {c['dataRowsTitle']}: {c['dataRows']}")
        out.append("")
        for g in c["groups"]:
            names = g["names"]
            if g["countedOnly"] or not names:
                out.append(f"- **{g['title']}**: {g['count']} (counted, not listed)")
            else:
                more = f", and {len(names) - cap} more" if len(names) > cap else ""
                out.append(f"- **{g['title']}**: {g['count']} ({', '.join(names[:cap])}{more})")
        out.append("")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="the project's output folder")
    ap.add_argument("--docs", help="folder of converted documents (default: the context/docs folder beside the output folder)")
    args = ap.parse_args()
    out = Path(args.out)
    checks = checks_for_output(out, Path(args.docs) if args.docs else None)
    if checks is None:
        print("No graph yet.", file=sys.stderr)
        return 2
    (out / CHECKS_NAME).write_text(json.dumps(checks, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(checks))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
