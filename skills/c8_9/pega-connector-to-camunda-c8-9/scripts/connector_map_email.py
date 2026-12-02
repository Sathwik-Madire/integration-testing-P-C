"""connector_map_email.py - Pega e-mail sending -> Camunda 8 Email connector (SMTP).

Template io.camunda.connectors.email.v1, job type io.camunda:email:1. One task per place that sends mail:

1. Activity steps calling SendSimpleEmail / CorrNew / ... (parser category integration_activities)   one_to_one
2. Rule-Notification with the e-mail channel enabled                                               partial
3. Data-EmailAccount that no exported step uses (connection settings only)                         one_to_one, incomplete

Pega field                                  -> Email connector input
  Data-EmailAccount send.protocol              protocol = smtp
  send.host / send.port                        data.smtpConfig.smtpHost / smtpPort
  send.port 465 / 25 / other                   data.smtpConfig.smtpCryptographicProtocol SSL / NONE / TLS
  send.user + password                         authentication.username/password -> {{secrets.EMAIL_<ACCOUNT>_*}}
  pyEmailAddress                               data.smtpAction.from
  step parameter To / CC / BCC / Subject       data.smtpAction.to / cc / bcc / subject (Param.X -> =X)
  CorrName -> correspondence pySourceStream    data.smtpAction.contentType=HTML + htmlBody (FEEL; <pega:reference> -> string(X))
  step parameter Message (no CorrName)         data.smtpAction.contentType=PLAIN + body
The receiving side of an account (IMAP/POP3 for an e-mail listener) is inbound: see pega-service-to-camunda-c8-9.
"""
import connector_match
from connector_map_jsp import template_to_feel
from connector_map_common import (camel, feel_str, inline_fragments, secret, secret_name, short_name,
                                  unquote, value_to_feel)


def map_emails(ctx):
    used = set()
    for a in ctx.cats.get("integration_activities", []):
        for call in a["summary"].get("calls", []):
            if call.get("kind") == "email":
                used.add(_send_step(ctx, a, call))
    for n in ctx.cats.get("notifications", []):
        used.add(_notification(ctx, n))
    for key, acct in sorted(ctx.accounts.items()):
        if key not in used:
            _account_only(ctx, key, acct)


def _send_step(ctx, a, call):
    p = call.get("params", {})
    acct = unquote(p.get("EmailAccount")) or "Default"
    corr = unquote(p.get("CorrName"))
    pega = {"class": "DATA-EMAILACCOUNT + " + a["class"], "key": a["key"], "ruleset": a["ruleset"],
            "name": "%s step %s -> %s(%s)" % (a["name"], call["step"], call["activity"], corr or "")}
    it, t = ctx.new_item(pega, "email", "one_to_one", "Send %s email" % (corr or call["activity"]),
                         "Email_%s_%s" % (corr or short_name(a), call["step"]))
    if not it["camunda"]:
        ctx.finish(it, t)
        return acct.upper()
    connection(ctx, it, t, ctx.accounts.get(acct.upper()), acct)
    refs = []
    for pk, binding in (("To", "data.smtpAction.to"), ("Subject", "data.smtpAction.subject"),
                        ("CC", "data.smtpAction.cc"), ("BCC", "data.smtpAction.bcc")):
        if p.get(pk):
            v, how = value_to_feel(p[pk])
            t.inp(binding, v)
            ctx.field(it, "step parameter " + pk, p[pk], binding, v, how)
            if how == "reference":
                refs.append(v[1:])
                ctx.need(it, v[1:], "text" if pk == "Subject" else "email")
    if refs:
        it["notes"].append("Provide process variables %s (Pega passed them as %s activity parameters)."
                           % (", ".join(refs), short_name(a)))
    if not p.get("To"):
        ctx.unresolved(it, t, "recipient (To) not set on the step")
    if corr:
        body(ctx, it, t, corr, a["summary"].get("class"))
    elif p.get("Message"):
        v, how = value_to_feel(p["Message"])
        t.inp("data.smtpAction.contentType", "PLAIN")
        t.inp("data.smtpAction.body", v)
        if how == "reference":
            ctx.need(it, v[1:])
        ctx.field(it, "step parameter Message", p["Message"], "data.smtpAction.body", v, how)
    else:
        ctx.unresolved(it, t, "no correspondence or message on the step")
    to_expr = dict(t.inputs).get("data.smtpAction.to")
    if str(p.get("SendDiscreteMails", "")).lower() == "true" and to_expr:
        # Pega sends one separate mail per recipient: a sequential multi-instance over the To list does the same
        coll = "=for r in split(%s, \"[,;]\") return trim(r)" % to_expr[1:]
        t.loop = (coll.replace('\\"', '"'), "recipient", True)
        t.inputs = [(k, "=recipient" if k == "data.smtpAction.to" else v) for k, v in t.inputs]
        ctx.field(it, "SendDiscreteMails", "true", "multiInstance (sequential) over To", t.loop[0],
                  "one mail per recipient, like Pega")
    it["invoked_by"] = ["activity %s step %s" % (a["name"], call["step"])]
    t.headers["retryBackoff"] = "PT30S"
    ctx.finish(it, t)
    return acct.upper()


