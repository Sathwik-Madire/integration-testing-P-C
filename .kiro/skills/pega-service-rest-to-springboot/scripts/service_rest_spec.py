#!/usr/bin/env python3
"""service_rest_spec.py - normalise every Pega Service-REST rule of a parsed archive into one spec (deterministic).

Reads integration-extract.json (parser_integration.py: categories services + service_packages) and writes service-rest-spec.json:
one entry per Rule-Service-REST with
  endpoint_path    /prweb/api/<package>/<version>/<resource path>   (the rule's own pyEndpointURL when it has one)
  path_params      segments of the resource path ({name} = variable segment, anything else = literal)
  methods[]        only methods that have a service activity are enabled; each carries query / header / body parameters
                   (Pega name, Java name, type, the clipboard key it maps to, the Camunda variable it becomes) and the
                   response conditions (HTTP status, content type, headers, response parameters and their JSON names)
  auth             from the service package: type, requires_authentication, access group, processing mode, SSL
  unresolved       what the archive does not contain (the activity's logic, a parameter's JSON name, ...) - never guessed
Rules for names (so that the output never depends on who runs it):
  variable    the clipboard key without 'Param.' / leading '.', page-list subscripts removed, '.' -> '_'
  java_name   camelCase of the Pega parameter name, a numeric suffix if two collide
  json_name   the response parameter's own name, else the last segment of its Map-From key (reported as derived)

Usage: service_rest_spec.py EXTRACT.json --out service-rest-spec.json [--service NAME]
Exit codes: 0 ok | 2 bad input | 3 no Service-REST rule in the extract
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

METHOD_ORDER = ["GET", "POST", "PUT", "PATCH", "DELETE"]
JAVA_TYPES = {"STRING": "String", "TEXT": "String", "INTEGER": "Long", "DECIMAL": "BigDecimal", "DOUBLE": "Double",
              "BOOLEAN": "Boolean", "TRUEFALSE": "Boolean", "DATE": "LocalDate", "DATETIME": "OffsetDateTime"}
PLACEHOLDER_ACTIVITY_PARAMS = {"pyTempPlaceHolder"}


def camel(s):
    parts = [p for p in re.split(r"[^A-Za-z0-9]+", str(s)) if p]
    if not parts:
        return "value"
    out = parts[0][:1].lower() + parts[0][1:] + "".join(p[:1].upper() + p[1:] for p in parts[1:])
    return out if not out[0].isdigit() else "v" + out


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def variable_of(ref):
    """Clipboard key -> Camunda variable name ('Param.casecount' -> casecount, '.Customer.Email' -> Customer_Email)."""
    r = str(ref or "").strip()
    for pre in ("Param.", "param.", "Primary.", "pyWorkPage.", "."):
        if r.startswith(pre):
            r = r[len(pre):]
            break
    r = re.sub(r"\(\d+\)", "", r)
    return re.sub(r"[^A-Za-z0-9_]", "_", r) if r else None


def java_type(data_type, notes, where):
    t = str(data_type or "String").upper()
    if t not in JAVA_TYPES:
        notes.append("%s: data type %r has no Java mapping here, String used" % (where, data_type))
    return JAVA_TYPES.get(t, "String")


def real(p):
    """An Embed-InterfaceParameter is real when it names a parameter or a mapped property (Pega keeps empty rows)."""
    return isinstance(p, dict) and (p.get("pyParameterName") or p.get("pyMapToKey") or p.get("pyMappedPropertyReference")
                                    or p.get("pyMapFromKey"))


def params(rows, where, notes, used=None):
    out, used = [], used if used is not None else set()
    for p in (rows or []):
        if not real(p):
            continue
        name = p.get("pyParameterName") or variable_of(p.get("pyMapToKey") or p.get("pyMappedPropertyReference")) or "param"
        jn, n = camel(name), 2
        base = jn
        while jn in used:
            jn, n = "%s%d" % (base, n), n + 1
        used.add(jn)
        ref = p.get("pyMapToKey") or p.get("pyMappedPropertyReference")
        req = next((str(v).lower() == "true" for k, v in p.items() if re.search(r"required", k, re.I)), None)
        out.append({"name": name, "java_name": jn, "type": java_type(p.get("pyDataType"), notes, where + " " + name),
                    "map_to": p.get("pyMapTo"), "map_to_key": ref, "variable": variable_of(ref) or ident(name),
                    "required": req, "segment_type": p.get("pyURISegmentType")})
    return out


def response_conditions(rows, where, unresolved, notes):
    out = []
    for c in (rows or []):
        if not isinstance(c, dict):
            continue
        ctype = str(c.get("pyConditionType") or "default").lower()
        status = c.get("pyHTTPStatusCode")
        rp = []
        for p in c.get("pyResponseParameters") or []:
            if not real(p):
                continue
            derived = not p.get("pyParameterName")
            jn = p.get("pyParameterName") or (variable_of(p.get("pyMapFromKey")) or "value").split("_")[-1]
            if derived:
                notes.append("%s: response parameter JSON name is not stored in the rule (pyParameterName empty); %r taken from "
                             "its Map-From key %r" % (where, jn, p.get("pyMapFromKey")))
            rp.append({"json_name": jn, "json_name_derived": derived, "map_from": p.get("pyMapFrom"),
                       "map_from_key": p.get("pyMapFromKey"), "variable": variable_of(p.get("pyMapFromKey")),
                       "type": java_type(p.get("pyDataType"), notes, where)})
        sp = c.get("pySingleResponseParameter") or {}
        single = {"map_from": sp.get("pyMapFrom"), "map_from_key": sp.get("pyMapFromKey"),
                  "variable": variable_of(sp.get("pyMapFromKey"))} if sp.get("pyMapFromKey") else None
        hdr = [{"name": h.get("pyParameterName"), "map_from": h.get("pyMapFrom"), "map_from_key": h.get("pyMapFromKey"),
                "variable": variable_of(h.get("pyMapFromKey"))} for h in (c.get("pyResponseHeaders") or []) if h.get("pyParameterName")]
        if single:
            notes.append("%s: the whole response body comes from one property (single response parameter): it is written as-is, a "
                         "String unquoted (right if it already holds JSON); Pega's handling of a plain value is not documented here: "
                         "check with a real call" % where)
        if status in (None, ""):
            notes.append("%s: response condition has no HTTP status code; 200 assumed" % where)
        if ctype != "default":
            unresolved.append("%s: response condition of type %r (named condition / error condition) is not generated: its "
                              "'when' logic is not in the export" % (where, ctype))
        out.append({"type": ctype, "status": int(status) if str(status).isdigit() else 200, "content_type": c.get("pyResponseType") or "application/json",
                    "headers": hdr, "params": rp, "single": single})
    return out


def path_params(template, rows, notes, where):
    """Segments of the resource path. A '{x}' segment is a variable; the parameter row (if any) supplies its type and key."""
    by_name = {p.get("pyParameterName"): p for p in (rows or []) if isinstance(p, dict) and p.get("pyParameterName")}
    out = []
    for seg in [s for s in str(template or "").split("/") if s]:
        m = re.fullmatch(r"\{([^{}]+)\}", seg)
        if m:
            row = by_name.get(m.group(1)) or {}
            ref = row.get("pyMapToKey")
            out.append({"segment": seg, "kind": "variable", "name": m.group(1), "java_name": camel(m.group(1)),
                        "type": java_type(row.get("pyDataType"), notes, where + " path " + m.group(1)),
                        "map_to_key": ref, "variable": variable_of(ref) or ident(m.group(1))})
        else:
            out.append({"segment": seg, "kind": "literal"})
    return out


def package_auth(cats, package, unresolved):
    for p in cats.get("service_packages", []):
        pr = p.get("properties") or {}
        if (pr.get("pyServicePackage") or p["name"].split(" ")[-1]).upper() == str(package).upper():
            s = p.get("summary") or {}
            return {"package": package, "type": s.get("authentication") or pr.get("pyAuthenticationType"),
                    "requires_authentication": str(s.get("requires_authentication")).lower() == "true",
                    "access_group": s.get("access_group"), "processing_mode": s.get("processing_mode"),
                    "ssl": str(pr.get("pyUseSSL")).lower() == "true" if pr.get("pyUseSSL") is not None else None}
    unresolved.append("service package %r is not in the archive: authentication unknown" % package)
    return {"package": package, "type": None, "requires_authentication": None, "access_group": None, "processing_mode": None, "ssl": None}


def map_service(item, cats):
    P, s = item.get("properties") or {}, item.get("summary") or {}
    notes, unresolved = [], []
    package, version = s.get("package") or P.get("pyCusPackage"), s.get("class") or P.get("pyCusClass")
    resource = P.get("pyResourcePath") or s.get("uri") or ""
    name = re.sub(r"[0-9a-f]{32}$", "", P.get("pyRuleName") or item["name"].split(" ")[-1])  # Pega appends a 32-hex id
    ep, ep_src = None, None
    if P.get("pyEndpointURL"):
        m = re.search(r"(/[^/]+)?/api/(.+)$", str(P["pyEndpointURL"]))
        ep = "/prweb/api/" + m.group(2) if m else None
        ep_src = "pyEndpointURL"
    if not ep:
        ep, ep_src = "/prweb/api/%s/%s/%s" % (package, version, str(resource).strip("/")), "built from package/version/resource path"
        notes.append("endpoint built from package, version and resource path (the rule stores no endpoint URL)")
    methods_page = P.get("pyRESTMethods") or {}
    declared = [m for m in METHOD_ORDER if m in methods_page] or []
    methods, disabled = [], []
    activity_params = {k: v for k, v in (P.get("pyServiceActivityParams") or {}).items() if k not in PLACEHOLDER_ACTIVITY_PARAMS}
    for m in declared:
        act = P.get("py%sServiceActivity" % m)
        if not act:
            disabled.append(m)
            continue
        where = "%s %s" % (name, m)
        mpage = methods_page.get(m) or {}
        rows = mpage.get("pyRequestResourcePathParameters") or P.get("pyResourcePathParams")
        used = set()
        pp = path_params(resource, rows, notes, where)
        for p in pp:
            if p["kind"] == "variable":
                used.add(p["java_name"])
        conds = response_conditions(P.get("py%sResponseConditions" % m), where, unresolved, notes)
        if not any(c["type"] == "default" for c in conds):
            notes.append("%s: no default response condition: 200 with an empty JSON object is used" % where)
        methods.append({"method": m, "activity": act, "activity_class": mpage.get("pyServicePrimaryPageClass") or P.get("pyPrimaryPageClass"),
                        "activity_params": activity_params, "path_params": pp,
                        "query_params": params(P.get("py%sRequestQueryString" % m), where + " query", notes, used),
                        "header_params": params(P.get("py%sRequestHeaders" % m), where + " header", notes, used),
                        "body_params": params(P.get("py%sRequestParameters" % m), where + " body", notes, used),
                        "response_conditions": conds, "sla": str(mpage.get("pyEnableServiceSLA")).lower() == "true"})
        unresolved.append("%s: the activity %r is application logic and is not in the archive: implement it (worker)" % (where, act))
    if not methods:
        unresolved.append("%s: no method has a service activity: nothing to generate" % name)
    if disabled:
        notes.append("methods present in the rule but without a service activity are not generated: %s" % ", ".join(disabled))
    if str(P.get("pyExecutionMode") or s.get("execution_mode") or "sync").lower() != "sync":
        notes.append("execution mode %r: the generated endpoint is synchronous; adapt it (acknowledge + status) if the caller did not wait"
                     % (P.get("pyExecutionMode") or s.get("execution_mode")))
    class_name = "".join(w[:1].upper() + w[1:] for w in re.split(r"[^A-Za-z0-9]+", re.sub(r"[{}]", "", str(resource))) if w) or ident(name)
    return {"name": name, "class_name": class_name, "rule": item["key"], "package": package, "version": version, "resource_path": resource,
            "endpoint_path": ep, "endpoint_source": ep_src, "primary_page_class": P.get("pyPrimaryPageClass") or s.get("primary_page_class"),
            "execution_mode": P.get("pyExecutionMode") or s.get("execution_mode") or "sync",
            "close_requestor": str(P.get("pyCloseRequestor")).lower() == "true",
            "auth": package_auth(cats, package, unresolved), "methods": methods, "disabled_methods": disabled,
            "notes": notes, "unresolved": unresolved}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out", required=True)
    ap.add_argument("--service", help="only the Service-REST rule with this name")
    a = ap.parse_args(argv)
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    items = [i for i in cats.get("services", []) if str(i.get("class")).upper() == "RULE-SERVICE-REST"]
    svcs = [map_service(i, cats) for i in sorted(items, key=lambda x: x["key"])]
    if a.service:
        svcs = [s for s in svcs if s["name"].lower() == a.service.lower()]
    if not svcs:
        print("no Rule-Service-REST%s in %s" % (" named " + a.service if a.service else "", a.extract), file=sys.stderr)
        return 3
    json.dump({"schema": "pega-service-rest-spec/1", "source": a.extract, "services": svcs},
              open(a.out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print("wrote %d Service-REST spec(s): %s" % (len(svcs), ", ".join("%s (%s)" % (s["name"], ",".join(m["method"] for m in s["methods"]) or "no method")
                                                                  for s in svcs)), file=sys.stderr)
    for s in svcs:
        for u in s["unresolved"]:
            print("unresolved: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
