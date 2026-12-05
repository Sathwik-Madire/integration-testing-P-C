#!/usr/bin/env python3
"""service_email_spec.py - normalise every Pega Service-Email rule of a parsed archive, with its listener and email account (deterministic).

Reads integration-extract.json (parser_integration.py: categories services, listeners, email_accounts, service_packages) and writes
service-email-spec.json: one entry per Rule-Service-Email with
  request.headers   the Request tab's message header rows (To, CC, From, Subject, Date, Thread-Topic and the sender display name),
                    each with the clipboard key it maps to and the Camunda variable it becomes
  request.body      the message data row: clipboard key, variable, and the 'Handle HTML content' option as stored
  responses[]       the Response tab's conditions in their stored order: condition key (the name of a when rule), type, message type
                    (text / none), and where the reply's subject and body come from (stream rule names: not in a RAP)
  listener          the Email Listener that routes mail to this rule (matched by service package, class and method): folder, latency,
                    maximum messages, maximum processing time, threads, keep messages on server, blocked
  account           its Email Account (receive: IMAP/POP3 host, port, SSL, user; send: SMTP host, port, user; address)
  activity          the service activity and its constant parameters
  unresolved/notes  what the archive does not contain or does not say - never guessed
Names: variable = the clipboard key without a leading '.', '.' -> '_' (.pyInboundEmail.pySubject -> pyInboundEmail_pySubject).

Usage: service_email_spec.py EXTRACT.json --out service-email-spec.json [--service NAME]
Exit codes: 0 ok | 2 bad input | 3 no Service-Email rule in the extract
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

PLACEHOLDER = {"pyTempPlaceHolder"}
# header name stored in the rule -> the field of the received mail it carries (Request tab, help v7.3.1: To, CC, From, Subject,
# Date, Thread-Topic; the export also names the sender's display name SenderName)
HEADER_SOURCES = {"to": "to", "cc": "cc", "from": "from", "subject": "subject", "date": "date", "thread-topic": "threadTopic",
                  "threadtopic": "threadTopic", "sendername": "fromName", "displayname": "fromName"}


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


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


def condition_kind(ctype):
    t = str(ctype or "").lower()
    if t == "when":
        return "when"
    if t in ("", "default"):
        return "default"
    for k in ("mapping", "security", "service"):
        if k in t:
            return k + "_error"
    return "other"


def map_service(item, cats):
    P, notes, unresolved = item.get("properties") or {}, [], []
    package, klass, method = P.get("pyCusPackage"), P.get("pyCusClass"), P.get("pyCusMethod")
    name = re.sub(r"[0-9a-f]{32}$", "", P.get("pyRuleName") or item["name"].split(" ")[-1])
    headers = []
    for h in P.get("pyRequestHeaders") or []:
        if not real(h):
            continue
        key = str(h.get("pyParameterName") or "")
        src = HEADER_SOURCES.get(key.lower().replace(" ", ""))
        if not src:
            unresolved.append("request header %r is not a header the Request tab documents (To, CC, From, Subject, Date, Thread-Topic): "
                              "custom headers are not generated" % key)
            continue
        headers.append({"name": key, "source": src, "map_to": h.get("pyMapTo"), "map_to_key": h.get("pyMapToKey"),
                        "variable": variable_of(h.get("pyMapToKey")) or ident(key)})
    body = None
    for p in P.get("pyRequestParameters") or []:
        if real(p):
            body = {"description": p.get("pyDesc"), "map_to": p.get("pyMapTo"), "map_to_key": p.get("pyMapToKey"),
                    "variable": variable_of(p.get("pyMapToKey")) or "body", "html_handling_stored": p.get("pyProcessingTextHTML"),
                    "data_type": p.get("pyDataType")}
            break
    if body is None:
        unresolved.append("%s: the Request tab maps no message data (body): the body is still passed as variable 'body'" % name)
    elif body["html_handling_stored"] not in (None, ""):
        notes.append("'Handle HTML content' is stored as %r; Pega's labels are 'As HTML attachment', 'Inline - prefer text', 'Inline - prefer HTML' "
                     "and the mapping of the stored value to them is not documented: the generated default is prefer text, set "
                     "pega.email.html-handling to PREFER_HTML if the rule shows 'Inline - prefer HTML'" % body["html_handling_stored"])
    responses = []
    for c in P.get("pyResponseConditions") or []:
        if not isinstance(c, dict):
            continue
        kind = condition_kind(c.get("pyConditionType"))
        sub = next((h for h in c.get("pyResponseHeaders") or [] if str(h.get("pyParameterName", "")).lower() == "subject"), {})
        bodyrow = next(iter(c.get("pyResponseParameters") or []), {})
        mtype = str(c.get("pyResponseType") or "text").lower()
        responses.append({"kind": kind, "type_stored": c.get("pyConditionType"), "condition_key": c.get("pyConditionKey"),
                          "variable": ident(c.get("pyConditionKey")) if c.get("pyConditionKey") else None,
                          "message_type": "none" if mtype == "none" else "text",
                          "subject_source": {"map_from": sub.get("pyMapFrom"), "key": sub.get("pyMapFromKey")},
                          "body_source": {"map_from": bodyrow.get("pyMapFrom"), "key": bodyrow.get("pyMapFromKey")}})
        if kind == "other":
            unresolved.append("%s: response condition type %r is not understood: not generated" % (name, c.get("pyConditionType")))
        if kind == "when":
            unresolved.append("%s: the logic of when rule %r is application logic: the activity (worker) must return a boolean variable %r"
                              % (name, c.get("pyConditionKey"), ident(c.get("pyConditionKey"))))
        for src in (sub, bodyrow):
            if src.get("pyMapFrom") in ("HTML Stream", "XML Stream", "HTML Frame"):
                unresolved.append("%s: the reply text comes from the %s rule %r, which a RAP export does not contain: supply it as "
                                  "pega.email.responses.%s.subject/body or as variables replySubject / replyBody"
                                  % (name, src["pyMapFrom"], src.get("pyMapFromKey"), c.get("pyConditionKey") or kind))
    if not any(r["kind"] in ("default", "when") for r in responses):
        notes.append("%s: no response condition produces a reply: nothing is sent back" % name)
    activity = P.get("pyServiceActivity")
    if not activity:
        unresolved.append("%s: no service activity" % name)
    else:
        unresolved.append("%s: the activity %r is application logic and is not in the archive: implement it (worker)" % (name, activity))
    # listener and account
    lst = next((l for l in cats.get("listeners", []) if (l.get("properties") or {}).get("pyServicePackage") == package
                and (l.get("properties") or {}).get("pyServiceClass") == klass and (l.get("properties") or {}).get("pyMethod") == method), None)
    listener, account = None, None
    if lst is None:
        unresolved.append("%s: no Email Listener of the archive routes to package %s / class %s / method %s: mailbox settings unknown"
                          % (name, package, klass, method))
    else:
        L = lst["properties"]
        listener = {"name": L.get("pyListenerName"), "account_name": L.get("pyAccountName"), "folder": L.get("pyFolderName") or "INBOX",
                    "latency_seconds": int(L["pyLatency"]) if str(L.get("pyLatency", "")).isdigit() else None,
                    "max_messages": int(L["pyMaxMessage"]) if str(L.get("pyMaxMessage", "")).isdigit() else None,
                    "max_processing_seconds": int(L["pyMaxProcessingTime"]) if str(L.get("pyMaxProcessingTime", "")).isdigit() else None,
                    "threads": int(L["pyConcurrentThreads"]) if str(L.get("pyConcurrentThreads", "")).isdigit() else 1,
                    "format": L.get("pyFormat"), "keep_messages": str(L.get("pyKeepMessagesOnServer")).lower() == "true",
                    "blocked": str(L.get("pyBlocked")).lower() == "true", "startup": L.get("pyStartupOption"),
                    "process_dsn": str(L.get("pyProcessDSN")).lower() == "true", "ssl_protocol": L.get("pySSLProtocolVersion"),
                    "login_id": L.get("pyEmailListenerLoginID")}
        if listener["blocked"]:
            notes.append("the listener is Blocked in Pega: the generated poller is disabled (pega.email.enabled=false)")
        if listener["process_dsn"]:
            unresolved.append("%s: the listener processes Delivery Status Notifications: DSN data mapping is not generated" % name)
        if listener["login_id"]:
            notes.append("Pega runs the service as operator %r (requestor login): the worker needs its own authorizations in Camunda" % listener["login_id"])
        acc = next((a for a in cats.get("email_accounts", []) if str((a.get("summary") or {}).get("account_name", "")).lower()
                    == str(listener["account_name"]).lower()), None)
        if acc is None:
            unresolved.append("%s: Email Account %r is not in the archive: host, port and address unknown" % (name, listener["account_name"]))
        else:
            s = acc["summary"]
            account = {"name": s.get("account_name"), "address": s.get("address"), "receive": s.get("receive") or {}, "send": s.get("send") or {},
                       "provider": s.get("provider")}
            if not account["receive"].get("host"):
                unresolved.append("%s: the Email Account has no receive (IMAP/POP3) settings" % name)
            if str((account["receive"] or {}).get("protocol", "imap")).lower() == "pop3":
                unresolved.append("%s: the account receives with POP3: the generated poller uses IMAP only" % name)
    notes.append("Not stated by the Pega help pages read: what happens to a message after it is processed, and how the reply is addressed. "
                 "Generated defaults: keep-messages=false -> the message is deleted, true -> marked read; the reply goes to the sender (From).")
    return {"name": name, "rule": item["key"], "package": package, "class": klass, "method": method,
            "primary_page_class": P.get("pyPrimaryPageClass"), "primary_page_name": P.get("pyPrimaryPageName"),
            "execution_mode": P.get("pyExecutionMode") or "sync", "activity": activity,
            "activity_params": {k: v for k, v in (P.get("pyServiceActivityParams") or {}).items() if k not in PLACEHOLDER},
            "activity_class": P.get("pyPrimaryPageClass"),
            "request": {"headers": headers, "body": body}, "responses": responses, "listener": listener, "account": account,
            "notes": notes, "unresolved": unresolved}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out", required=True)
    ap.add_argument("--service")
    a = ap.parse_args(argv)
    try:
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    items = [i for i in cats.get("services", []) if str(i.get("class")).upper() == "RULE-SERVICE-EMAIL"]
    svcs = [map_service(i, cats) for i in sorted(items, key=lambda x: x["key"])]
    if a.service:
        svcs = [s for s in svcs if s["name"].lower() == a.service.lower()]
    if not svcs:
        print("no Rule-Service-Email%s in %s" % (" named " + a.service if a.service else "", a.extract), file=sys.stderr)
        return 3
    json.dump({"schema": "pega-service-email-spec/1", "source": a.extract, "services": svcs}, open(a.out, "w", encoding="utf-8"),
              indent=2, ensure_ascii=False)
    print("wrote %d Service-Email spec(s): %s" % (len(svcs), ", ".join(s["name"] for s in svcs)), file=sys.stderr)
    for s in svcs:
        for u in s["unresolved"]:
            print("unresolved: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
