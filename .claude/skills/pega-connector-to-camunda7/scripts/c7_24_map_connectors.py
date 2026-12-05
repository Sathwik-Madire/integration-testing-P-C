#!/usr/bin/env python3
"""c7_24_map_connectors.py - deterministic one-to-one mapping of Pega connectors to Camunda 7.24.

Camunda 7 only; separate from the Camunda 8 mapper (map_connectors.py) and sharing no code with it. Reads the
parser output (parser_integration.py -> integration-extract.json) and maps every Pega outbound integration to
what a Camunda 7.24 engine can run, field by field:

  Pega                          Camunda 7.24                                              match       module
  Rule-Connect-REST             Connect http-connector                                    one_to_one  c7_24_map_rest.py
  Rule-Connect-HTTP             Connect http-connector                                    partial     c7_24_map_rest.py
  Rule-Connect-SOAP             Connect soap-http-connector                               one_to_one  c7_24_map_soap.py
  Data-EmailAccount + send step mail-send (camunda-platform-7-mail) + mail-config.properties one_to_one c7_24_map_email.py
  Rule-Notification (e-mail)    mail-send                                                 partial     c7_24_map_email.py
  Rule-Connect-GenerativeAI     http-connector -> Azure OpenAI / OpenAI chat completions  partial     c7_24_map_genai.py
                                (other providers: external task)                          no_ootb     c7_24_map_worker.py
  Rule-Connect-SQL, Data-Admin-Kafka, Connect-MCP, Connect-JMS/MQ/File/Java/...  external task  no_ootb  c7_24_map_worker.py

Connector ids and input names come from c7_24-connector-catalog.json (built from the 7.24.0 source by
c7_24_connector_catalog.py); an input not in the catalog is never written. Credentials are read from environment
variables in Groovy (Camunda 7 has no secrets store); values the archive does not hold go to "unresolved"
(item complete=false, TODO comment in the BPMN). Same input -> same output.

Usage:
  c7_24_map_connectors.py EXTRACT.json --out-dir DIR [--catalog PATH] [--process-id ID] [--strict]

Outputs in DIR:
  c7-connector-mapping.json   one item per Pega integration: match, Camunda 7 target, field-by-field mapping,
                              environment variables to set, unresolved items, BPMN fragment
  connectors-c7.bpmn          all tasks in one deployable, reviewable process (Camunda Modeler, Camunda 7 platform)
  mail-config/<account>.properties   SMTP settings per Pega e-mail account for camunda-platform-7-mail

Exit codes: 0 ok | 2 bad input | 4 --strict and an item is incomplete
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I removes the script dir from sys.path

from c7_24_map_bpmn import build_bpmn  # noqa: E402
from c7_24_map_common import DEFAULT_CATALOG, C7Context  # noqa: E402
from c7_24_map_email import map_emails  # noqa: E402
from c7_24_map_genai import map_genai, provider_of  # noqa: E402
from c7_24_map_rest import map_rest  # noqa: E402
from c7_24_map_soap import map_soap  # noqa: E402
from c7_24_map_worker import map_genai_worker, map_kafka, map_mcp, map_no_ootb, map_sql  # noqa: E402

HTTP_GENAI_PROVIDERS = ("azure", "openai")


def map_all(cats, catalog):
    ctx = C7Context(cats, catalog)
    for c in sorted(cats.get("connectors", []), key=lambda x: x["key"]):
        cls = c["class"].upper()
        if cls == "RULE-CONNECT-REST":
            map_rest(ctx, c, "one_to_one")
        elif cls == "RULE-CONNECT-HTTP":
            map_rest(ctx, c, "partial")
        elif cls == "RULE-CONNECT-SOAP":
            map_soap(ctx, c, "one_to_one")
        elif cls == "RULE-CONNECT-SQL":
            map_sql(ctx, c)
        elif cls == "RULE-CONNECT-MCP":
            map_mcp(ctx, c)
        elif cls == "RULE-CONNECT-GENERATIVEAI":
            prov, model_id = provider_of(c["summary"].get("genai") or {}, c["summary"])
            if prov in HTTP_GENAI_PROVIDERS:
                map_genai(ctx, c, "partial")
            else:
                map_genai_worker(ctx, c, prov, model_id)
        else:
            map_no_ootb(ctx, c, cls.split("RULE-CONNECT-", 1)[-1])
    map_emails(ctx)
    map_kafka(ctx)
    return ctx.items, ctx


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract", help="integration-extract.json written by parser_integration.py")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--catalog", default=DEFAULT_CATALOG)
    ap.add_argument("--process-id", default="Pega_Connectors_Migrated_C7")
    ap.add_argument("--strict", action="store_true", help="exit 4 if any item has unresolved fields")
    ap.add_argument("--include-placeholders", action="store_true",
                    help="also put an empty external task (no worker code) into the BPMN for Pega types that have no Camunda 7.24 connector; "
                         "default: they are only listed under not_mapped")
    a = ap.parse_args(argv)
    try:
        with open(a.extract, encoding="utf-8") as f:
            cats = json.load(f)["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    try:
        with open(a.catalog, encoding="utf-8") as f:
            catalog = json.load(f)
        catalog["connectors"]["http"]["inputs"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read Camunda 7 catalog %s: %s" % (a.catalog, e), file=sys.stderr)
        return 2
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]*", a.process_id):
        print("error: --process-id must be a valid BPMN id", file=sys.stderr)
        return 2

    items, ctx = map_all(cats, catalog)
    not_mapped = [] if a.include_placeholders else [it for it in items if it["match"] == "no_ootb"]
    if not_mapped:  # one-to-one only: no Camunda 7.24 connector exists for these, so no BPMN task is made up
        gone = {id(it) for it in not_mapped}
        items = [it for it in items if id(it) not in gone]
    os.makedirs(os.path.join(a.out_dir, "mail-config"), exist_ok=True)
    with open(os.path.join(a.out_dir, "connectors-c7.bpmn"), "w", encoding="utf-8") as f:
        f.write(build_bpmn(items, a.process_id, catalog["release"]))
    for cfg in getattr(ctx, "mail_configs", {}).values():
        with open(os.path.join(a.out_dir, cfg["file"]), "w", encoding="utf-8", newline="\n") as f:
            f.write(cfg["text"])
    counts = {}
    for it in items:
        counts[it["match"]] = counts.get(it["match"], 0) + 1
    out = {"schema": "pega-c7-connector-mapping/1", "camunda_version": catalog["camunda"], "release": catalog["release"],
           "catalog_generated": catalog.get("generated"),
           "summary": {"items": len(items), **dict(sorted(counts.items())),
                       "complete": sum(1 for i in items if i["complete"]),
                       "environment_variables": sorted({e for i in items for e in i["env"]}),
                       "external_task_topics": sorted({i["external_task_topic"] for i in items if i.get("external_task_topic")}),
                       "mail_configs": {k: {"file": v["file"], "primary": v["primary"]}
                                        for k, v in sorted(getattr(ctx, "mail_configs", {}).items())},
                       "engine_requirements": ["camunda-engine-plugin-connect (pre-configured in the distributions)",
                                               "Groovy script engine (bundled in the distributions)"] +
                                              (["camunda-bpm-mail-core (camunda-platform-7-mail) + mail-config.properties"]
                                               if any((i.get("camunda7") or {}).get("connector") == "mail_send" for i in items) else [])},
           "not_mapped": [{"pega": it["pega"], "reason": "no Camunda 7.24 connector (Camunda Connect has only http-connector and "
                           "soap-http-connector; the community adds mail-send)", "advice": it["notes"]} for it in not_mapped],
           "items": [{k: v for k, v in it.items() if k != "_task"} for it in items]}
    with open(os.path.join(a.out_dir, "c7-connector-mapping.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    print("mapped %d item(s) for Camunda %s: %s; complete %d/%d" % (
        len(items), catalog["release"], ", ".join("%s=%d" % kv for kv in sorted(counts.items())),
        out["summary"]["complete"], len(items)), file=sys.stderr)
    for it in not_mapped:
        print("not mapped (no Camunda 7.24 connector): %s" % it["pega"]["name"], file=sys.stderr)
    for it in items:
        for u in it["unresolved"]:
            print("unresolved: %s: %s" % (it["pega"]["name"], u), file=sys.stderr)
    return 4 if a.strict and out["summary"]["complete"] < len(items) else 0


if __name__ == "__main__":
    sys.exit(main())