def sender_lookup(ctx, work_class):
    """(account key, account item) by Pega's standard sender lookup: the Notify account named after the work item's
    class group, else Default.Notify. The class group is not in the archive, so every prefix of the class with 2+
    segments is tried (longest first), then DEFAULT. (None, None) when none is in the archive / supplements."""
    parts = str(work_class).upper().split("-")
    cands = ["-".join(parts[:k]) for k in range(len(parts), 1, -1)] + ["DEFAULT"]
    key = next((k for k in cands if k in ctx.accounts), None)
    return key, (ctx.accounts.get(key) if key else None)


def _notification(ctx, n):
    channels = n["summary"].get("channels") or {}
    em = channels.get("Email") or {}
    if str(em.get("pyEnableChannel")).lower() != "true":
        return
    it, t = ctx.new_item(ctx.pega_ref(n), "email", "partial", "Notify %s (email)" % short_name(n), "Notify_" + short_name(n))
    if not it["camunda"]:
        return ctx.finish(it, t)
    # Sender: the rule names no account. Pega's standard sender lookup (Work-.getEmailSenderInfo, Data-EmailAccount
    # help) takes the Notify account named after the work item's class group, else Default.Notify. The class group
    # is not in the archive, so every prefix of the rule's class (2+ segments, longest first) is tried, then Default.
    it["notes"].append("For Pega's full delivery behaviour (per-recipient preferences, daily / weekly digests, opt-out) "
                       "use notify_c8_9_map.py (Camunda 8.9): it generates the shared delivery and digest processes.")
    key, acct = sender_lookup(ctx, n["name"].split(" ")[0])
    connection(ctx, it, t, acct, key or "Default",
               why="sender: the notification rule names no e-mail account. Pega's standard lookup uses the Notify "
                   "account named after the work class group, else Default.Notify; neither is in the archive: supply "
                   "it with --supplement (name 'Default') or set SMTP host, port, sender and secrets")
    if acct:
        it["notes"].append("Sender account %r chosen by Pega's standard lookup (Notify account named after the work "
                           "class group, else Default.Notify); confirm it is the account your notifications use."
                           % acct["summary"].get("account_name", key))
    subj = n["summary"].get("subject")
    if subj:
        t.inp("data.smtpAction.subject", "=" + feel_str(subj))
        ctx.field(it, "pyNotificationSubject", subj, "data.smtpAction.subject", "=" + feel_str(subj), "literal")
    else:
        ctx.unresolved(it, t, "subject: the rule has no pyNotificationSubject")
    if em.get("pySubject") and em["pySubject"] != subj:
        it["notes"].append("The e-mail channel also names subject field value %r; the subject above is the rule's "
                           "pyNotificationSubject: compare them." % em["pySubject"])
    # Recipients are an input of the send (Send Notification step / pxNotify call), not of the rule: the task reads
    # them from a process variable that the caller must fill, like the request variable of a REST task.
    rvar = camel(short_name(n)) + "Recipients"
    t.inp("data.smtpAction.to", "=" + rvar)
    ctx.need(it, rvar, "email")
    ctx.field(it, "recipients (set by the caller)", None, "data.smtpAction.to", "=" + rvar,
              "process variable the caller fills")
    ctx.unresolved(it, t, "recipients: not stored on the notification rule; they are set where it is sent (Send "
                          "Notification step / shape or pxNotify call). The task sends to process variable %s "
                          "(comma-separated addresses): fill it where the notification is sent" % rvar)
    if em.get("pyCorrespondence"):
        body(ctx, it, t, em["pyCorrespondence"])
    else:
        ctx.unresolved(it, t, "body: the e-mail channel names no correspondence rule")
    freq = str(em.get("default_frequency") or "").upper()
    if freq and freq != "INSTANT":
        ctx.unresolved(it, t, "Pega default e-mail preference is %s, not INSTANT: Pega does not send each "
                              "notification at once; model the batching (e.g. a timer) or confirm sending at once" % freq)
    if str(n["summary"].get("show_in_user_preference")).lower() == "true":
        it["notes"].append("Users can change this notification's e-mail preference in Pega (switch it off or batch "
                           "it); Camunda sends every time.")
    rows = connector_match.channel_support(ctx.matcher, channels)
    if rows:
        it["channel_support"] = rows
        it["notes"].extend(connector_match.channel_note(rows))
    ctx.finish(it, t)
    return key


def _account_only(ctx, key, acct):
    it, t = ctx.new_item(ctx.pega_ref(acct), "email", "one_to_one", "Send email via %s" % acct["name"], "Email_" + acct["name"])
    if not it["camunda"]:
        return ctx.finish(it, t)
    connection(ctx, it, t, acct, key)
    it["notes"].append("No send step using this account was found in the exported rules. If the account only feeds an "
                       "e-mail listener, its inbound side maps to the Email inbound connector (pega-service-to-camunda-c8-9).")
    ctx.unresolved(it, t, "recipient, subject and body: no send step references this account")
    ctx.finish(it, t)


