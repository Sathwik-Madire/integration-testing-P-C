#!/usr/bin/env python3
"""map_connectors.py - deterministic one-to-one mapping of Pega connectors to Camunda 8 connectors.

Reads the parser output (parser_integration.py -> integration-extract.json) and maps every Pega outbound
integration to the Camunda 8 out-of-the-box connector that replaces it, field by field:

  Pega                          Camunda 8 connector (element template id)               match       module
  Rule-Connect-REST             REST (io.camunda.connectors.HttpJson.v2)                one_to_one  connector_map_rest.py
  Rule-Connect-HTTP             REST                                                    partial     connector_map_rest.py
  Rule-Connect-SOAP             SOAP (io.camunda:soap)                                  one_to_one  connector_map_soap.py
  Rule-Connect-SQL              SQL Database (io.camunda.connectors.Jdbc.v1)            partial     connector_map_sql.py
  Rule-Connect-GenerativeAI     AI Agent task (io.camunda.connectors.agenticai.aiagent.v1) one_to_one connector_map_genai.py
  Data-EmailAccount + send step Email, SMTP (io.camunda.connectors.email.v1)            one_to_one  connector_map_email.py
  Rule-Notification (e-mail)    Email, SMTP                                             partial     connector_map_email.py
  Data-Admin-Kafka              Kafka Producer (io.camunda.connectors.KAFKA.v1)         partial     connector_map_kafka.py
  Rule-Connect-MCP              MCP Remote Client                                       partial     connector_map_no_ootb.py
  Connect-JMS/MQ/File/Java/...  decided by evidence, see below                            any         connector_match.py

Which connector replaces a rule is decided by connector_match.py, not by this table: every outbound connector Camunda ships
(c8_9-connector-index.json) and the Marketplace listings (c8_9-marketplace-connectors.json) are scored on identity (every word
of the connector name evidenced by the rule) and field coverage. Connect-REST first looks for a dedicated connector whose
name the endpoint URL evidences (hooks.slack.com -> Slack) and falls back to REST. A rule with no match becomes a job-worker
task plus a custom-connector specification. --no-dynamic-match restores the fixed table.

Template ids, versions, job types and allowed input bindings come from c8_9-connector-catalog.json (built from
the camunda/connectors release tags by c8_9_connector_catalog.py; priority targets Camunda 8.9 and 8.10). An
input the chosen version's template does not define is never written; it is reported instead. A value the
archive does not contain is listed under "unresolved" and the item is marked complete=false. Same input ->
same output (items sorted by Pega key, no timestamps).

Usage:
  map_connectors.py EXTRACT.json --out-dir DIR [--camunda 8.10|8.9] [--catalog PATH] [--process-id ID] [--strict]
                    [--supplement FILE ...]

--supplement: rules the archive references but does not contain (an e-mail account, a Pega built-in correspondence
fragment, an authentication profile, ...): the parser output of another export, or a small JSON file (see
load_supplement). The archive always wins; every value taken from a supplement is labelled with its file.

Outputs in DIR:
  connector-mapping.json   one item per Pega integration: match, Camunda connector + template version,
                           field-by-field mapping, secrets to create, unresolved items, BPMN fragment; plus
                           missing_connector_rules: connectors that data pages / activities call but the archive lacks
  database/                with --schema and a Connect-SQL rule: schema-<dialect>.sql (+ pega-equivalent.sqlite with --sqlite),
                           the Pega tables the rules use, same names and columns (sql_schema_gen.py)
  connector-support.md     which Pega connector rules map directly, which with gaps, which need a custom connector
  connectors.bpmn          all tasks in one reviewable process with diagram layout (open in Camunda Modeler)

Exit codes: 0 ok | 2 bad input | 3 catalog lacks the requested Camunda version | 4 --strict and an item is incomplete
Standard library only. Python 3.9+. Secret values are never read or written: secrets are referenced by name.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I removes the script dir from sys.path

from connector_map_bpmn import build_bpmn  # noqa: E402
from connector_map_common import DEFAULT_CATALOG, DEFAULT_VERSION, MapContext  # noqa: E402
from connector_map_email import map_emails  # noqa: E402
from connector_map_genai import map_genai  # noqa: E402
from connector_map_generic import map_custom, map_generic  # noqa: E402
from connector_map_kafka import map_kafka  # noqa: E402
from connector_map_no_ootb import map_mcp, map_no_ootb  # noqa: E402
from connector_map_rest import map_rest  # noqa: E402
from connector_map_soap import map_soap  # noqa: E402
import connector_match  # noqa: E402
import sql_schema_gen  # noqa: E402
from connector_map_sql import map_sql  # noqa: E402

# Pega connector rule class -> (mapper, match quality). Anything else under RULE-CONNECT- is no_ootb.
CONNECTOR_RULES = {
    "RULE-CONNECT-REST": (map_rest, "one_to_one"),
    "RULE-CONNECT-HTTP": (map_rest, "partial"),
    "RULE-CONNECT-SOAP": (map_soap, "one_to_one"),
    "RULE-CONNECT-SQL": (map_sql, "partial"),
    "RULE-CONNECT-GENERATIVEAI": (map_genai, "one_to_one"),
    "RULE-CONNECT-MCP": (map_mcp, "partial"),
}


RANK = {"one_to_one": 0, "partial": 1, "no_ootb": 2}
HAND_MAPPERS = {"rest": map_rest, "soap": map_soap, "jdbc": map_sql}  # catalog key -> mapper that writes that connector
SPECIAL = ("RULE-CONNECT-GENERATIVEAI", "RULE-CONNECT-MCP")  # fixed mappings, not decided by connector_match


def worse(a, b):
    return a if RANK[a] >= RANK[b] else b


def _attach(ctx, n0, d, basis=None):
    """Record on every item mapped since n0 why connector_match chose its connector."""
    for it in ctx.items[n0:]:
        dec = it.setdefault("match_decision", {k: d[k] for k in ("verdict", "identity", "fields", "reasons", "pega_doc",
                                                                  "pega_note", "other_candidates") if k in d})
        if basis:
            it["match_basis"] = basis
        if "alternatives" in d and "alternatives" not in it:
            it["alternatives"] = d["alternatives"]
        dec["final_match"] = it["match"]


def route(ctx, c, cls, kind):
    """Decide the connector from evidence (connector_match), then map with the matching mapper."""
    m = ctx.matcher
    ev, supplied = m.instance_evidence(c, ctx.cats, kind)
    base = CONNECTOR_RULES.get(cls, (None, "one_to_one"))[1]
    n0 = len(ctx.items)
    if kind in ("REST", "HTTP"):
        rest_words = set()
        for t in m.kind_info("REST")["terms"] + m.kind_info("HTTP")["terms"]:
            rest_words |= connector_match.words(t)
        ded = m.find_dedicated(c["summary"].get("url"), lambda cand: any(st <= rest_words for st in cand["identity_sets"]))
        if ded:  # a dedicated connector covers this endpoint; keep the REST mapping as the fallback
            CONNECTOR_RULES[cls][0](ctx, c, base)
            fallback = [it["bpmn_fragment"] for it in ctx.items[n0:]]
            del ctx.items[n0:]
            ded["pega_note"] = None
            it = map_generic(ctx, c, ded, kind, worse(base, "partial"), supplied)  # never one_to_one: the operation is still to pick
            it["rest_fallback"] = fallback
            it["notes"].append("Chosen instead of the generic REST connector because the endpoint URL names this service. "
                               "Select the operation in the template. If it does not fit, rest_fallback holds the REST task.")
            _attach(ctx, n0, ded, "endpoint URL evidence: " + "; ".join(
                "%s <- %s" % kv for kv in sorted(ded["identity"]["evidence"].items())))
            return
        d = m.decide(kind, ev)
        CONNECTOR_RULES[cls][0](ctx, c, worse(base, d["verdict"] if d["verdict"] != "none" else "partial"))
        _attach(ctx, n0, d, "no dedicated connector names the endpoint: generic REST connector used")
        return
    d = m.decide(kind, ev)
    if d["verdict"] == "none":
        map_custom(ctx, c, d, kind)
    else:
        key = ctx.handwritten_key(d["_cand"])
        match = worse(base, d["verdict"])
        if key in HAND_MAPPERS:
            HAND_MAPPERS[key](ctx, c, match)
        else:
            map_generic(ctx, c, d, kind, match, supplied)
    _attach(ctx, n0, d)


def map_all(cats, catalog, version, matcher=None):
    ctx = MapContext(cats, catalog, version, matcher)
    for c in sorted(cats.get("connectors", []), key=lambda x: x["key"]):
        cls = c["class"].upper()
        if matcher is not None and cls not in SPECIAL:
            route(ctx, c, cls, cls.split("RULE-CONNECT-", 1)[-1])
        elif cls in CONNECTOR_RULES:
            fn, match = CONNECTOR_RULES[cls]
            fn(ctx, c, match)
        else:
            map_no_ootb(ctx, c, cls.split("RULE-CONNECT-", 1)[-1])
    map_emails(ctx)
    map_kafka(ctx)
    return ctx.items


def connector_support(items):
    """Which Pega connector rules map directly to a Camunda connector and which need a custom one (for the user)."""
    out = {"direct": [], "direct_with_gaps": [], "custom_connector_needed": []}
    for it in items:
        if not str(it["pega"]["class"]).upper().startswith("RULE-CONNECT-"):
            continue
        row = {"pega": it["pega"]["key"], "camunda_connector": (it["camunda"] or {}).get("name"),
               "why": ((it.get("match_decision") or {}).get("reasons") or it["notes"])[:3]}
        if it["match"] == "no_ootb":
            row["build"] = (it.get("custom_connector_recommended") or {}).get("build_with")
            row["related_connectors"] = [a["name"] for a in it.get("alternatives", [])]
            out["custom_connector_needed"].append(row)
        elif it["match"] == "one_to_one":
            out["direct"].append(row)
        else:
            d = it.get("match_decision") or {}
            row["gaps"] = ["required input '%s' has no Pega counterpart" % x["input"]
                           for x in (d.get("fields") or {}).get("missing", [])] +                 [r for r in d.get("reasons", []) if r.startswith(("difference", "the connector's inputs"))] +                 [u for u in it["unresolved"] if "required input" not in u][:5]
            row["your_choice"] = ["A. Use %s and close the gaps above by hand (fastest; the gaps stay your responsibility)."
                                  % (row["camunda_connector"] or "the connector"),
                                  "B. Build a custom connector or job worker that covers the gaps (%s)."
                                  % connector_match.SDK_DOCS]
            out["direct_with_gaps"].append(row)
    return out


def support_markdown(sup):
    lines = ["# Connector support for this archive", ""]
    for title, key in (("Maps directly to a Camunda connector", "direct"),
                       ("Maps to a Camunda connector, with gaps to close", "direct_with_gaps"),
                       ("No one-to-one connector: build a custom connector or job worker", "custom_connector_needed")):
        lines += ["## %s (%d)" % (title, len(sup[key])), ""]
        for r in sup[key]:
            lines.append("* **%s**%s" % (r["pega"], " -> " + r["camunda_connector"] if r["camunda_connector"] else ""))
            for w in r["why"]:
                lines.append("  * " + w)
            if r.get("gaps"):
                lines.append("  * gaps:")
                lines += ["    * " + g for g in r["gaps"]]
            if r.get("your_choice"):
                lines.append("  * **your choice:**")
                lines += ["    * " + g for g in r["your_choice"]]
            if r.get("related_connectors"):
                lines.append("  * related, not equivalent: " + ", ".join(r["related_connectors"]))
            if r.get("build"):
                lines.append("  * how to build one: " + r["build"])
        lines.append("")
    return "\n".join(lines)


SUPPLEMENT_KINDS = ("email_accounts", "correspondence", "correspondence_fragments", "auth_profiles", "connectors")


def load_supplement(path):
    """Rules the archive references but does not contain, supplied by the user. Either a parser output
    (integration-extract.json of another export) or a small JSON file:
      {"email_accounts": [{"name", "address", "host", "port", "protocol", "user"}],
       "correspondence_fragments": [{"name", "body"}], "correspondence": [{"name", "body", "class"?}],
       "auth_profiles": [{"name", "type"}]}
    Every item is marked with its source so the mapping can say where a value came from."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    src = os.path.basename(path)
    if "categories" in data:
        cats = {k: v for k, v in data["categories"].items() if k in SUPPLEMENT_KINDS}
    else:
        cats = {}
        for a in data.get("email_accounts", []):
            cats.setdefault("email_accounts", []).append({
                "key": "DATA-EMAILACCOUNT " + a["name"], "class": "DATA-EMAILACCOUNT", "name": a["name"], "ruleset": None,
                "properties": {}, "summary": {"account_name": a["name"], "address": a.get("address"),
                                              "send": {"protocol": a.get("protocol", "smtp"), "host": a.get("host"),
                                                       "port": str(a["port"]) if a.get("port") else None,
                                                       "user": a.get("user")}}})
        for kind, cls in (("correspondence_fragments", "RULE-CORR-FRAGMENT"), ("correspondence", "RULE-OBJ-CORR")):
            for c in data.get(kind, []):
                name = c["name"] if kind == "correspondence_fragments" else "%s %s!EMAIL" % (c.get("class", ""), c["name"])
                cats.setdefault(kind, []).append({
                    "key": "%s %s" % (cls, name), "class": cls, "name": name.strip(), "ruleset": None,
                    "summary": {"stream_name": c["name"], "type": "Email"}, "properties": {"pySourceStream": c["body"]}})
        for p in data.get("auth_profiles", []):
            cats.setdefault("auth_profiles", []).append({
                "key": "DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE " + p["name"], "name": p["name"], "ruleset": None,
                "class": "DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "summary": {},
                "properties": {"pyAuthenticationType": p["type"]}})
    for items in cats.values():
        for it in items:
            it["supplement"] = src
    return cats


