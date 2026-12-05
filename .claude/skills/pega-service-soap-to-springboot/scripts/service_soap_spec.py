#!/usr/bin/env python3
"""service_soap_spec.py - normalise every Pega Service-SOAP rule of a parsed archive into one spec (deterministic).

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

Usage: service_soap_spec.py EXTRACT.json --out service-soap-spec.json [--service NAME] [--namespace-prefix urn:pega:soap]
Exit codes: 0 ok | 2 bad input | 3 no Service-SOAP rule in the extract
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

PLACEHOLDER = {"pyTempPlaceHolder"}
XSD = {"string": ("xsd:string", "String"), "text": ("xsd:string", "String"), "int": ("xsd:int", "Integer"), "integer": ("xsd:long", "Long"),
       "long": ("xsd:long", "Long"), "short": ("xsd:short", "Short"), "decimal": ("xsd:decimal", "BigDecimal"), "double": ("xsd:double", "Double"),
       "float": ("xsd:float", "Float"), "boolean": ("xsd:boolean", "Boolean"), "truefalse": ("xsd:boolean", "Boolean"), "date": ("xsd:date", "LocalDate"),
       "datetime": ("xsd:dateTime", "OffsetDateTime"), "time": ("xsd:time", "String"), "base64binary": ("xsd:base64Binary", "String"),
       "xmlliteral": ("xsd:string", "String"), "xmlpage": ("xsd:string", "String")}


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
    return XSD.get(t, XSD["string"])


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
        out.append({"name": xml_name(name), "pega_name": name, "xsd_type": xsd, "type": java, "map_key": ref,
                    "map": r.get("pyMapFrom") if response else r.get("pyMapTo"), "variable": variable_of(ref) or ident(name)})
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
    if s == "when":
        return "when"
    if s == "queuewhen":
        return "queue_when"
    for k in ("mapping", "security", "service"):
        if k in s:
            return k + "_error"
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


def map_service(item, cats, ns_prefix):
    P, notes, unresolved = item.get("properties") or {}, [], []
    package, klass, method = P.get("pyCusPackage"), P.get("pyCusClass"), P.get("pyCusMethod")
    name = re.sub(r"[0-9a-f]{32}$", "", P.get("pyRuleName") or item["name"].split(" ")[-1])
    where = name
    # style and use
    _, su = find_value(P, [("doc", r"document\s*/\s*literal"), ("rpclit", r"rpc\s*/\s*literal"), ("rpcenc", r"rpc\s*/\s*encoded")])
    kind = re.sub(r"\s", "", su or "").lower()
    style = {"documentliteral": "document", "rpc/literal": "rpc"}.get(kind)
    if kind == "rpc/encoded":
        unresolved.append("%s: RPC/encoded (deprecated, not WS-I compliant) is not generated: document/literal used" % where)
    if style is None:
        style = "document"
        notes.append("%s: style and use are not found in the rule: Document/literal (the one Pega prefers for XML data) is generated" % where)
    # execution mode
    mode = str(P.get("pyExecutionMode") or "sync").lower()
    one_way = "one" in mode and "way" in mode.replace("-", "")
    if "async" in mode or "queue" in mode:
        unresolved.append("%s: execution mode %r queues the request (Pega returns the queue item id): not generated, the endpoint is synchronous" % (where, P.get("pyExecutionMode")))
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
        if k == "queue_when":
            unresolved.append("%s: a 'Queue When' fault queues the request: not generated" % where)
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
        unresolved.append("%s: the activity %r is application logic and is not in the archive: implement it (worker)" % (where, activity))
    unresolved.append("%s: the Pega-generated target namespace and SOAPAction are not in the help pages read: namespace %r and no SOAPAction "
                      "(routing is by the first element of the Body, as Pega does) are generated" % (where, ns_prefix + ":" + str(package)))
    notes.append("The SOAP version is not stored in anything read: SOAP 1.1 is generated (--soap-version 1.2 for 1.2).")
    return {"name": name, "rule": item["key"], "package": package, "class": klass, "method": method,
            "endpoint_path": "/prweb/PRSOAPServlet/SOAP/%s/%s/%s" % (package, klass, method), "operation": xml_name(method),
            "namespace": "%s:%s" % (ns_prefix, package), "style": style, "one_way": one_way, "soap_action": soap_action,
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
    ap.add_argument("--namespace-prefix", default="urn:pega:soap")
    a = ap.parse_args(argv)
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    items = [i for i in cats.get("services", []) if str(i.get("class")).upper() == "RULE-SERVICE-SOAP"]
    svcs = [map_service(i, cats, a.namespace_prefix) for i in sorted(items, key=lambda x: x["key"])]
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
