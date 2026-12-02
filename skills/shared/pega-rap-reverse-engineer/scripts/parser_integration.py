#!/usr/bin/env python3
"""parser_integration.py - decode integration settings from a Pega RAP export.

Reads a Pega product-rule archive (RAP .zip, a *_rules.jar, or an extracted folder), decodes every
binary instance record with the strictly-verified decoder in extract_pega_rap.py (bundled, same
folder) and writes the SETTINGS of:
  job schedulers, queue processors, SLAs | connectors (REST, SOAP, SQL, JMS, MQ, GenAI), email
  accounts, correspondence, notifications | services (REST, SOAP, email, ...), service packages,
  listeners | access groups, access roles, work groups, workbaskets, operator IDs, OAuth2 clients |
  invocation sites: data pages that call a connector (REST method, request/response data transforms) and
  activities whose steps send e-mail or call a connector (only those are kept).

Usage:
  parser_integration.py INPUT --out-dir DIR [--rulesets all|A,B] [--mask-emails]
                        [--strict] [--debug-class RULE-CLASS]

Outputs in DIR:
  integration-extract.json   items per category: curated "summary" + the full nested rule tree
  details.json               {"CLASS NAME": summary} for plan_camunda_migration.py --details
  specs/schedulers.json, connectors.json, services.json, access.json   inputs for the generators
  parse-report.json          decode counts, failures, contents.txt cross-check, warnings (read first)

Safety: values of properties named like password/secret/token/key are replaced by "***REDACTED***"
in every output (NOTE: extract_pega_rap.py's XML export does NOT redact). History rows are skipped.

Format and findings: references/rap-binary-format.md.
Exit codes: 0 ok | 2 bad arguments or input not found | 3 no rule jar / instance files found |
            4 --strict and some records failed to decode | 5 decoded records disagree with contents.txt
Standard library only. Python 3.9+.
"""
import argparse
import hashlib
import io
import json
import os
import re
import struct
import sys
import zipfile
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I removes the script dir from sys.path
import activity_steps
try:
    import extract_pega_rap as epr
except ImportError as _e:  # pragma: no cover
    sys.exit("error: extract_pega_rap.py must sit next to parser_integration.py (%s)" % _e)

SECRET_RE = re.compile(r"pass(word|wd|phrase)|secret|token|apikey|api_key|credential|privatekey|private_key|pwd", re.I)
BENIGN_RE = re.compile(r"lifetime|expir|option|type|endpoint|url|uri|profile|name|scope|grant|use|enabled|count|size|interval", re.I)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
REDACTED = "***REDACTED***"
KEEP_PX = {"pxObjClass", "pxSubscript"}
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")


def is_secret(name):
    return bool(SECRET_RE.search(name)) and not BENIGN_RE.search(name)


def _mask(v):
    if isinstance(v, str):
        return EMAIL_RE.sub(lambda m: m.group(0)[0] + "***@" + m.group(0).split("@", 1)[1], v)
    if isinstance(v, list):
        return [_mask(x) for x in v]
    if isinstance(v, dict):
        return {k: _mask(x) for k, x in v.items()}
    return v


def eprint(*a):
    print(*a, file=sys.stderr)


# --------------------------------------------------------------------------------------
# 1. Tree -> JSON (lossless for content; secrets redacted; empties dropped)
# --------------------------------------------------------------------------------------
def decode_blob(b, S):
    """Opaque binary values. The one known shape is a string array whose stored count disagrees with its
    entry count (seen for a 3-role access group stored with count 2): keep the entries but flag them."""
    n = len(b) // 4
    words = struct.unpack(">%dI" % n, b[:n * 4]) if n else ()
    if len(b) % 4 == 0 and len(words) >= 2 and all(isinstance(S.get(w), str) for w in words[1:]):
        return {"_array_count_mismatch": True, "stored_count": words[0], "entries": [S[w] for w in words[1:]]}
    return {"_binary_bytes": len(b), "_sha256_prefix": hashlib.sha256(b).hexdigest()[:16]}


def nodes_to_json(nodes, S, mask):
    out = {}
    for kind, name, typ, val in nodes:
        if kind == "R":
            out["pegaPageRef"] = val
            continue
        if name.startswith(("px", "pz")) and name not in KEEP_PX:
            continue
        if val is None or val is epr.EMPTY:
            continue
        if isinstance(val, epr.Blob):
            v = decode_blob(val, S)
        elif kind == "s":
            v = val
        elif kind == "l":
            v = [x for x in val if x is not None]
        elif kind == "L":
            v = [nodes_to_json(pg, S, mask) for pg in val]
            v = [x for x in v if x]
        else:
            v = nodes_to_json(val, S, mask)
        if v in ("", [], {}):
            continue
        if kind == "s" and is_secret(name):
            v = REDACTED
        elif mask:
            v = _mask(v)
        if name in out:  # duplicate property name in one page: keep the first, never overwrite
            continue
        out[name] = v
    return out


def meaningful(v):
    if isinstance(v, dict):
        return any(meaningful(x) for k, x in v.items() if k not in KEEP_PX)
    if isinstance(v, list):
        return any(meaningful(x) for x in v)
    return v not in (None, "", False)


def as_list(v):
    """(items, note) for a list property that may be a plain list or a count-mismatch blob."""
    if isinstance(v, dict) and v.get("_array_count_mismatch"):
        return v["entries"], ("stored array count (%s) differs from the number of entries (%d): confirm the list in Dev Studio"
                              % (v["stored_count"], len(v["entries"])))
    return (v if isinstance(v, list) else []), None


# --------------------------------------------------------------------------------------
# 2. Archive access
# --------------------------------------------------------------------------------------
def iter_rules_jars(path):
    """Yield (jar_name, ZipFile) for every rules jar (or the input itself if it is one)."""
    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in sorted(files):
                if f.lower().endswith("_rules.jar"):
                    yield f, zipfile.ZipFile(os.path.join(root, f))
        return
    outer = zipfile.ZipFile(path)
    names = outer.namelist()
    if "META-INF/contents.txt" in names:
        yield os.path.basename(path), outer
    for n in names:
        if n.lower().endswith("_rules.jar"):
            yield n, zipfile.ZipFile(io.BytesIO(outer.read(n)))


