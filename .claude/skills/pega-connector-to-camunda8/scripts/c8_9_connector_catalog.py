#!/usr/bin/env python3
"""c8_9_connector_catalog.py - rebuild c8_9-connector-catalog.json from the official Camunda connector templates.

Downloads each connector's element template from github.com/camunda/connectors at the given release tags
and records, per Camunda minor version: template id, template version, job type, engine range and the full
set of zeebe:input binding names. For the connectors map_connectors.py writes tasks for (WRITTEN) it also
keeps every property's type, FEEL mode, choices, required flag, condition and default/hidden value, so the
mapper can cast, complete and lint inputs exactly like Camunda Modeler (connector_map_template.py).
map_connectors.py never emits an input binding that is not in the catalog for the chosen version.

Usage:
  c8_9_connector_catalog.py [--tags 8.9.23,8.10.9] [--out c8_9-connector-catalog.json]

Needs network access to raw.githubusercontent.com and api.github.com. Standard library only.
Exit codes: 0 ok | 2 bad arguments | 3 a template could not be downloaded or parsed
"""
import argparse
import datetime
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = "camunda/connectors"
WRITTEN = {"rest", "soap", "jdbc", "email", "kafka", "ai_agent", "mcp_remote"}  # keep full property metadata
DEFAULT_TAGS = "8.9.23,8.10.9"  # priority targets: Camunda 8.9 and 8.10 (add 8.8.x or 8.11.x with --tags)
# key -> (display name, template file name, kind). The path inside the repo moves between releases,
# so it is resolved per tag from the git tree.
CONNECTORS = {
    "rest": ("REST", "http-json-connector.json", "outbound"),
    "soap": ("SOAP", "soap-outbound-connector.json", "outbound"),
    "graphql": ("GraphQL", "graphql-outbound-connector.json", "outbound"),
    "jdbc": ("SQL Database (JDBC)", "jdbc-outbound-connector.json", "outbound"),
    "email": ("Email (SMTP/IMAP/POP3)", "email-outbound-connector.json", "outbound"),
    "sendgrid": ("SendGrid", "sendgrid-outbound-connector.json", "outbound"),
    "o365mail": ("Microsoft 365 Mail", "microsoft-office365-mail-connector.json", "outbound"),
    "kafka": ("Kafka Producer", "kafka-outbound-connector.json", "outbound"),
    "rabbitmq": ("RabbitMQ Producer", "rabbitmq-outbound-connector.json", "outbound"),
    "aws_sqs": ("Amazon SQS", "aws-sqs-outbound-connector.json", "outbound"),
    "aws_sns": ("Amazon SNS", "aws-sns-outbound-connector.json", "outbound"),
    "aws_s3": ("Amazon S3", "aws-s3-outbound-connector.json", "outbound"),
    "aws_lambda": ("AWS Lambda", "aws-lambda-outbound-connector.json", "outbound"),
    "azure_blob": ("Azure Blob Storage", "azure-blobstorage-outbound-connector.json", "outbound"),
    "gcs": ("Google Cloud Storage", "google-cloud-storage-outbound-connector.json", "outbound"),
    "ai_agent": ("AI Agent (task)", "agenticai-aiagent-outbound-connector.json", "outbound"),
    "openai": ("OpenAI", "openai-connector.json", "outbound"),
    "azure_openai": ("Azure OpenAI", "azure-open-ai-connector.json", "outbound"),
    "aws_bedrock": ("Amazon Bedrock", "aws-bedrock-outbound-connector.json", "outbound"),
    "mcp_remote": ("MCP Remote Client", "agenticai-mcp-remote-client-outbound-connector.json", "outbound"),
    "webhook": ("HTTP Webhook (inbound)", "webhook-connector-start-event.json", "inbound"),
    "email_inbound": ("Email (inbound)", "email-message-start-event-connector.json", "inbound"),
    "kafka_inbound": ("Kafka Consumer (inbound)", "kafka-inbound-connector-start-message.json", "inbound"),
}


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "pega-to-camunda-catalog"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def template_paths(tag):
    tree = json.loads(get("https://api.github.com/repos/%s/git/trees/%s?recursive=1" % (REPO, tag)))["tree"]
    out = {}
    for t in tree:
        p = t["path"]
        if "/element-templates/" in p and "/versioned/" not in p and "hybrid" not in p and p.startswith("connectors/"):
            out.setdefault(os.path.basename(p), p)
    return out