def identity(kind, it):
    """The name a mapper looks a rule up by (so a supplement can never shadow an archive rule)."""
    s = it.get("summary") or {}
    if kind == "email_accounts":
        return str(s.get("account_name") or it["name"].split("!")[0]).upper()
    if kind in ("correspondence", "correspondence_fragments"):
        return str(s.get("stream_name") or it["name"].split(" ")[-1].split("!")[0]).upper()
    return it["name"].split(" ")[-1].upper()


def merge_supplements(cats, supplements):
    """Add supplement items the archive does not already have (the archive always wins)."""
    out = {k: list(v) for k, v in cats.items()}
    ignored = []
    for sup in supplements:
        for kind, items in sup.items():
            have = {identity(kind, i) for i in out.get(kind, [])}
            for it in items:
                if identity(kind, it) in have and kind in ("correspondence", "correspondence_fragments"):
                    # an archive rule whose body is empty does not win over a supplied body
                    arch = [i for i in out[kind] if identity(kind, i) == identity(kind, it)]
                    if all(not str((i.get("properties") or {}).get("pySourceStream") or "").strip() for i in arch):
                        rest = [i for i in out[kind] if identity(kind, i) != identity(kind, it)]
                        out[kind] = rest + [dict(it, replaces_empty=arch[0]["key"],
                                                 name=arch[0]["name"], summary=dict(arch[0].get("summary") or {}))]
                        ignored.append("%s %s: the archive rule has an empty body; supplement used"
                                       % (kind, it["name"]))
                        continue
                if identity(kind, it) in have:
                    ignored.append("%s %s (already in the archive)" % (kind, it["name"]))
                    continue
                out.setdefault(kind, []).append(it)
    return out, ignored