def read_contents(zf):
    """{(bin, key): ruleset} from META-INF/contents.txt."""
    out = {}
    if "META-INF/contents.txt" not in zf.namelist():
        return out
    for line in zf.read("META-INF/contents.txt").decode("utf-8").splitlines()[1:]:
        parts = line.split("*")
        if len(parts) >= 5:
            out[(parts[4], parts[0])] = parts[1].split(":")[0]
    return out


# --------------------------------------------------------------------------------------
# 3. Categories and curated summaries
# --------------------------------------------------------------------------------------
CATEGORY = [  # (class prefix, category) - longest prefix wins
    ("RULE-ASYNC-JOBSCHEDULER", "job_schedulers"), ("RULE-ASYNC-QUEUEPROCESSOR", "queue_processors"),
    ("RULE-AGENT-QUEUE", "agents"), ("DATA-AGENT-QUEUE", "agents"), ("RULE-OBJ-SERVICELEVEL", "slas"),
    ("RULE-CONNECT-", "connectors"), ("DATA-EMAILACCOUNT", "email_accounts"), ("RULE-NOTIFICATION", "notifications"),
    ("RULE-OBJ-CORR", "correspondence"), ("RULE-CORR-FRAGMENT", "correspondence_fragments"),
    ("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "auth_profiles"), ("DATA-ADMIN-KAFKA", "kafka_configs"),
    ("RULE-SERVICE-", "services"), ("DATA-ADMIN-SERVICEPACKAGE", "service_packages"),
    ("DATA-ADMIN-CONNECT-", "listeners"),
    ("DATA-ADMIN-OPERATOR-ACCESSGROUP", "access_groups"), ("RULE-ACCESS-ROLE-NAME", "access_roles"),
    ("RULE-ACCESS-", "access_rules"), ("RULE-OBJ-PRIVILEGE", "privileges"), ("DATA-ADMIN-WORKGROUP", "work_groups"),
    ("DATA-ADMIN-WORKBASKET", "workbaskets"), ("DATA-ADMIN-OPERATOR-ID", "operators"),
    ("DATA-APPLICATION-OAUTH2CLIENTREGISTRATION", "oauth_clients"), ("DATA-ADMIN-SECURITY-OAUTH2", "oauth_clients"),
    # Invocation sites: kept only when they reference an integration (see INVOCATION_ONLY).
    ("RULE-DECLARE-PAGES", "data_pages"), ("RULE-OBJ-ACTIVITY", "integration_activities"),
]
# Categories whose records are kept only when summarize() finds an integration in them; the rest are
# ordinary data pages / activities and would only add noise.
INVOCATION_ONLY = {"data_pages", "integration_activities"}
# Out-of-the-box Pega activities that send e-mail, and activity methods that call a connector rule.
EMAIL_ACTIVITIES = {"SENDSIMPLEEMAIL", "CORRNEW", "CORRQUICKSTREAM", "PXSENDEMAIL", "SENDEMAILNOTIFICATION",
                    "PXSENDNOTIFICATION", "PXSENDEMAILNOTIFICATION"}
CONNECT_METHOD_RE = re.compile(r"^Connect-(REST|SOAP|HTTP|JMS|MQ|File|Java|EJB|dotNet|CMIS|SAP|SAPJCo|JCA|Cassandra|HBase)\b",
                               re.I)
# Queue-For-Processing puts an item on a queue processor (Pega help: the method names the processor and, for a delayed
# processor, the date and time from which the item may be processed).
QUEUE_METHOD_RE = re.compile(r"^Queue-For-Processing\b", re.I)
STANDARD_QUEUE_PROCESSORS = {"pzstandardprocessor", "pyprocessnotification", "pyftsincrementalindexer"}
# Connect-SQL rules have no Connect- method: the RDB- method named after the rule's tab runs them (Pega help: RDB-Open
# uses the Open tab, RDB-List the Browse tab, RDB-Save / RDB-Delete the Save / Delete tabs). RequestType is the
# rule's last key part (verified in the RDB-Open help).
RDB_METHOD_RE = re.compile(r"^RDB-(Open|List|Browse|Save|Delete)\b", re.I)


def category_of(cls):
    best = None
    for pre, cat in CATEGORY:
        if cls.upper().startswith(pre) and (best is None or len(pre) > len(best[0])):
            best = (pre, cat)
    return best[1] if best else None


def _methods_with_activity(P):
    return {m: P[k] for m in METHODS for k in ("py%sServiceActivity" % m,) if P.get(k)}


MAPPING_KEYS = ("pyMapFrom", "pyMapFromKey", "pyMapToKey")


def _pages(v):
    return [pg for pg in (v if isinstance(v, list) else [v]) if isinstance(pg, dict)]


def _methods_configured(P):
    """REST connector methods with a real request/response mapping (inferred). Unused methods keep default
    template pages that carry no mapping key, so a mapping key is what distinguishes a configured method."""
    found = []
    for m in METHODS:
        for suffix in ("RequestParameters", "RequestHeaders", "RequestData", "RequestDataList", "RequestQueryString",
                       "ResponseDataList", "ResponseHeaders"):
            if any(k in pg for pg in _pages(P.get("py" + m + suffix)) for k in MAPPING_KEYS):
                found.append(m)
                break
    return found


def _request_details(P, method):
    """Constant headers and parameter names configured for one REST connector method."""
    headers = {pg["pyParameterName"]: pg.get("pyMapFromKey", "") for pg in _pages(P.get("py%sRequestHeaders" % method))
               if pg.get("pyParameterName") and pg.get("pyMapFrom") == "Constant"}
    params = [pg["pyParameterName"] for suffix in ("RequestParameters", "RequestQueryString")
              for pg in _pages(P.get("py%s%s" % (method, suffix))) if pg.get("pyParameterName")]
    return headers, params


def _method_details(P, method):
    """Every mapping row of one REST connector method, as {name, from, key} / {name, to, key}. Rows without a
    mapping key are unused template pages and are skipped."""
    def rows(suffix, src="pyMapFrom", key="pyMapFromKey", label="from"):
        return [{"name": pg.get("pyParameterName"), label: pg.get(src), "key": pg.get(key)}
                for pg in _pages(P.get("py%s%s" % (method, suffix))) if pg.get(key)]
    d = {"headers": rows("RequestHeaders"),
         "query": rows("RequestParameters") + rows("RequestQueryString"),
         "body": rows("RequestDataList") + rows("RequestData"),
         "response": rows("ResponseDataList", "pyMapTo", "pyMapToKey", "to"),
         "response_headers": rows("ResponseHeaders", "pyMapTo", "pyMapToKey", "to")}
    return {k: v for k, v in d.items() if v}


def _embedded_url(P):
    """Endpoint of a REST connector that uses Pega's embedded URL (pyEmbeddedURL): a base URL (literal, or the name
    of an application setting) plus resource-path segments (constant, or mapped -> {name} placeholder).
    Returns {} when the rule does not use it."""
    e = P.get("pyEmbeddedURL") if isinstance(P.get("pyEmbeddedURL"), dict) else {}
    segs = _pages(e.get("pyResourcePathParameters"))
    if str(P.get("pyHasEmbedUrl")).lower() != "true" and not segs:
        return {}
    parts = []
    for pg in segs:
        if str(pg.get("pyMapFrom", "")).upper() == "CONSTANT" and pg.get("pyMapFromKey") not in (None, ""):
            parts.append(str(pg["pyMapFromKey"]).strip("/") + ("/" if str(pg["pyMapFromKey"]).endswith("/") else ""))
        elif pg.get("pyParameterName"):
            parts.append("{%s}" % pg["pyParameterName"])
    path = "/" + "/".join(p.rstrip("/") if i < len(parts) - 1 else p for i, p in enumerate(parts)) if parts else ""
    out = {"url_path": path or None, "base_url_selection": e.get("pyBaseURLSelectionType")}
    if str(e.get("pyBaseURLSelectionType", "")).upper() == "SETTING":
        out["base_url_setting"] = e.get("pyBaseURLSetting")
    else:
        base = e.get("pyBaseURL") or e.get("pyURL") or e.get("pyEndpointURL")
        if base:
            out["url"] = str(base).rstrip("/") + path
    return {k: v for k, v in out.items() if v not in (None, "")}


def _genai(P):
    """GenAI Connect settings. Pega 8.24 nests them under pyGenAIConfig / pyGenAIDef."""
    cfg = P.get("pyGenAIConfig") or {}
    mc = cfg.get("pyModelConfiguration") or P.get("pyModelConfiguration") or {}
    d = P.get("pyGenAIDef") or {}
    fields = [str(f.get("pyFieldName", "")).lstrip(".") for f in _pages(P.get("pyResponseFields")) if f.get("pyFieldName")]
    params = {i["pyName"]: i.get("pyValue") for i in _pages(mc.get("pyModelParameters")) if i.get("pyName")}
    return {"model_id": mc.get("pyModelId") or P.get("pyModelId"), "provider": mc.get("pyProvider") or P.get("pyProvider"),
            "model_name": mc.get("pyModelName"), "model_description": mc.get("pyDescription"),
            "model_parameters": params, "system_prompt": d.get("pySystemPrompt"),
            "customize_system_prompt": P.get("pyCustomizeSystemPrompt"), "user_prompt": d.get("pyUserPrompt"),
            "use_case": d.get("pyUseCase"), "response_fields": fields,
            "response_entity": P.get("pyExpectedResponseEntity"), "pii_masking": cfg.get("pyEnablePII")}


def _data_page_sources(P):
    """Integration sources of a data page (connector, or a load activity); [] when it only uses
    report definitions, data transforms or lookups."""
    out = []
    for src in _pages(P.get("pyDataSourceList")):
        kind = src.get("pyDeclarePagesDataSource")
        lap = src.get("pyLoadActivityParameters") or {}
        if kind == "Connector":
            out.append({"source": "Connector", "connector_type": src.get("pyConnectorList") or lap.get("pyConnectorList"),
                        "connector_class": src.get("pyConnectorClassName") or lap.get("pyConnectorClassName"),
                        "connector_name": src.get("pyConnectorName") or lap.get("pyConnectorName"),
                        "method": src.get("pyRESTMethod") or lap.get("pyRESTMethod"),
                        "request_data_transform": src.get("pyReqDataTransform") or lap.get("pyReqDataTransform"),
                        "response_data_transform": src.get("pyResDataTransform") or lap.get("pyResDataTransform"),
                        "simulated": src.get("pyIsSimulated"), "when": src.get("pySourceWhen")})
    return [{k: v for k, v in s.items() if v not in (None, "")} for s in out]


def _email_signals(P):
    """Why an activity sends e-mail itself (structural, not by name): it opens a Data-EmailAccount, creates a
    Data-Corr-Email page or streams an Email correspondence. [] when none."""
    sig = []
    for n, st in enumerate(_pages(P.get("pySteps")), 1):
        m = str(st.get("pyStepsActivityName") or "").strip()
        cp = st.get("pyStepsCallParams") if isinstance(st.get("pyStepsCallParams"), dict) else {}
        if m == "Obj-Open" and str(cp.get("OpenClass", "")).upper() == "DATA-EMAILACCOUNT":
            sig.append("step %d opens Data-EmailAccount" % n)
        elif m == "Page-New" and str(cp.get("NewClass", "")).upper().startswith("DATA-CORR-EMAIL"):
            sig.append("step %d creates %s" % (n, cp["NewClass"]))
        elif m == "Property-Set-Stream" and str(cp.get("StreamType", "")).upper() == "EMAIL":
            sig.append("step %d streams Email correspondence %s" % (n, cp.get("StreamName")))
    return sig


def _param_assignments(st):
    """Param.X = value pairs set by a Property-Set step."""
    out = {}
    for pg in _pages(st.get("pyParamArray")):
        name, value = str(pg.get("PropertiesName") or ""), pg.get("PropertiesValue")
        if name.startswith("Param.") and isinstance(value, str):
            out[name[6:]] = value
    return out


def _integration_calls(P, senders=EMAIL_ACTIVITIES):
    """Activity steps that send e-mail (call an out-of-the-box e-mail activity or an activity in `senders`) or call a
    connector rule. Parameters: explicit call parameters, plus the Param.X values set by earlier Property-Set steps
    when the step passes the current parameter page (pyPassCurrentParameterPage), as Pega does."""
    calls, pending = [], {}
    for n, st in enumerate(_pages(P.get("pySteps")), 1):
        m = str(st.get("pyStepsActivityName") or "").strip()
        if m == "Property-Set":
            pending.update(_param_assignments(st))
            continue
        target = m[5:].strip() if m.lower().startswith("call ") else m
        cp = st.get("pyStepsCallParams") if isinstance(st.get("pyStepsCallParams"), dict) else {}
        explicit = {k: v for k, v in cp.items() if isinstance(v, str) and not k.startswith(("px", "py", "pz"))}
        inherited = dict(pending) if str(st.get("pyPassCurrentParameterPage")).lower() == "true" else {}
        params = {**inherited, **explicit}
        if target.upper() in senders:
            call = {"step": n, "kind": "email", "activity": target, "params": params}
            if target.upper() not in EMAIL_ACTIVITIES:
                call["activity_source"] = "application activity that sends e-mail (see its email_sender signals)"
            if inherited:
                call["params_from_property_set"] = sorted(k for k in inherited if k not in explicit)
            calls.append(call)
        elif CONNECT_METHOD_RE.match(target):
            calls.append({"step": n, "kind": "connector", "method": target, "params": params,
                          "connector_name": cp.get("ServiceName") or cp.get("pyServiceName") or st.get("pyStepsStepPage")})
        elif QUEUE_METHOD_RE.match(target):
            # Queue-For-Processing: the queue processor is named by one of the parameters; which one is not documented in any
            # archive, so every parameter is kept and the mapper finds the one that names a queue processor of the archive
            # the parameters are kept exactly as stored, also the px/py/pz-prefixed names the filter above drops, and the step's
            # other fields as stored (raw_step_fields), so the parameter names of this Pega version are visible in the extract
            qp = {k: v for k, v in cp.items() if isinstance(v, str)}
            calls.append({"step": n, "kind": "queue", "method": target, "params": {**inherited, **qp},
                          "raw_step_fields": {k: v for k, v in sorted(st.items()) if isinstance(v, str) and k.startswith("pySteps")}})
        elif RDB_METHOD_RE.match(target):
            calls.append({"step": n, "kind": "connector", "method": target, "params": params,
                          "connector_class": "RULE-CONNECT-SQL", "connector_name": cp.get("RequestType")})
    return calls


def summarize(cat, cls, P):
    g = P.get
    s = {}
    if cat == "job_schedulers":
        sp = g("pyRecurrencePattern") or {}
        st = str(sp.get("pyStartTime", ""))
        s = {"activity": g("pyActivityName"), "class": g("pyBaseClass"), "mode": g("pyMode"),
             "recurring_frequency": g("pyRecurringFrequency"), "node_association": g("pyApplicableTo"),
             "node_types": g("pyNodeTypesText"), "enabled": g("pyIsEnabled"),
             "start_time": "%s:%s" % (st[0:2], st[2:4]) if re.fullmatch(r"\d{6}", st) else None,
             "time_zone": sp.get("pyUseTimeZone"), "schedule_pattern": sp}
    elif cat == "queue_processors":
        # the concurrency check box is stored under a name this archive family does not document: take the property
        # whose name says so (None when the box was never ticked, Pega then stores nothing)
        conc = next((k for k in sorted(P) if re.search(r"concurr|optimi[sz]", k, re.I) and not k.endswith("Label")), None)
        s = {"activity": g("pyActivityName"), "class": g("pyBaseClass"), "processing_mode": g("pyProcessingMode"),
             "max_attempts": g("pyMaxAttempts"), "initial_interval": g("pyInitialInterval"),
             "interval_factor": g("pyIntervalFactor"), "max_threads": g("pyMaxThreads"), "node_types": g("pyNodeTypesText"),
             "enabled": g("pyIsEnabled"), "node_type_list": sorted((g("pyNodeTypes") or {}).keys()) if isinstance(g("pyNodeTypes"), dict) else [],
             "long_running_threshold_ms": g("pyLongRunningThreshold"),
             "interrupt_threshold_ms": g("pyLongRunningInterruptThreshold"),
             "max_ready_messages": g("pyMaxReadyToProcessStateMessages"),
             "delayed_property": g("pyIsDelayedProperty"), "optimize_concurrency": g(conc) if conc else None,
             "optimize_concurrency_property": conc, "purpose": g("pyPurpose"),
             # standard = the three processors Pega ships (immediate only, no rule of your own); everything else is dedicated
             "queue_type": "standard" if str(g("pyRuleName") or "").lower() in STANDARD_QUEUE_PROCESSORS else "dedicated"}
    elif cat == "slas":
        def dur(prefix):
            parts = []
            for unit, ab in (("Days", "d"), ("Hours", "h"), ("Minutes", "m"), ("Seconds", "s")):
                v = str(P.get("py%sDefault%s" % (prefix, unit), "0"))
                if v not in ("0", ""):
                    parts.append(v + ab)
            return " ".join(parts) or None

        def nz(k):
            return P.get(k) if P.get(k) not in (None, "0") else None
        s = {"goal": dur("Goal"), "deadline": dur("Deadline"), "passed_deadline": dur("Late"),
             "urgency_goal": nz("pyUrgencySLAGoal"), "urgency_deadline": nz("pyUrgencySLADeadline"),
             "urgency_on_assignment": nz("pyUrgencySLA"), "calculate_from": g("pyCalculateTimesFrom"),
             "max_late_events": g("pyMaxLateEvents"),
             "note": None if (dur("Goal") or dur("Deadline") or dur("Late")) else "no goal/deadline/late duration configured in this rule"}
    elif cat == "connectors":
        s = {"type": cls.split("-", 2)[-1], "class": g("pyClassName"),
             "url": g("pyResourcePath") or g("pyEndpointURL") or g("pyWSDLURL") or _embedded_url(P).get("url"),
             "base_url_setting": None if g("pyResourcePath") else _embedded_url(P).get("base_url_setting"),
             "url_path": None if g("pyResourcePath") else _embedded_url(P).get("url_path"),
             "auth_profile": g("pyAuthenticationProfile"), "auth_selection": g("pyAuthProfileSelectionType"),
             "use_authentication": g("pyUseAuthentication"), "timeout_ms": g("pyResponseTimeout"),
             "execution_mode": g("pyExecutionMode"), "ssl": g("pySSLProtocolVersion"), "model_id": g("pyModelId"),
             "provider": g("pyProvider"), "handler_flow": g("pyHandlerFlow")}
        mc = _methods_configured(P)
        if mc:
            s["methods_configured"] = mc
            s["methods_note"] = "inferred: methods whose request/response pages carry a mapping (unused methods keep empty templates)"
            hdrs, prm = _request_details(P, mc[0])
            if hdrs:
                s["request_headers"] = hdrs
            if prm:
                s["request_parameters"] = prm
        mp = g("pyModelConfiguration") or {}
        params = {}
        for item in (mp.get("pyModelParameters") or []):
            if isinstance(item, dict) and item.get("pyName"):
                params[item["pyName"]] = item.get("pyValue")
        if params:
            s["model_parameters"] = params
        if mc:
            s["method_details"] = {m: _method_details(P, m) for m in mc}
        s.update({"service_name": g("pyServiceName"), "follow_redirects": g("pyFollowRedirects"),
                  "use_proxy": g("pyUseProxy"), "status_value_property": g("pyStatusValProperty"),
                  "status_message_property": g("pyStatusMsgProperty")})
        if g("pyGenAIConfig") or g("pyGenAIDef"):
            ga = {k: v for k, v in _genai(P).items() if v not in (None, "", [], {})}
            for k in ("model_id", "provider", "model_parameters"):  # keep the original key names filled
                if ga.get(k) and not s.get(k):
                    s[k] = ga[k]
            s["genai"] = ga
    elif cat == "data_pages":
        srcs = _data_page_sources(P)
        if srcs:
            s = {"sources": srcs, "structure": next((x.get("pyStructure") for x in _pages(g("pyDataSourceList"))), None),
                 "scope": g("pyDataPageScope") or g("pyScope"), "mode": g("pyType"), "refresh": g("pyRefreshStrategy")}
    elif cat == "integration_activities":
        calls, sig = _integration_calls(P), _email_signals(P)
        if calls or sig:
            s = {"class": g("pyClassName"), "calls": calls}
            if sig:
                s["email_sender"] = sig
    elif cat == "notifications":
        ch = g("pyChannelsList") or {}
        s = {"subject": g("pyNotificationSubject"), "message": g("pyMessage"), "message_type": g("pyMessageType"),
             "show_in_user_preference": g("pyShowInUserPreference"),
             "channels": {k: {x: v.get(x) for x in ("pyEnableChannel", "pyCorrespondence", "pySubject", "pyPushMessage")
                              if v.get(x)} for k, v in ch.items() if isinstance(v, dict)}}
        for k, v in ch.items():  # pyDefaultUserPreference.pyFrequency, e.g. INSTANT
            pref = v.get("pyDefaultUserPreference") if isinstance(v, dict) else None
            if isinstance(pref, dict) and pref.get("pyFrequency") and k in s["channels"]:
                s["channels"][k]["default_frequency"] = pref["pyFrequency"]
    elif cat == "services":
        acts = _methods_with_activity(P)
        declared = [k for k in (g("pyRESTMethods") or {}) if k in METHODS]
        s = {"type": cls.split("-", 2)[-1], "package": g("pyCusPackage"), "class": g("pyCusClass"),
             "uri": g("pyResourcePath"), "primary_page_class": g("pyPrimaryPageClass"),
             "execution_mode": g("pyExecutionMode"), "service_method": g("pyMethod"),
             "activity": g("pyActivityName") or g("pyActivity") or (next(iter(acts.values())) if acts else None)}
        if acts:
            s["methods"] = sorted(acts)
            s["service_activities"] = acts
            s["methods_note"] = "inferred from methods that have a service activity"
        if declared:
            s["methods_declared"] = declared
            s["methods_declared_note"] = "every REST method page present in the rule, enabled or not"
    elif cat == "service_packages":
        s = {"type": g("pyServiceType"), "authentication": g("pyAuthenticationType"),
             "requires_authentication": g("pyRequiresAuthentication"), "access_group": g("pyAccessGroup"),
             "processing_mode": g("pyProcessingMode"),
             "pool": {k: P[k] for k in ("pyPoolMaxActive", "pyPoolMaxIdle", "pyPoolMaxWait") if k in P}}
    elif cat == "listeners":
        s = {"type": g("pyListenerType"), "folder": g("pyFolderName"), "account_name": g("pyAccountName"),
             "account_type": g("pyAccountType"), "service_package": g("pyServicePackage"),
             "service_class": g("pyServiceClass"), "service_method": g("pyMethod"), "threads": g("pyConcurrentThreads"),
             "max_messages": g("pyMaxMessage"), "max_processing_time": g("pyMaxProcessingTime"),
             "startup": g("pyStartupOption"), "blocked": g("pyBlocked")}
    elif cat in ("correspondence", "correspondence_fragments"):
        html = str(g("pySourceStream") or "")
        text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html)).strip()
        refs = sorted(set(re.findall(r"name=[\"'](\.[A-Za-z0-9_.]+)[\"']", html)))
        s = {"type": g("pyCorrType"), "stream_name": g("pyStreamName"), "body_preview": text[:600],
             "body_chars": len(text), "referenced_properties": refs}
    elif cat == "email_accounts":
        s = {"provider": g("pyEmailProvider") or g("pyProvider"), "address": g("pyEmailAddress"),
             "send": {"protocol": g("pySenderProtocol"), "host": g("pyHost"), "port": g("pySMTPPort") or g("pyPort"),
                      "user": g("pySMTPUserName"), "transport": g("pyTransportMode")},
             "receive": {"protocol": g("pyReceiverProtocol"), "host": g("pyReceiverHost"), "port": g("pyReceiverPort"),
                         "user": g("pyReceiverUserID"), "ssl": g("pyReceiverUseSSL")},
             "account_type": g("pyAccountType"), "account_name": g("pyAccountName")}
    elif cat == "access_groups":
        roles, note = as_list(g("pyUserRoles"))
        portals = [p.get("pyPortalLayout") or p.get("pyPortal") or p.get("pyCategory") for p in (g("pyUserPortals") or [])
                   if isinstance(p, dict)]
        s = {"roles": roles, "roles_note": note, "managed_role": g("pyUserRoleManagedFromAppStudio"),
             "application": g("pyDefaultAppName"), "app_version": g("pyDefaultAppVersion"), "portal": g("pyPortal"),
             "portal_layout": g("pyPortalLayout"), "portals": [x for x in portals if x],
             "work_pools": as_list(g("pyUserWorkPools"))[0], "ruleset": g("pyDevelopRuleSet"),
             "rule_security_mode": g("pyRuleSecurityMode"), "access_group": g("pyAccessGroup"), "category": g("pyCategory")}
    elif cat == "access_roles":
        s = {"role": g("pyAccessRole"), "description": g("pyDescription"),
             "dependent_roles": g("pyDependentRoles")}
    elif cat == "work_groups":
        s = {"manager": g("pyManager"), "workbasket": g("pyWorkBasket"), "default_workbasket": g("pyDefaultWorkBasket"),
             "name": g("pyWorkGroupName")}
    elif cat == "workbaskets":
        s = {"work_group": g("pyWorkGroup"), "label": g("pyLabel")}
    elif cat == "operators":
        s = {"name": g("pyUserName"), "access_group": g("pyAccessGroup"), "work_group": g("pyWorkGroup"),
             "additional_access_groups": as_list(g("pyAccessGroupsAdditional"))[0], "email": g("pyEmailAddress"),
             "active": g("pyOperatorActive")}
    elif cat == "oauth_clients":
        s = {"client_type": g("pyOAuth2ClientType"), "client_id": g("pyClientID"), "application": g("pyApplication"),
             "redirect_uris": g("pyRedirectURI") or g("pyValue"), "token_lifetime": g("pyTokenLifetime"),
             "profile": g("pyProfileName")}
    return {k: v for k, v in s.items() if v not in (None, "", [], {})}


