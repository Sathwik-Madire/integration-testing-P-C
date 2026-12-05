#!/usr/bin/env python3
"""notify_c8_map.py - Pega notifications (e-mail channel) -> Camunda 8.9 delivery processes (deterministic).

Input: integration-extract.json from pega_zip_parser.py, plus optional --supplement files for what a RAP never
contains. Output (--out-dir):
  PegaSendNotification_<ACCOUNT>.bpmn    shared delivery process (one per sender account), see notify_c8_bpmn.py
  PegaNotificationDigest_<ACCOUNT>.bpmn  daily / weekly digest collector for that account
  PegaNotificationPreference.dmn         operators' e-mail preferences in Pega's precedence (notify_c8_dmn.py)
  PegaOperatorEmail.dmn                  operator id -> e-mail address
  PegaNotify_<NAME>.bpmn                 per notification: the call activity a migrated flow uses (in a wrapper)
  notification-mapping.json              per notification: Pega field -> Camunda value, unresolved, notes

Pega behaviour reproduced (e-mail channel):
  subject (pyNotificationSubject) and body (the e-mail channel's correspondence rule, fragments and JSP translated
  as for e-mail connectors); sender (Pega's standard lookup: Notify account named after the work class group, else
  Default.Notify); recipients (operator ids -> pyEmailAddress, or e-mail addresses = Pega "Email ID" recipients, to
  which Pega applies no user preference); preference per recipient (Receive notifications off > case instance >
  case type > notification > the rule's default; users' choices only when the rule lets users change them);
  INSTANT -> one e-mail now; DAILY / WEEKLY -> one digest per recipient at the digest time, re-checking the preference
  at that time; DISABLE -> no e-mail.

What a RAP does not contain, and how to supply it (--supplement, JSON; never guessed):
  "notification_recipients": {"<notification>": "<FEEL list of e-mail addresses / operator ids>"}
        (Pega sets recipients on the Send Notification step / pxNotify call; else the caller fills <name>Recipients)
  "notification_preferences": [{"operator", "receive_notifications": false} |
                               {"operator", "notification", "case_type"?, "case_id"?, "email": INSTANT|DAILY|WEEKLY|DISABLE}]
        (stored in the Pega database; an empty list states that no operator changed anything)
  "notification_digest": {"DAILY": {"time": "HH:MM:SS", "zone": "<IANA zone>", "subject": "..."},
                          "WEEKLY": {"day": "Monday", "time": ..., "zone": ..., "subject": ...},
                          "header_html": "...", "item_html": "...{subject}...{body}...", "footer_html": "..."}
        (Pega's digest job scheduler and pyDailyEmailDigest / pyWeeklyEmailDigest templates are platform rules)
  "operators": [{"id", "email"}]; plus "email_accounts" / "correspondence" as for map_connectors.py
        (a supplied correspondence body replaces an archive rule whose body is empty).

Usage: notify_c8_map.py EXTRACT --out-dir DIR [--supplement FILE ...] [--camunda 8.9] [--camunda-api-auth none|basic]
Exit codes: 0 ok | 2 bad input | 3 --strict and a notification is incomplete.
Standard library only. Python 3.9+. Secret values are never read or written: secrets are referenced by name.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I removes the script dir from sys.path

from connector_map_common import DEFAULT_CATALOG, MapContext, camel, feel_str, secret, secret_name, short_name  # noqa: E402
from connector_map_email import body, connection, sender_lookup  # noqa: E402
from map_connectors import load_supplement, merge_supplements  # noqa: E402
try:
    import connector_match  # noqa: E402
except ImportError:
    connector_match = None
import notify_c8_bpmn as nb  # noqa: E402
import notify_c8_dmn as nd  # noqa: E402

VERSIONS = ("8.9",)
DAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def account_id(name):
    return re.sub(r"[^A-Za-z0-9]+", "_", str(name)).strip("_").upper() or "DEFAULT"


def read_extras(paths):
    """Notification keys of the supplement files (the rule kinds go through load_supplement)."""
    out = {"notification_recipients": {}, "operators": {}, "sources": []}
    for p in paths:
        with open(p, encoding="utf-8") as f:
            data = json.load(f)
        src = os.path.basename(p)
        for k, v in (data.get("notification_recipients") or {}).items():
            out["notification_recipients"][k.upper()] = (v, src)
        if "notification_preferences" in data:
            out.setdefault("notification_preferences", ([], src))[0].extend(data["notification_preferences"])
        if "notification_digest" in data:
            out["notification_digest"] = (data["notification_digest"], src)
        for o in data.get("operators", []):
            out["operators"][str(o["id"]).upper()] = o.get("email")
        out["sources"].append(src)
    return out


def check_digest(cfg):
    """Validated {"DAILY": {...}, "WEEKLY": {...}} schedule + layout; ValueError for unusable values."""
    sched, layouts = {}, {"ITEM": {k: cfg.get(k) for k in ("header_html", "item_html", "footer_html") if cfg.get(k)}}
    for f in ("DAILY", "WEEKLY"):
        s = cfg.get(f) or cfg.get(f.lower())
        if not s:
            continue
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d:[0-5]\d", str(s.get("time", ""))):
            raise ValueError("notification_digest %s.time must be HH:MM:SS" % f)
        if not re.fullmatch(r"[A-Za-z]+(?:[/_+-][A-Za-z0-9_+-]+)*", str(s.get("zone", ""))):
            raise ValueError("notification_digest %s.zone must be an IANA zone id" % f)
        if f == "WEEKLY" and str(s.get("day", "")).capitalize() not in DAYS:
            raise ValueError("notification_digest WEEKLY.day must be one of %s" % ", ".join(DAYS))
        sched[f] = {"time": s["time"], "zone": s["zone"], "day": str(s.get("day", "")).capitalize()}
        layouts[f] = {"subject": s.get("subject")}
    return sched, layouts


def map_notifications(cats, catalog, extras, version="8.9", api_auth="none"):
    matcher = connector_match.load(version) if connector_match is not None else None
    ctx = MapContext(cats, catalog, version, matcher)
    sched, layouts, dsrc = {}, {"ITEM": {}}, None
    if "notification_digest" in extras:
        sched, layouts = check_digest(extras["notification_digest"][0])
        dsrc = extras["notification_digest"][1]
    prefs_given = "notification_preferences" in extras
    rows = nd.preference_rows(extras["notification_preferences"][0]) if prefs_given else []
    operators = {}
    for o in cats.get("operators", []):  # Data-Admin-Operator-ID: key = operator id, pyEmailAddress
        if (o.get("summary") or {}).get("email"):
            operators[o["name"].split(" ")[-1].upper()] = o["summary"]["email"]
    operators.update({k: v for k, v in extras["operators"].items() if v})

    items, accounts = [], {}
    for n in sorted(cats.get("notifications", []), key=lambda x: x["key"]):
        s = n.get("summary") or {}
        em = (s.get("channels") or {}).get("Email") or {}
        if str(em.get("pyEnableChannel")).lower() != "true":
            continue
        name, cls = short_name(n), n["name"].split(" ")[0]
        it = {"pega": ctx.pega_ref(n), "complete": True, "fields": [], "unresolved": [], "notes": [], "secrets": []}

        def unres(msg, it=it):
            it["unresolved"].append(msg)
            it["complete"] = False

        def field(pf, pv, cf, cv, rule, it=it):
            it["fields"].append({"pega": pf, "pega_value": pv, "camunda": cf, "camunda_value": cv, "rule": rule})

        # sender
        key, acct = sender_lookup(ctx, cls)
        acc = account_id((acct or {}).get("summary", {}).get("account_name") or key or "Default")
        accounts.setdefault(acc, (key, acct))
        if acct:
            field("sender account (Pega standard lookup)", acct["summary"].get("account_name") or key,
                  "PegaSendNotification_" + acc, acct["summary"].get("address"), "Notify account of the class group, "
                  "else Default.Notify")
            if acct.get("supplement"):
                it["notes"].append("Sender account %r comes from supplement %s." % (key, acct["supplement"]))
            it["notes"].append("Pega's standard sender lookup chose account %r; confirm your notifications use it."
                               % (acct["summary"].get("account_name") or key))
        else:
            unres("sender: Pega's standard lookup (Notify account named after the work class group, else Default.Notify) "
                  "finds no account in the archive: supply it with --supplement (email_accounts, name 'Default')")
        # subject / body
        subj = s.get("subject")
        subject = "=" + feel_str(subj) if subj else None
        if subj:
            field("pyNotificationSubject", subj, "subject", subject, "literal")
        else:
            unres("subject: the rule has no pyNotificationSubject")
        if em.get("pySubject") and em["pySubject"] != subj:
            it["notes"].append("The e-mail channel also names subject field value %r; the subject used is the rule's "
                               "pyNotificationSubject: compare them." % em["pySubject"])
        tmp, t = ctx.new_item(ctx.pega_ref(n), "email", "partial", "tmp", "tmp_" + name)
        html = None
        if em.get("pyCorrespondence"):
            body(ctx, tmp, t, em["pyCorrespondence"])
            html = dict(t.inputs).get("data.smtpAction.htmlBody")
            for x in tmp["unresolved"]:
                unres(x)
            it["notes"] += tmp["notes"]
            it["fields"] += [dict(f, camunda="htmlBody") for f in tmp["fields"]]
        else:
            unres("body: the e-mail channel names no correspondence rule")
        # recipients
        rexpr, rsrc = extras["notification_recipients"].get(name.upper(), (None, None))
        if rexpr:
            rexpr = rexpr if str(rexpr).startswith("=") else "=" + str(rexpr)
            field("recipients (supplement %s)" % rsrc, None, "recipients", rexpr, "as supplied")
        else:
            rexpr = "=" + camel(name) + "Recipients"
            unres("recipients: Pega sets them on the Send Notification step / pxNotify call, which is not in the "
                  "archive for this rule: fill process variable %s (e-mail addresses and/or operator ids) where the "
                  "notification is sent, or give the expression in --supplement notification_recipients" % rexpr[1:])
        # preference
        default = nd.normalize_frequency(em.get("default_frequency"))
        can_change = str(s.get("show_in_user_preference")).lower() == "true"
        if default:
            field("Email.pyDefaultUserPreference.pyFrequency", em.get("default_frequency"), "defaultFrequency",
                  default, "Pega default e-mail preference")
        else:
            unres("default e-mail preference (pyDefaultUserPreference.pyFrequency) not in the rule")
        field("pyShowInUserPreference", s.get("show_in_user_preference"), "userCanChange",
              "=true" if can_change else "=false", "users may override the default")
        if prefs_given:
            it["notes"].append("Operators' saved preferences from supplement %s (%d rule(s) in PegaNotificationPreference)."
                               % (extras["notification_preferences"][1], len(rows)))
        else:
            unres("operators' saved e-mail preferences (Receive notifications switch%s) are stored in the Pega "
                  "database, not in the archive: export them into --supplement notification_preferences (an empty "
                  "list states that nobody changed anything)" % (" and per-notification choices" if can_change else ""))
        mine = [r for r in rows if r[1] is None or str(r[1]).upper() == name.upper()]
        needs = set()
        if default in ("DAILY", "WEEKLY"):
            needs.add(default)
        if can_change:
            needs |= ({"DAILY", "WEEKLY"} if not prefs_given else {r[4] for r in mine if r[4] in ("DAILY", "WEEKLY")})
        for f in sorted(needs):
            if f not in sched:
                unres("%s digest: Pega sends it from a platform job scheduler (time and zone not in the archive): "
                      "give notification_digest.%s {time, zone%s} in --supplement" % (f, f, ", day" if f == "WEEKLY" else ""))
            if not (layouts.get(f) or {}).get("subject"):
                unres("%s digest layout: Pega formats it with py%sEmailDigest (a platform rule, not in the archive): "
                      "give notification_digest.%s.subject (and header_html / item_html / footer_html)"
                      % (f, "Daily" if f == "DAILY" else "Weekly", f))
        if needs and dsrc:
            it["notes"].append("Digest schedule and layout from supplement %s." % dsrc)
        if connector_match is not None:
            chan_rows = connector_match.channel_support(ctx.matcher, s.get("channels"))
            if chan_rows:
                it["channel_support"] = chan_rows
                it["notes"].extend(connector_match.channel_note(chan_rows))
        else:
            others = [k for k in (s.get("channels") or {}) if k != "Email"]
            if others:
                it["notes"].append("Channels %s (portal gadget / mobile push) are not e-mail and have no Camunda "
                                   "equivalent." % ", ".join(others))
        it["notes"].append("caseId: the call activity passes process variable caseId (Pega case instance id) for "
                           "case-instance preferences; set it in the calling process.")
        inputs = [("notificationName", "=" + feel_str(name)), ("recipients", rexpr),
                  ("subject", subject or "=null"), ("htmlBody", html or "=null"),
                  ("defaultFrequency", "=" + feel_str(default) if default else "=null"),
                  ("userCanChange", "=true" if can_change else "=false"), ("caseType", "=" + feel_str(cls)),
                  ("caseId", "=caseId")]
        it.update({"name": name, "account": acc, "send_process": "PegaSendNotification_" + acc,
                   "call_inputs": inputs, "default_frequency": default, "user_can_change": can_change})
        items.append(it)

    outputs = {}
    for acc, (key, acct) in sorted(accounts.items()):
        pref = {"class": "RULE-NOTIFICATION (delivery)", "name": acc, "key": acc, "ruleset": None}
        ie, te = ctx.new_item(pref, "email", "one_to_one", "Send e-mail", "Email_Instant_" + acc)
        connection(ctx, ie, te, acct, key or "Default")
        for b, v in (("data.smtpAction.to", "=target.email"), ("data.smtpAction.subject", "=subject"),
                     ("data.smtpAction.contentType", "HTML"), ("data.smtpAction.htmlBody", "=htmlBody")):
            te.inp(b, v)
        te.headers["retryBackoff"] = "PT30S"
        ctx.finish(ie, te)
        dexp = nb.digest_expressions(sched, layouts)
        idg, tdg = ctx.new_item(pref, "email", "one_to_one", "Send digest", "Email_Digest_" + acc)
        connection(ctx, idg, tdg, acct, key or "Default")
        for b, v in (("data.smtpAction.to", "=digestEmail"), ("data.smtpAction.subject", dexp["subject"]),
                     ("data.smtpAction.contentType", "HTML"), ("data.smtpAction.htmlBody", dexp["body"])):
            tdg.inp(b, v)
        tdg.headers["retryBackoff"] = "PT30S"
        ctx.finish(idg, tdg)
        ip, tp = ctx.new_item(pref, "rest", "one_to_one", "Queue for digest", "Queue_Digest_" + acc)
        msg = nb.MESSAGE % acc
        dkey = 'upper case(target.email) + "|" + target.frequency'
        tp.inp("method", "POST")
        tp.inp("url", "{{secrets.CAMUNDA_API_URL}}/v2/messages/publication")
        tp.inp("headers", '={"Content-Type": "application/json"}')
        tp.inp("body", '={name: "%s", correlationKey: %s, timeToLive: 3600000, variables: {digestKey: %s, '
               'digestEmail: target.email, digestFrequency: target.frequency, digestOperator: who.operator, '
               'queuedItem: {notificationName: notificationName, subject: subject, htmlBody: htmlBody, '
               'caseType: caseType, caseId: caseId, userCanChange: userCanChange, defaultFrequency: defaultFrequency, '
               'queuedAt: string(now())}}}' % (msg, dkey, dkey))
        tp.inp("authentication.type", "basic" if api_auth == "basic" else "noAuth")
        if api_auth == "basic":
            tp.inp("authentication.username", secret("CAMUNDA_API", "USERNAME"))
            tp.inp("authentication.password", secret("CAMUNDA_API", "PASSWORD"))
        tp.headers["retryBackoff"] = "PT30S"
        ctx.finish(ip, tp)
        bad = [x for i in (ie, idg, ip) for x in i.get("template_check", [])
               if "smtpHost" not in x and "smtpFrom" not in x]  # host / sender missing = account unresolved
        if bad:
            raise ValueError("generated delivery tasks fail the element template check: %s" % "; ".join(bad))
        outputs["PegaSendNotification_%s.bpmn" % acc] = nb.send_process(acc, ie["_task"].element(),
                                                                       tp.element(), version)[1]
        outputs["PegaNotificationDigest_%s.bpmn" % acc] = nb.digest_process(acc, idg["_task"].element(), sched,
                                                                           layouts, version)[1]
        secrets = sorted(set(ie["secrets"] + idg["secrets"] + ["CAMUNDA_API_URL"] +
                             ([secret_name("CAMUNDA_API", "USERNAME"), secret_name("CAMUNDA_API", "PASSWORD")]
                              if api_auth == "basic" else [])))
        for it in items:
            if it["account"] == acc:
                it["secrets"] = secrets
    outputs[nd.PREF_DECISION + ".dmn"] = nd.preference_dmn(rows)
    outputs[nd.EMAIL_DECISION + ".dmn"] = nd.operator_email_dmn(operators)
    for it in items:
        nid = re.sub(r"[^A-Za-z0-9_]", "_", it["name"])
        pid, xml, _ = nb.caller_process(nid, it["name"], it["send_process"], it["call_inputs"], version)
        outputs[pid + ".bpmn"] = xml
        it["caller_process"] = pid
        it["call_inputs"] = [{"target": t, "source": v} for t, v in it["call_inputs"]]
    return items, outputs


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract", help="integration-extract.json from pega_zip_parser.py")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--supplement", action="append", default=[], help="JSON with what the archive lacks (repeatable)")
    ap.add_argument("--camunda", default="8.9", choices=VERSIONS)
    ap.add_argument("--camunda-api-auth", default="none", choices=("none", "basic"),
                    help="authentication of the Orchestration Cluster REST API used to queue digest items")
    ap.add_argument("--catalog", default=DEFAULT_CATALOG)
    ap.add_argument("--strict", action="store_true", help="exit 3 when a notification is incomplete")
    a = ap.parse_args(argv)
    try:
        with open(a.extract, encoding="utf-8") as f:
            cats = json.load(f)["categories"]
        with open(a.catalog, encoding="utf-8") as f:
            catalog = json.load(f)
        cats, ignored = merge_supplements(cats, [load_supplement(p) for p in a.supplement])
        extras = read_extras(a.supplement)
        items, outputs = map_notifications(cats, catalog, extras, a.camunda, a.camunda_api_auth)
    except (OSError, ValueError, KeyError) as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    for x in ignored:
        print("supplement: %s" % x, file=sys.stderr)
    os.makedirs(a.out_dir, exist_ok=True)
    for fn, xml in sorted(outputs.items()):
        with open(os.path.join(a.out_dir, fn), "w", encoding="utf-8", newline="\n") as f:
            f.write(xml)
    with open(os.path.join(a.out_dir, "notification-mapping.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump({"camunda": a.camunda, "supplements": extras["sources"], "notifications": items,
                   "files": sorted(outputs)}, f, indent=1)
    done = sum(1 for i in items if i["complete"])
    print("mapped %d notification(s) for Camunda %s: complete %d/%d; files: %d"
          % (len(items), a.camunda, done, len(items), len(outputs)))
    for i in items:
        for u in i["unresolved"]:
            print("unresolved: %s: %s" % (i["name"], u), file=sys.stderr)
    return 3 if a.strict and done < len(items) else 0


if __name__ == "__main__":
    sys.exit(main())
