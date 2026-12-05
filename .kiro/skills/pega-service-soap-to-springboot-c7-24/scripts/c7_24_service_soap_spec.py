#!/usr/bin/env python3
"""c7_24_service_soap_spec.py - normalise every Pega Service-SOAP rule of a parsed archive into one spec (deterministic; used by the Camunda 7.24 SOAP facade).

Reads integration-extract.json (parser_integration.py: categories services, service_packages) and writes service-soap-spec.json: one entry
per Rule-Service-SOAP with
  endpoint_path    /prweb/PRSOAPServlet/SOAP/<package>/<class>/<method>   (Pega help: the form of the PRSOAPServlet endpoint)
  operation        the SOAP operation = the method (Pega derives the method from the first child element of the SOAP Body)
  style_use        Document/literal (default, the one Pega prefers for XML data) or RPC/literal; RPC/encoded is deprecated and reported
  request/response parameters (external name, XML Schema type, the clipboard key they map to, the Camunda variable they become)
  request/response SOAP headers, fault conditions (When, Queue When, Mapping / Security / Service error), one-way, WS-Security, MTOM
  auth             from the service package, as for Service-REST
  unresolved/notes what the archive does not contain or does not say - never guessed

HONEST LIMIT: no archive available for this tool contained a Service-SOAP rule. The rule's stored property names are therefore read by
structure and by value, not by name: the same Embed-InterfaceParameter rows that Service-REST and Service-Email rules store
(pyRequestParameters, pyRequestHeaders, pyResponseParameters, pyResponseHeaders, pyResponseConditions, pyServiceActivity,
pyCusPackage / pyCusClass / pyCusMethod), a style/use or execution-mode value found anywhere in the rule by its text. Whatever cannot be
found is reported, and the generated project says so. Check the spec against the rule form before relying on it.

Usage: c7_24_service_soap_spec.py EXTRACT.json --out service-soap-spec.json [--service NAME] [--target-namespace URI]
Exit codes: 0 ok | 2 bad input | 3 no Service-SOAP rule in the extract
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

PLACEHOLDER = {"pyTempPlaceHolder"}
TABLES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "c7_24_soap_tables.json"), encoding="utf-8"))
XSD = {k: tuple(v) for k, v in TABLES["xsd_types"].items()}


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def xml_name(s):
    """An NCName for an XML element: spaces and punctuation become underscores, a leading digit gets an underscore."""
    s = re.sub(r"[^A-Za-z0-9_.-]", "_", str(s)).strip("_") or "value"
    return s if re.match(r"[A-Za-z_]", s) else "_" + s


def variable_of(ref):
    r = re.sub(r"\(\d+\)", "", str(ref or "").strip())
    for pre in ("Param.", "param.", "Primary.", "pyWorkPage."):
        if r.startswith(pre):
            r = r[len(pre):]
            break
    r = r.lstrip(".")
    return re.sub(r"[^A-Za-z0-9_]", "_", r) if r else None


def real(p):
    return isinstance(p, dict) and (p.get("pyParameterName") or p.get("pyMapToKey") or p.get("pyMapFromKey"))


def rows(P, *names):
    for n in names:
        if isinstance(P.get(n), list):
            return P[n]
    return []


def typed(row, notes, where):
    t = str(row.get("pyDataType") or "string").replace(" ", "").lower()
    if t not in XSD:
        notes.append("%s: data type %r is not a type this generator knows: xsd:string used" % (where, row.get("pyDataType")))
    elif t in TABLES["reported_types"]:
        notes.append("%s: %s" % (where, TABLES["reported_types"][t]))
    return XSD.get(t, XSD["string"])


def table_row(table, value):
    """The row of a data table for a stored Map To / Map From value (case and spacing insensitive), or None."""
    norm = lambda x: re.sub(r"[^a-z]", "", str(x or "").lower())
    return next((v for k, v in TABLES[table].items() if norm(k) == norm(value)), None)


def params(rs, where, notes, response=False):
    out = []
    for r in rs:
        if not real(r):
            continue
        name = r.get("pyParameterName")
        ref = r.get("pyMapFromKey") if response else r.get("pyMapToKey")
        if not name:
            name = variable_of(ref) or "value"
            notes.append("%s: parameter has no external name; %r taken from its clipboard key" % (where, name))
        xsd, java = typed(r, notes, where + " " + name)
        mapping = r.get("pyMapFrom") if response else r.get("pyMapTo")
        row = table_row("response_map_from" if response else "request_map_to", mapping or "Clipboard")
        if row is None:
            row = {"handling": "variable", "note": "[unverified] %s %r is not a mapping this generator knows: treated as Clipboard" % ("Map From" if response else "Map To", mapping)}
        if row.get("note"):
            notes.append("%s %s: %s" % (where, name, row["note"]))
        handling = row["handling"] if row["handling"] != "unsupported" else "variable"
        out.append({"name": xml_name(name), "pega_name": name, "xsd_type": xsd, "type": java, "map_key": ref, "map": mapping, "handling": handling,
                    "variable": variable_of(ref) or ident(name) if handling == "variable" else ident(name)})
    return out


def find_value(P, patterns):
    """The first string value anywhere in the rule that matches a pattern: the rule's own wording found by value, not by property name."""
    def walk(o):
        if isinstance(o, dict):
            for v in o.values():
                yield from walk(v)
        elif isinstance(o, list):
            for v in o:
                yield from walk(v)
        elif isinstance(o, str):
            yield o
    for v in walk(P):
        for key, pat in patterns:
            if re.fullmatch(pat, v.strip(), re.I):
                return key, v
    return None, None