# --------------------------------------------------------------------------------------
# 4. Generator specs (inputs for the four domain skills)
# --------------------------------------------------------------------------------------
def scheduler_spec(name, s):
    """Map a decoded job-scheduler summary to schedule_to_camunda.py arguments (never guessed)."""
    mode = (s.get("mode") or s.get("recurring_frequency") or "").lower()
    pat = s.get("schedule_pattern", {})
    spec = {"name": name, "activity": s.get("activity"), "args": {}, "unresolved": []}
    a = spec["args"]
    a["time_zone"] = s.get("time_zone")
    assoc = (s.get("node_association") or "").lower()
    a["run_on"] = "all-nodes" if "all" in assoc else "one-node"
    t = s.get("start_time")
    if str(s.get("enabled", "")).lower() == "false":
        spec["unresolved"].append("The Pega job scheduler is disabled (enabled=false): confirm it should be migrated.")
    if "multiple" in mode:
        spec["unresolved"].append("Multiple-times-a-day run times are not mapped: read them from schedule_pattern or the rule form.")
        a["kind"] = "multi-daily"
    elif "daily" in mode:
        n = str(pat.get("pyDailyInterval", "1"))
        if n in ("1", ""):
            a["kind"] = "daily"
        else:
            a["kind"], a["every"] = "interval", "%sd" % n
        if t:
            a["time"] = t
    elif "week" in mode:
        a["kind"] = "weekly"
        days = [d.upper()[:3] for d in ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
                if str(pat.get("py" + d, "")).lower() == "true"]
        if days:
            a["days"] = ",".join(days)
        else:
            spec["unresolved"].append("Selected weekdays not found in schedule_pattern: read them from the rule form.")
        if t:
            a["time"] = t
    elif "month" in mode:
        a["kind"] = "monthly"
        spec["unresolved"].append("Day of month not mapped: inspect schedule_pattern (pyMonthly*) and the rule form.")
        if t:
            a["time"] = t
    elif "year" in mode:
        a["kind"] = "yearly"
        spec["unresolved"].append("Month/day not mapped: inspect schedule_pattern (pyYearly*) and the rule form.")
        if t:
            a["time"] = t
    else:
        spec["unresolved"].append("Unrecognised recurrence mode '%s'." % mode)
    spec["args"] = {k: v for k, v in a.items() if v}
    return spec


