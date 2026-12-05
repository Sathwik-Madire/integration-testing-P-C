#!/usr/bin/env python3
"""c7_24_service_rest_spec.py - normalise every Pega Service-REST rule of a parsed archive into one spec (deterministic).

Reads integration-extract.json (parser_integration.py: categories services + service_packages) and writes service-rest-spec.json:
one entry per Rule-Service-REST with
  endpoint_path    /prweb/api/<package>/<version>/<resource path>   (the rule's own pyEndpointURL when it has one)
  pega_path        /PRRestService/<package>/<class>/<URI template>  (the classic service URL; the facade serves both)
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

Usage: c7_24_service_rest_spec.py EXTRACT.json --out service-rest-spec.json [--service NAME]
Exit codes: 0 ok | 2 bad input | 3 no Service-REST rule in the extract
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

TABLES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "c7_24_service_rest_tables.json"), encoding="utf-8"))
METHOD_ORDER = TABLES["method_order"]
JAVA_TYPES = TABLES["java_types"]
PLACEHOLDER_ACTIVITY_PARAMS = set(TABLES["placeholder_activity_params"])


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
        raw_type = str(c.get("pyConditionType") or "default")
        ctype = TABLES["response_condition_types"].get(re.sub(r"[^a-z]", "", raw_type.lower()), raw_type.lower())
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
            notes.append("%s: response condition has no HTTP status code; %d assumed" % (where, TABLES["pega_defaults"]["success"]))
        if ctype in ("mapping_error", "service_error", "security_error"):
            notes.append("%s: response condition %r: its status code %s is used for %s answers of the facade (body: the facade's error text)"
                         % (where, ctype, c.get("pyHTTPStatusCode"), {"mapping_error": "malformed request", "service_error": "failed activity",
                                                                       "security_error": "authentication (not applied: Spring Security answers 401)"}[ctype]))
        elif ctype != "default":
            unresolved.append("%s: response condition of type %r (When / Queue When) is not generated: its "
                              "'when' logic is not in the export" % (where, ctype))
        out.append({"type": ctype, "status_stated": str(status).isdigit(), "status": int(status) if str(status).isdigit() else TABLES["pega_defaults"]["success"], "content_type": c.get("pyResponseType") or "application/json",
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
    have = {str((a.get("summary") or {}).get("name") or a.get("name") or "").upper().split(" ")[-1] for a in cats.get("activity_logic", [])}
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
            notes.append("%s: no default response condition: %d with an empty JSON object is used" % (where, TABLES["pega_defaults"]["success"]))
        if str(mpage.get("pyEnableServiceSLA")).lower() == "true":
            notes.append("%s: service SLA with fallback activity is enabled (Pega defaults 500 ms, 3 violations, 10 s retry): not carried over, the facade has its wait timeout" % where)
        for b in P.get("py%sRequestParameters" % m) or []:
            kind = TABLES["message_data_map_to"].get(str(b.get("pyMapTo") or "clipboard").lower(), "unsupported")
            if real(b) and kind == "unsupported":
                unresolved.append("%s: message data Map To %r is not supported (JSON bodies only): implement it by hand [unverified how the rule stores it]" % (where, b.get("pyMapTo")))
        err = {t: next((c["status"] for c in conds if c["type"] == t and c.get("status_stated")), None) for t in ("mapping_error", "service_error")}
        methods.append({"method": m, "activity": act, "error_statuses": err, "activity_class": mpage.get("pyServicePrimaryPageClass") or P.get("pyPrimaryPageClass"),
                        "activity_params": activity_params, "path_params": pp,
                        "query_params": params(P.get("py%sRequestQueryString" % m), where + " query", notes, used),
                        "header_params": params(P.get("py%sRequestHeaders" % m), where + " header", notes, used),
                        "body_params": params(P.get("py%sRequestParameters" % m), where + " body", notes, used),
                        "response_conditions": conds, "sla": str(mpage.get("pyEnableServiceSLA")).lower() == "true"})
        if str(act).upper() in have:
            notes.append("%s: the activity %r is in the archive: convert it with --activities (steps that cannot be converted fail closed)" % (where, act))
        else:
            unresolved.append("%s: the activity %r is application logic and is not in the archive: implement it (worker)" % (where, act))
    if not methods:
        unresolved.append("%s: no method has a service activity: nothing to generate" % name)
    if disabled:
        notes.append("methods present in the rule but without a service activity are not generated: %s" % ", ".join(disabled))
    mode_raw = str(P.get("pyExecutionMode") or s.get("execution_mode") or "sync").strip().lower()
    em = TABLES["execution_modes"]
    qoe = any(w in mode_raw for w in em["queue_on_error_contains"])
    mode = "async" if any(w in mode_raw for w in em["async_contains"]) and not qoe else "sync"
    if qoe:
        notes.append("execution mode %r (queue on error): served synchronously; a failed request is not queued, its process instance stays "
                     "as an incident in the engine and can be retried [unverified: how Pega stores this mode]" % mode_raw)
    elif mode == "sync" and not any(w in mode_raw for w in em["sync_contains"]):
        notes.append("execution mode %r is not a known value: treated as synchronous [unverified]" % mode_raw)
    pm = str((package_auth(cats, package, []) or {}).get("processing_mode") or "").lower()
    if TABLES["processing_modes"].get(pm):
        notes.append("package %s: %s" % (package, TABLES["processing_modes"][pm]))
    class_name = "".join(w[:1].upper() + w[1:] for w in re.split(r"[^A-Za-z0-9]+", re.sub(r"[{}]", "", str(resource))) if w) or ident(name)
    return {"name": name, "class_name": class_name, "rule": item["key"], "package": package, "version": version, "resource_path": resource,
            "endpoint_path": ep, "endpoint_source": ep_src, "primary_page_class": P.get("pyPrimaryPageClass") or s.get("primary_page_class"),
            "execution_mode": mode, "execution_mode_raw": P.get("pyExecutionMode") or s.get("execution_mode"),
            "pega_path": "/PRRestService/%s/%s/%s" % (package, version, str(resource).strip("/")),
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
    json.dump({"schema": "pega-service-rest-spec/1", "target": "camunda-7.24", "source": a.extract, "services": svcs},
              open(a.out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print("wrote %d Service-REST spec(s): %s" % (len(svcs), ", ".join("%s (%s)" % (s["name"], ",".join(m["method"] for m in s["methods"]) or "no method")
                                                                  for s in svcs)), file=sys.stderr)
    for s in svcs:
        for u in s["unresolved"]:
            print("unresolved: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