def fault_kind(t):
    s = re.sub(r"[^a-z]", "", str(t or "").lower())
    for rule in TABLES["fault_kinds"]:
        if ("normalised" in rule and s == rule["normalised"]) or ("contains" in rule and rule["contains"] in s):
            return rule["kind"]
    return "other"


def package_auth(cats, package, unresolved):
    for p in cats.get("service_packages", []):
        pr = p.get("properties") or {}
        if (pr.get("pyServicePackage") or p["name"].split(" ")[-1]).upper() == str(package).upper():
            s = p.get("summary") or {}
            return {"package": package, "type": s.get("authentication") or pr.get("pyAuthenticationType"),
                    "requires_authentication": str(s.get("requires_authentication")).lower() == "true",
                    "access_group": s.get("access_group"), "processing_mode": s.get("processing_mode")}
    unresolved.append("service package %r is not in the archive: authentication unknown" % package)
    return {"package": package, "type": None, "requires_authentication": None, "access_group": None, "processing_mode": None}


def map_service(item, cats, target_ns=None):
    P, notes, unresolved = item.get("properties") or {}, [], []
    package, klass, method = P.get("pyCusPackage"), P.get("pyCusClass"), P.get("pyCusMethod")
    name = re.sub(r"[0-9a-f]{32}$", "", P.get("pyRuleName") or item["name"].split(" ")[-1])
    where = name
    # style and use (table style_use: found by value anywhere in the rule)
    key, val = find_value(P, [(i, r["pattern"]) for i, r in enumerate(TABLES["style_use"])])
    row = TABLES["style_use"][key] if key is not None else None
    style = row["style"] if row and row["supported"] else None
    if row and not row["supported"]:
        unresolved.append("%s: %s (deprecated, not WS-I compliant) is not generated: %s/literal used" % (where, re.sub(r"\s", "", val), TABLES["default_style"]))
    if style is None:
        style = TABLES["default_style"]
        notes.append("%s: style and use are not found in the rule: Document/literal (the one Pega prefers for XML data) is generated" % where)
    # execution mode (table execution_mode: the four modes of the Pega help, first match wins)
    mode = str(P.get("pyExecutionMode") or "")
    em = next((m for m in TABLES["execution_mode"] if re.search(m["pattern"], mode, re.I)), None)
    if em is None:
        em = TABLES["execution_mode_default"]
        notes.append("%s: %s" % (where, em["note"]))
    one_way = em["one_way"]
    if em["queued"]:
        unresolved.append("%s: execution mode %r queues the request (Pega returns the queue item id or only the HTTP code, and needs a Request Processor): not generated, the endpoint is synchronous" % (where, P.get("pyExecutionMode")))
    request = params(rows(P, "pyRequestParameters", "pyRequestParams"), where + " request", notes)
    req_headers = params(rows(P, "pyRequestHeaders"), where + " request header", notes)
    conds = rows(P, "pyResponseConditions")
    resp_rows = rows(P, "pyResponseParameters", "pyResponseParams")
    resp_hdr_rows = rows(P, "pyResponseHeaders")
    if not resp_rows and conds:  # an Email-style rule keeps the response inside its conditions
        first = next((c for c in conds if isinstance(c, dict) and str(c.get("pyConditionType") or "default").lower() in ("default", "")), {})
        resp_rows = first.get("pyResponseParameters") or []
        resp_hdr_rows = resp_hdr_rows or first.get("pyResponseHeaders") or []
    response = params(resp_rows, where + " response", notes, True)
    resp_headers = params(resp_hdr_rows, where + " response header", notes, True)
    faults = []
    fault_rows = rows(P, "pyFaultConditions", "pyFaults") + [c for c in conds if isinstance(c, dict) and fault_kind(c.get("pyConditionType")) != "other"]
    for c in fault_rows:
        if not isinstance(c, dict):
            continue
        k = fault_kind(c.get("pyConditionType"))
        faults.append({"kind": k, "type_stored": c.get("pyConditionType"), "condition_key": c.get("pyConditionKey") or c.get("pyWhenKey"),
                       "variable": ident(c.get("pyConditionKey") or c.get("pyWhenKey")) if (c.get("pyConditionKey") or c.get("pyWhenKey")) else None,
                       "map_from": c.get("pyMapFrom"), "map_from_key": c.get("pyMapFromKey")})
        mf = table_row("fault_map_from", c.get("pyMapFrom")) if c.get("pyMapFrom") else None
        if mf and mf.get("note"):
            notes.append("%s fault %s: %s" % (where, c.get("pyConditionType"), mf["note"]))
        faults[-1]["map_handling"] = mf["handling"] if mf else None
        if k in TABLES["fault_kind_notes"]:
            unresolved.append("%s: %s" % (where, TABLES["fault_kind_notes"][k]))
        if k == "when":
            unresolved.append("%s: the logic of when rule %r is application logic: the activity (worker) must return a boolean variable %r" % (
                where, c.get("pyConditionKey"), ident(c.get("pyConditionKey"))))
        if k == "other":
            unresolved.append("%s: fault condition type %r is not understood: not generated" % (where, c.get("pyConditionType")))
    if any(re.search(r"ws.?sec", k, re.I) and str(v).lower() not in ("", "none", "false") for k, v in P.items()):
        unresolved.append("%s: WS-Security (Advanced tab) is enabled: the security profile is not generated; secure the endpoint with HTTP "
                          "authentication or add WS-Security (Spring WS Wss4j) by hand" % where)
    soap_action = next((str(v) for k, v in P.items() if re.search(r"soap.?action", k, re.I) and v), None)
    if not request and not response:
        unresolved.append("%s: no request or response parameter was found in the rule: the SOAP operation would be empty" % where)
    activity = P.get("pyServiceActivity")
    if not activity:
        unresolved.append("%s: no service activity found" % where)
    else:
        unresolved.append("%s: the activity %r is application logic and is not in the archive: implement it (external task worker)" % (where, activity))
    ns = (target_ns or TABLES["default_namespace_template"]["value"]).format(package=package, **{"class": klass})
    notes.append("target namespace %s: %s" % (ns, "given with --target-namespace (a custom target namespace is set on the service package)" if target_ns
                                              else TABLES["default_namespace_template"]["provenance"]))
    notes.extend(TABLES["static_notes"])
    notes.append("The SOAP version is not stored in anything read: SOAP 1.1 is generated (--soap-version 1.2 for 1.2).")
    return {"name": name, "rule": item["key"], "package": package, "class": klass, "method": method,
            "endpoint_path": "/prweb/PRSOAPServlet/SOAP/%s/%s/%s" % (package, klass, method), "operation": xml_name(method),
            "namespace": ns, "style": style, "one_way": one_way, "soap_action": soap_action,
            "primary_page_class": P.get("pyPrimaryPageClass"), "activity": activity, "activity_class": P.get("pyPrimaryPageClass"),
            "activity_params": {k: v for k, v in (P.get("pyServiceActivityParams") or {}).items() if k not in PLACEHOLDER},
            "request": request, "request_headers": req_headers, "response": response, "response_headers": resp_headers, "faults": faults,
            "auth": package_auth(cats, package, unresolved), "notes": notes, "unresolved": unresolved}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out", required=True)
    ap.add_argument("--service")
    ap.add_argument("--target-namespace", help="custom target namespace of the WSDL (Service Package, Deployment); default urn:PegaRULES:SOAP.<package>:<class>")
    a = ap.parse_args(argv)
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    items = [i for i in cats.get("services", []) if str(i.get("class")).upper() == "RULE-SERVICE-SOAP"]
    svcs = [map_service(i, cats, a.target_namespace) for i in sorted(items, key=lambda x: x["key"])]
    if a.service:
        svcs = [s for s in svcs if s["name"].lower() == a.service.lower()]
    if not svcs:
        print("no Rule-Service-SOAP%s in %s" % (" named " + a.service if a.service else "", a.extract), file=sys.stderr)
        return 3
    json.dump({"schema": "pega-service-soap-spec/1", "source": a.extract, "services": svcs}, open(a.out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print("wrote %d Service-SOAP spec(s): %s" % (len(svcs), ", ".join("%s (%s)" % (s["name"], s["operation"]) for s in svcs)), file=sys.stderr)
    for s in svcs:
        for u in s["unresolved"]:
            print("unresolved: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