def missing_connector_rules(cats):
    """Connector rules that data pages / activities call but that are not in the archive (e.g. in a component or
    framework ruleset that was not exported). They cannot be mapped; they are reported."""
    have = {((c["summary"].get("class") or "").upper(), c["name"].split(" ")[-1].upper()) for c in cats.get("connectors", [])}
    have_names = {n for _, n in have}
    out = []
    for dp in cats.get("data_pages", []):
        for src in dp["summary"].get("sources", []):
            key = ((src.get("connector_class") or "").upper(), (src.get("connector_name") or "").upper())
            if src.get("connector_name") and key not in have:
                out.append({"connector_type": src.get("connector_type"), "connector_class": src.get("connector_class"),
                            "connector_name": src.get("connector_name"), "method": src.get("method"),
                            "called_by": "data page " + dp["name"]})
    for a in cats.get("integration_activities", []):
        for call in a["summary"].get("calls", []):
            if call.get("kind") == "connector" and str(call.get("connector_name") or "").upper() not in have_names:
                rdb = call.get("connector_class") == "RULE-CONNECT-SQL"
                out.append({"connector_type": "Rule-Connect-SQL" if rdb else call.get("method"),
                            "connector_name": call.get("connector_name"),
                            "called_by": "activity %s step %s (%s)" % (a["name"], call["step"], call.get("method"))})
    return sorted(out, key=lambda x: (str(x.get("connector_name")), x["called_by"]))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract", help="integration-extract.json written by parser_integration.py")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--camunda", default=DEFAULT_VERSION, help="target Camunda minor version (default %s)" % DEFAULT_VERSION)
    ap.add_argument("--catalog", default=DEFAULT_CATALOG)
    ap.add_argument("--process-id", default="Pega_Connectors_Migrated")
    ap.add_argument("--schema", help="the RAP .zip, *_schema.jar or schema folder: creates the database the Connect-SQL "
                                     "rules need (sql_schema_gen.py) in DIR/database")
    ap.add_argument("--db-dialect", default="postgresql", choices=sql_schema_gen.DIALECTS, help="dialect of the generated DDL")
    ap.add_argument("--sqlite", action="store_true", help="with --schema: also create DIR/database/pega-equivalent.sqlite")
    ap.add_argument("--no-dynamic-match", action="store_true",
                    help="skip connector_match: use the fixed Pega-kind -> connector table (legacy behaviour)")
    ap.add_argument("--strict", action="store_true", help="exit 4 if any item has unresolved fields")
    ap.add_argument("--supplement", action="append", default=[],
                    help="rules the archive references but lacks (parser output of another export, or JSON; repeatable)")
    a = ap.parse_args(argv)
    try:
        with open(a.extract, encoding="utf-8") as f:
            cats = json.load(f)["categories"]
        sups = [load_supplement(s) for s in a.supplement]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    try:
        with open(a.catalog, encoding="utf-8") as f:
            catalog = json.load(f)
    except (OSError, ValueError) as e:
        print("error: cannot read catalog %s: %s" % (a.catalog, e), file=sys.stderr)
        return 2
    if a.camunda not in catalog.get("tags", {}):
        print("error: Camunda %s is not in the catalog (has %s). Rebuild it: c8_9_connector_catalog.py --tags <release tags>"
              % (a.camunda, ", ".join(catalog.get("tags", {}))), file=sys.stderr)
        return 3
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]*", a.process_id):
        print("error: --process-id must be a valid BPMN id", file=sys.stderr)
        return 2

    cats, ignored = merge_supplements(cats, sups)
    for x in ignored:
        print("supplement ignored: %s" % x, file=sys.stderr)
    matcher = None if a.no_dynamic_match else connector_match.load(a.camunda)
    if matcher is None and not a.no_dynamic_match:
        print("warning: connector index not found for Camunda %s (run c8_9_connector_index.py): using the fixed mapping table"
              % a.camunda, file=sys.stderr)
    items = map_all(cats, catalog, a.camunda, matcher)
    os.makedirs(a.out_dir, exist_ok=True)
    with open(os.path.join(a.out_dir, "connectors.bpmn"), "w", encoding="utf-8") as f:
        f.write(build_bpmn(items, a.process_id, a.camunda))
    counts = {}
    for it in items:
        counts[it["match"]] = counts.get(it["match"], 0) + 1
    out = {"schema": "pega-c8-connector-mapping/1", "camunda_version": a.camunda,
           "connectors_release": catalog["tags"][a.camunda], "catalog_generated": catalog.get("generated"),
           "summary": {"items": len(items), **dict(sorted(counts.items())),
                       "complete": sum(1 for i in items if i["complete"]),
                       "secrets": sorted({s for i in items for s in i["secrets"]})},
           "connector_support": connector_support(items),
           "missing_connector_rules": missing_connector_rules(cats),
           "items": [{k: v for k, v in it.items() if k != "_task"} for it in items]}
    sql_items = [i for i in items if str(i["pega"]["class"]).upper() == "RULE-CONNECT-SQL"]
    if sql_items and a.schema:
        db_dir = os.path.join(a.out_dir, "database")
        cli = [a.schema, "--extract", a.extract, "--out-dir", db_dir, "--dialect", a.db_dialect]
        if a.sqlite:
            cli += ["--sqlite", os.path.join(db_dir, "pega-equivalent.sqlite")]
        rc = sql_schema_gen.main(cli)
        out["database"] = {"status": "created" if rc == 0 else "no table found" if rc == 3 else "failed", "dir": db_dir}
    elif sql_items:
        out["database"] = {"status": "not created: pass --schema <RAP zip or *_schema.jar> to create the database the SQL "
                                     "connector runs against, same tables and columns as Pega"}
        print("note: %d Connect-SQL task(s) mapped; pass --schema to create the equivalent database" % len(sql_items), file=sys.stderr)
    with open(os.path.join(a.out_dir, "connector-mapping.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    with open(os.path.join(a.out_dir, "connector-support.md"), "w", encoding="utf-8") as f:
        f.write(support_markdown(out["connector_support"]))
    print("mapped %d item(s) for Camunda %s (connectors %s): %s; complete %d/%d" % (
        len(items), a.camunda, catalog["tags"][a.camunda], ", ".join("%s=%d" % kv for kv in sorted(counts.items())),
        out["summary"]["complete"], len(items)), file=sys.stderr)
    for it in items:
        for u in it["unresolved"]:
            print("unresolved: %s: %s" % (it["pega"]["name"], u), file=sys.stderr)
    for r in out["connector_support"]["direct_with_gaps"]:
        print("your choice: %s maps to %s with gaps (%d): use it and close the gaps, or build a custom connector" % (
            r["pega"], r["camunda_connector"], len(r["gaps"])), file=sys.stderr)
    for r in out["connector_support"]["custom_connector_needed"]:
        print("custom connector needed: %s has no one-to-one Camunda connector (related: %s)" % (
            r["pega"], ", ".join(r["related_connectors"]) or "none"), file=sys.stderr)
    for m in out["missing_connector_rules"]:
        print("missing: connector rule %s (%s) is called by %s but is not in the archive" % (
            m["connector_name"], m.get("connector_class") or m.get("connector_type"), m["called_by"]), file=sys.stderr)
    incomplete = out["summary"]["complete"] < len(items) or out["missing_connector_rules"]
    return 4 if a.strict and incomplete else 0


if __name__ == "__main__":
    sys.exit(main())