def connection(ctx, it, t, acct_item, acct_name, why=None):
    """SMTP connection inputs from a Data-EmailAccount (or secrets + TODOs when the account is unknown)."""
    t.inp("protocol", "smtp")
    t.inp("authentication.type", "simple")
    if not acct_item:
        ctx.unresolved(it, t, why or "e-mail account %r is not in the archive: set SMTP host, port and secrets" % acct_name)
        key = secret_name("EMAIL", acct_name or "DEFAULT")
    else:
        key = secret_name("EMAIL", acct_item["summary"].get("account_name") or acct_name)
        if acct_item.get("supplement"):
            it["notes"].append("E-mail account %r is not in the archive: its settings come from supplement %s."
                               % (acct_name, acct_item["supplement"]))
    t.inp("authentication.username", secret(key, "USERNAME"))
    t.inp("authentication.password", secret(key, "PASSWORD"))
    it["secrets"] += [secret_name(key, "USERNAME"), secret_name(key, "PASSWORD")]
    t.inp("data.smtpActionDiscriminator", "sendEmailSmtp")
    if not acct_item:
        return
    s = acct_item["summary"]
    snd = s.get("send") or {}
    ctx.field(it, "send.protocol", snd.get("protocol"), "protocol", "smtp", "copied")
    if snd.get("protocol") and str(snd["protocol"]).lower() != "smtp":
        ctx.unresolved(it, t, "Pega send protocol %r is not SMTP" % snd["protocol"])
    ctx.field(it, "send.user / password", "set" if snd.get("user") else "not set", "authentication.username/password",
              secret(key, "USERNAME"), "moved to secrets")
    if snd.get("host"):
        t.inp("data.smtpConfig.smtpHost", snd["host"])
        ctx.field(it, "send.host", snd["host"], "data.smtpConfig.smtpHost", snd["host"], "copied")
    else:
        ctx.unresolved(it, t, "SMTP host not in the e-mail account")
    port = str(snd.get("port") or "")
    if port.isdigit():
        t.inp("data.smtpConfig.smtpPort", port)
        ctx.field(it, "send.port", port, "data.smtpConfig.smtpPort", port, "copied")
        crypto = "SSL" if port == "465" else ("NONE" if port == "25" else "TLS")
        t.inp("data.smtpConfig.smtpCryptographicProtocol", crypto)
        ctx.field(it, "send.port", port, "data.smtpConfig.smtpCryptographicProtocol", crypto,
                  "port 465 -> SSL, 25 -> NONE, otherwise TLS (STARTTLS)")
    if s.get("address"):
        t.inp("data.smtpAction.from", s["address"])
        ctx.field(it, "pyEmailAddress", s["address"], "data.smtpAction.from", s["address"], "copied")
    else:
        ctx.unresolved(it, t, "sender address not in the e-mail account")


def body(ctx, it, t, corr_name, cls=None):
    """HTML body from the correspondence rule (same class as the caller preferred)."""
    cands = ctx.corr.get(str(corr_name).upper(), [])
    if cls:
        cands = [c for c in cands if c["name"].upper().startswith(cls.upper() + " ")] or cands
    if not cands:
        ctx.unresolved(it, t, "correspondence %r is not in the archive: write the body by hand" % corr_name)
        return
    html = str(cands[0]["properties"].get("pySourceStream") or "")
    if not html.strip():
        ctx.unresolved(it, t, "correspondence %r has an empty body in the archive" % corr_name)
        return
    html, used, missing = inline_fragments(html, ctx.fragments)
    if used:
        it["notes"].append("Correspondence fragments inlined: %s." % ", ".join(used))
        from_sup = sorted({"%s (%s)" % (u, ctx.fragments[u.upper()]["supplement"]) for u in used
                           if ctx.fragments.get(u.upper(), {}).get("supplement")})
        if from_sup:
            it["notes"].append("Fragments not in the archive, taken from supplements: %s." % ", ".join(from_sup))
    if cands[0].get("supplement"):
        it["notes"].append("Correspondence %r is not in the archive: taken from supplement %s."
                           % (corr_name, cands[0]["supplement"]))
    for m in missing:
        ctx.unresolved(it, t, "correspondence fragment %r is not in the archive (a Pega built-in or another "
                              "application): write its content into the body" % m)
    expr, refs, bad = template_to_feel(html)  # JSP (whitelisted subset) + <pega:reference> -> FEEL
    t.inp("data.smtpAction.contentType", "HTML")
    t.inp("data.smtpAction.htmlBody", expr)
    ctx.field(it, "correspondence %s (pySourceStream)" % corr_name, "%d chars" % len(html), "data.smtpAction.htmlBody",
              expr, "HTML copied; <pega:reference> -> null-safe FEEL string()")
    for r in refs:
        ctx.need(it, r)
    if refs:
        it["notes"].append("Body uses process variables: %s." % ", ".join(refs))
    if "pyID" in refs:
        it["notes"].append("pyID is the Pega case id: map it to your business key variable.")
    for b in bad:
        if any(('name="%s.' % m) in b or ("name='%s." % m) in b for m in missing):
            continue  # the missing fragment is already reported above
        ctx.unresolved(it, t, "correspondence tag %r was not converted" % b)