def prop_meta(p):
    """What the mapper needs to write and lint one template property like Camunda Modeler does."""
    b = p.get("binding", {})
    m = {"id": p.get("id"), "binding": b.get("name") or b.get("key") or b.get("property"), "binding_type": b.get("type"),
         "type": p.get("type"), "feel": p.get("feel"), "value": p.get("value"), "optional": p.get("optional"),
         "required": bool((p.get("constraints") or {}).get("notEmpty")),
         "choices": [c.get("value") for c in p.get("choices", [])] or None, "condition": p.get("condition")}
    return {k: v for k, v in m.items() if v not in (None, False)}


def summarize(tpl):
    job_type, inputs, props = None, set(), []
    for p in tpl.get("properties", []):
        b = p.get("binding", {})
        if (b.get("type") == "zeebe:taskDefinition" and b.get("property") == "type") or b.get("type") == "zeebe:taskDefinition:type":
            job_type = p.get("value")
        if b.get("type") == "zeebe:property" and b.get("name") == "inbound.type":
            job_type = p.get("value")
        if b.get("type") == "zeebe:input":
            inputs.add(b["name"])
        if b.get("type") == "zeebe:input" or p.get("id"):  # inputs, plus properties that conditions refer to by id
            props.append(prop_meta(p))
    return {"template_id": tpl.get("id"), "template_version": tpl.get("version"), "job_type": job_type,
            "engines": (tpl.get("engines") or {}).get("camunda"), "inputs": sorted(inputs), "properties": props}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tags", default=DEFAULT_TAGS, help="comma list of camunda/connectors release tags")
    ap.add_argument("--out", default=os.path.join(HERE, "c8_9-connector-catalog.json"))
    a = ap.parse_args(argv)
    tags = [t.strip() for t in a.tags.split(",") if t.strip()]
    if not tags or not all(re.fullmatch(r"8\.\d+\.\d+", t) for t in tags):
        print("error: --tags must look like 8.8.30,8.10.9", file=sys.stderr)
        return 2
    cat = {"source": "https://github.com/%s (element-templates at release tags)" % REPO,
           "generated": datetime.date.today().isoformat(), "tags": {}, "connectors": {}}
    for tag in tags:
        minor = ".".join(tag.split(".")[:2])
        cat["tags"][minor] = tag
        try:
            paths = template_paths(tag)
        except Exception as e:  # network or API error
            print("error: cannot list templates at %s: %s" % (tag, e), file=sys.stderr)
            return 3
        for key, (name, fname, kind) in CONNECTORS.items():
            c = cat["connectors"].setdefault(key, {"name": name, "kind": kind, "versions": {}})
            if fname not in paths:
                c["versions"][minor] = None  # not shipped in this release
                continue
            url = "https://raw.githubusercontent.com/%s/%s/%s" % (REPO, tag, paths[fname])
            try:
                info = summarize(json.loads(get(url)))
                if key not in WRITTEN:
                    info.pop("properties")
            except Exception as e:
                print("error: %s: %s" % (url, e), file=sys.stderr)
                return 3
            info["source"] = url
            c["versions"][minor] = info
        print("ok %s (%d templates)" % (tag, len(CONNECTORS)), file=sys.stderr)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(cat, f, indent=1, sort_keys=False)
        f.write("\n")
    print("wrote %s" % os.path.normpath(a.out), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