def build_specs(cats):
    sched = [scheduler_spec(i["name"], i["summary"]) for i in cats.get("job_schedulers", [])]
    # REST method as declared by the data page that calls the connector (authoritative, unlike the inference)
    dp_method = {}
    for i in cats.get("data_pages", []):
        for src in i["summary"].get("sources", []):
            if src.get("method") and src.get("connector_name"):
                key = ((src.get("connector_class") or "").upper(), src["connector_name"].upper())
                dp_method.setdefault(key, set()).add(src["method"].upper())
    conns = []
    for i in cats.get("connectors", []):
        s = i["summary"]
        typ = (s.get("type") or "other").lower()
        typ = {"generativeai": "genai"}.get(typ, typ)
        auth = "none"
        if s.get("auth_profile") or str(s.get("use_authentication")).lower() == "true":
            auth = "oauth2" if "oauth" in (s.get("auth_profile") or "").lower() else "bearer"
        mc = s.get("methods_configured") or []
        declared = sorted(dp_method.get(((s.get("class") or "").upper(), i["name"].split(" ")[-1].upper()), ()))
        if declared:
            mc = declared + [m for m in mc if m not in declared]
        spec = {"type": typ, "name": i["name"].split(" ")[-1], "url": s.get("url") or "TODO-url", "auth": auth,
                "method": mc[0] if mc else "GET"}
        if s.get("timeout_ms"):
            try:
                spec["timeout_seconds"] = max(1, int(s["timeout_ms"]) // 1000)
            except ValueError:
                pass
        if s.get("request_headers"):
            spec["headers"] = s["request_headers"]
        notes = []
        if s.get("request_parameters"):
            notes.append("query/request parameters mapped in Pega: %s" % ", ".join(s["request_parameters"]))
        if len(mc) > 1:
            notes.append("several methods carry configuration: %s; one task per method is needed" % ",".join(mc))
        if declared:
            notes.append("HTTP method %s taken from the data page that calls this connector" % ",".join(declared))
        elif not mc:
            notes.append("HTTP method not found in the rule: defaulted to GET, confirm on the rule form")
        notes.append("authentication type is not in the exported rule (profile %r is a separate data instance): confirm it"
                     % s.get("auth_profile"))
        spec["_source"] = {"pega_key": i["key"], "auth_profile": s.get("auth_profile"), "notes": notes}
        conns.append(spec)
    for i in cats.get("email_accounts", []):
        conns.append({"type": "email", "name": i["name"], "_source": {"pega_key": i["key"], "settings": i["summary"]}})
    svcs = []
    for i in cats.get("services", []):
        s = i["summary"]
        typ = (s.get("type") or "other").lower()
        notes = ["package authentication type: confirm on the service package"]
        methods = s.get("methods") or []
        if not methods:
            methods = ["POST"]
            notes.append("HTTP methods not found in the rule: defaulted to POST, confirm on the rule form")
        svcs.append({"type": typ, "name": i["name"].split(" ")[-1], "uri": "/" + (s.get("uri") or "").lstrip("/"),
                     "package": s.get("package"), "auth": "none", "methods": methods, "activity": s.get("activity"),
                     "_source": {"pega_key": i["key"], "notes": notes}})
    access = {"accessGroups": [], "roles": []}
    for i in cats.get("access_groups", []):
        s = i["summary"]
        grp = {"name": i["name"], "roles": s.get("roles", []), "workGroups": []}
        if s.get("roles_note"):
            grp["rolesNote"] = s["roles_note"]
        if s.get("managed_role"):
            grp["managedRole"] = s["managed_role"]
        access["accessGroups"].append(grp)
    for i in cats.get("access_roles", []):
        access["roles"].append({"name": i["name"]})
    return {"schedulers.json": sched, "connectors.json": conns, "services.json": svcs, "access.json": access}


# --------------------------------------------------------------------------------------
# 5. Driver
# --------------------------------------------------------------------------------------
def sv(rec, name):
    v = rec.find(name)
    return v if isinstance(v, str) else ""


def run(path, scope, mask, debug_class=None, own=None):
    cats = defaultdict(list)
    deferred = []  # activities, resolved after every record is read
    report = {"decoder": "extract_pega_rap.Record (strict structural verification)", "files": {}, "failures": [],
              "warnings": [], "contents_check": {}}
    selected = decoded = 0
    found = False
    for jar_name, zf in iter_rules_jars(path):
        bins = sorted(n for n in zf.namelist() if re.fullmatch(r"instances_\d+\.bin", n))
        if not bins:
            continue
        found = True
        expected = read_contents(zf)
        seen = set()
        for b in bins:
            d = zf.read(b)
            info = report["files"].setdefault(b, {"records": 0, "decoded": 0, "failed": 0})
            try:
                recs = list(epr.iter_records(d))
            except epr.FormatError as e:
                report["failures"].append({"file": b, "error": "file framing: %s" % e})
                info["failed"] += 1
                continue
            info["records"] = len(recs)
            for recno, (rs, rlen) in enumerate(recs):
                try:
                    rec = epr.Record(d, rs, rlen, b, recno)
                except epr.FormatError as e:
                    info["failed"] += 1
                    report["failures"].append({"file": b, "record": recno, "error": str(e)})
                    continue
                info["decoded"] += 1
                decoded += 1
                cls = sv(rec, "pxObjClass")
                key = sv(rec, "pzInsKey") or sv(rec, "pxInsName")
                seen.add((b, key))
                if cls.lower().startswith("history-"):
                    continue
                cat = category_of(cls)
                if debug_class:
                    if cls.upper() != debug_class.upper():
                        continue
                elif cat is None:
                    continue
                rs_name = expected.get((b, key), "") or sv(rec, "pyRuleSet") or sv(rec, "pyRuleSetName")
                if scope is not None and rs_name not in scope:
                    continue
                if own and cat == "workbaskets" and rs_name not in own:
                    continue  # framework workbaskets are noise unless asked for with --rulesets
                P = nodes_to_json(rec.root, rec.S, mask)
                summ = summarize(cat, cls, P) if cat else {}
                if cat == "integration_activities" and not debug_class:
                    # decided after all records are read: a call to an e-mail-sending activity defined elsewhere in
                    # the archive is only recognisable once every activity has been seen
                    deferred.append((key, cls, rs_name, P))
                    continue
                if cat in INVOCATION_ONLY and not summ and not debug_class:
                    continue  # a data page that calls no integration
                selected += 1
                name = key.split(" ", 1)[1] if " " in key else key
                name = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", name)
                if mask:
                    key, name = _mask(key), _mask(name)
                    summ = _mask(summ)
                cats[cat or "other"].append({"key": key, "class": cls.upper(), "name": name, "ruleset": rs_name,
                                             "summary": summ, "properties": P})
        missing = sorted(set(expected) - seen)
        extra = sorted(seen - set(expected))
        report["contents_check"][jar_name] = {"expected": len(expected), "decoded_keys": len(seen),
                                              "missing": len(missing), "extra": len(extra),
                                              "missing_examples": [list(x) for x in missing[:3]]}
    if not found:
        return None, report
    # Activities: e-mail senders defined in this archive (by behaviour) extend the out-of-the-box list.
    senders = set(EMAIL_ACTIVITIES) | {re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", k).split(" ")[-1].upper()
                                      for k, _, _, P in deferred if _email_signals(P)}
    for key, cls, rs_name, P in deferred:
        # every activity's own steps (normalised) for activity_py.py / the Java generator; the properties stay out
        aname = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", key.split(" ", 1)[1] if " " in key else key).split(" ")[-1]
        logic = activity_steps.normalize(P, aname)
        logic["class"] = logic.get("class") or cls
        cats["activity_logic"].append({"key": _mask(key) if mask else key, "class": cls.upper(), "name": aname,
                                       "ruleset": rs_name, "summary": _mask(logic) if mask else logic})
        calls, sig = _integration_calls(P, senders), _email_signals(P)
        if not calls and not sig:
            continue
        summ = {"class": P.get("pyClassName"), "calls": calls}
        if sig:
            summ["email_sender"] = sig
        selected += 1
        name = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", key.split(" ", 1)[1] if " " in key else key)
        if mask:
            key, name, summ = _mask(key), _mask(name), _mask(summ)
        cats["integration_activities"].append({"key": key, "class": cls.upper(), "name": name, "ruleset": rs_name,
                                               "summary": summ, "properties": P})
    report["totals"] = {"records_decoded": decoded, "selected_records": selected,
                        "failed": sum(f["failed"] for f in report["files"].values()),
                        "per_category": {k: len(v) for k, v in sorted(cats.items())}}
    return cats, report


def _default_scope(path):
    """(scope, own_rulesets) from the application record's pyRuleSetList; (None, None) = all."""
    try:
        for _, zf in iter_rules_jars(path):
            for m in zf.namelist():
                if m.startswith("META-INF/applications/") and m.endswith(".json"):
                    a = json.loads(zf.read(m).decode("utf-8", "replace"))
                    scope = {x.split(":")[0] for x in a.get("pyRuleSetList", []) if x}
                    own = {a.get("pyRuleSet"), (a.get("pyRuleSet") or "") + "Int"}
                    if scope:
                        return scope, own
    except (zipfile.BadZipFile, ValueError, KeyError):
        pass
    return None, None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="RAP .zip, *_rules.jar, or extracted folder")
    ap.add_argument("--out-dir", required=True, help="output directory (created if missing)")
    ap.add_argument("--rulesets", default=None,
                    help="'all' or comma list. Default: every ruleset of the archive's application record "
                         "(framework workbaskets excluded); falls back to all")
    ap.add_argument("--mask-emails", action="store_true", help="mask e-mail addresses in outputs (a***@host)")
    ap.add_argument("--strict", action="store_true", help="exit 4 if any record fails to decode")
    ap.add_argument("--debug-class", help="decode every record of this Pega class (e.g. Rule-Connect-REST)")
    args = ap.parse_args(argv)
    if not os.path.exists(args.input):
        eprint("error: input not found: %s" % args.input)
        return 2

    scope, own = None, None
    if args.rulesets and args.rulesets != "all":
        scope = {s.strip() for s in args.rulesets.split(",") if s.strip()}
    elif not args.rulesets:
        scope, own = _default_scope(args.input)
    try:
        cats, report = run(args.input, scope, args.mask_emails, args.debug_class, own)
    except zipfile.BadZipFile:
        eprint("error: not a valid zip/jar. Pass the RAP .zip, a *_rules.jar, or an extracted folder.")
        return 2
    if cats is None:
        eprint("error: no rules jar with instances_*.bin found. Is this a Pega RAP export?")
        return 3

    os.makedirs(os.path.join(args.out_dir, "specs"), exist_ok=True)
    out = {"schema": "pega-integration-extract/2", "scope_rulesets": sorted(scope) if scope else "all",
           "categories": {k: v for k, v in sorted(cats.items())}}
    with open(os.path.join(args.out_dir, "integration-extract.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    details = {}
    for items in cats.values():
        for it in items:
            if it["summary"]:
                details["%s %s" % (it["class"], it["name"])] = it["summary"]
    with open(os.path.join(args.out_dir, "details.json"), "w", encoding="utf-8") as f:
        json.dump(details, f, indent=2, ensure_ascii=False)
    for fn, content in build_specs(cats).items():
        with open(os.path.join(args.out_dir, "specs", fn), "w", encoding="utf-8") as f:
            json.dump(content, f, indent=2, ensure_ascii=False)
    with open(os.path.join(args.out_dir, "parse-report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    t = report["totals"]
    eprint("decoded %d records (%d failed); selected %d: %s" % (
        t["records_decoded"], t["failed"], t["selected_records"],
        ", ".join("%s=%d" % kv for kv in t["per_category"].items())))
    bad = {j: c for j, c in report["contents_check"].items() if c["missing"] or c["extra"]}
    if bad and not t["failed"]:  # with decode failures the missing keys are a consequence, not a second problem
        eprint("error: decoded records disagree with contents.txt (see parse-report.json): %s" % json.dumps(bad)[:300])
        return 5
    if t["failed"]:
        eprint("warning: %d record(s) failed to decode (their keys are therefore missing from the contents.txt check); "
               "see parse-report.json" % t["failed"])
    for w in report["warnings"]:
        eprint("warning: " + w)
    return 4 if (args.strict and t["failed"]) else 0


if __name__ == "__main__":
    sys.exit(main())
