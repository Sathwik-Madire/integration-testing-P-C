"""c7_24_map_email.py - Pega e-mail sending -> camunda-platform-7-mail "mail-send" connector (community extension,
formerly camunda-bpm-mail; supports Camunda Platform 7 >= 7.20.0 on Java 17, see c7_24-connector-catalog.json).

One asynchronous service task per place that sends mail:
1. activity steps calling SendSimpleEmail / CorrNew / ... (parser category integration_activities)   one_to_one
2. Rule-Notification with the e-mail channel enabled                                               partial
3. Data-EmailAccount that no exported step uses (connection settings only)                         one_to_one, incomplete

Pega field                                -> mail-send input / mail-config.properties
  step parameter To / CC / BCC / Subject     to / cc / bcc / subject  (Param.X -> ${X}; literal text kept)
  correspondence (CorrName) pySourceStream   html: Groovy, HTML with <pega:reference> -> null-safe variable values
  step parameter Message (no CorrName)       text
  pyEmailAddress                             from
  Data-EmailAccount send host/port/protocol  mail-config.properties (mail.smtp.host/port, ssl|starttls, mail.sender)
  send user / password                       mail.user / mail.password: set from your secret store (not written)
The extension reads ONE mail-config.properties per engine (classpath or MAIL_CONFIG). The account used by the
most send steps becomes the engine configuration (ties: alphabetical); tasks for other accounts are incomplete.
"""
import re

from c7_24_map_common import Value, env_name, groovy_str, groovy_var, juel_ref, juel_text, pega_ref, short_name, unquote

REF_RE = re.compile(r"<pega:reference\s+name=[\"']([^\"']+)[\"'][^>]*?(?:/>|>\s*</pega:reference>)", re.I)


def correspondence_to_groovy(html):
    """Pega correspondence HTML -> Groovy script returning the HTML string. <pega:reference name=".X"> becomes the
    variable's value ('' when null). Returns (script, referenced variables, unconverted tags)."""
    html = re.sub(r"\s*\r?\n\s*", " ", html).strip()
    pieces, refs, bad, pos = [], [], [], 0
    for m in REF_RE.finditer(html):
        if m.start() > pos:
            pieces.append(groovy_str(html[pos:m.start()]))
        var = pega_ref(m.group(1)) or pega_ref("." + m.group(1))  # ".X", "Param.X", "pyWorkPage.X" or "X"
        if var:
            refs.append(var)
            pieces.append("s(%s)" % groovy_var(var))
        else:
            bad.append(m.group(1))
            pieces.append(groovy_str(m.group(0)))
        pos = m.end()
    if pos < len(html):
        pieces.append(groovy_str(html[pos:]))
    leftover = re.findall(r"<pega:[a-z]+[^>]*>", REF_RE.sub("", html), re.I)
    script = "def s = { v -> v == null ? '' : String.valueOf(v) }\n[%s].join('')" % ", ".join(pieces or ["''"])
    return script, sorted(set(refs)), bad + leftover


def mail_config(acct_item):
    """(properties dict, problems) for the account's SMTP side."""
    s = acct_item["summary"]
    snd = s.get("send") or {}
    props, problems = {"mail.transport.protocol": "smtp"}, []
    if snd.get("protocol") and str(snd["protocol"]).lower() != "smtp":
        problems.append("Pega send protocol %r is not SMTP" % snd["protocol"])
    if snd.get("host"):
        props["mail.smtp.host"] = snd["host"]
    else:
        problems.append("SMTP host not in the e-mail account")
    port = str(snd.get("port") or "")
    if port.isdigit():
        props["mail.smtp.port"] = port
        if port == "465":
            props["mail.smtp.ssl.enable"] = "true"
        elif port != "25":
            props["mail.smtp.starttls.enable"] = "true"
    props["mail.smtp.auth"] = "true" if snd.get("user") else "false"
    if s.get("address"):
        props["mail.sender"] = s["address"]
    return props, problems


def properties_text(account_key, acct_item, props):
    key = env_name("EMAIL", account_key)
    lines = ["# camunda-platform-7-mail configuration generated from Pega %s" % acct_item["name"],
             "# Put it on the engine classpath as mail-config.properties, or set MAIL_CONFIG to its plain file path",
             "# (or classpath:<path> / jndi:<name>; a file: URL is not resolved by the extension).",
             "# Credentials are not exported: set mail.user / mail.password from your secret store (%s_USERNAME, %s_PASSWORD)."
             % (key, key)]
    lines += ["%s=%s" % kv for kv in sorted(props.items())]
    if props.get("mail.smtp.auth") == "true":
        lines += ["mail.user=", "mail.password="]
    return "\n".join(lines) + "\n"


def map_emails(ctx):
    sends = [(a, call) for a in ctx.cats.get("integration_activities", [])
             for call in a["summary"].get("calls", []) if call.get("kind") == "email"]
    count = {}
    for _, call in sends:
        k = (unquote(call.get("params", {}).get("EmailAccount")) or "Default").upper()
        if k in ctx.accounts:
            count[k] = count.get(k, 0) + 1
    primary = sorted(count, key=lambda k: (-count[k], k))[0] if count else (sorted(ctx.accounts)[0] if ctx.accounts else None)
    ctx.mail_configs = {}
    for key, acct in sorted(ctx.accounts.items()):
        props, problems = mail_config(acct)
        ctx.mail_configs[key] = {"account": acct["name"], "primary": key == primary, "properties": props,
                                 "problems": problems, "file": "mail-config/%s.properties" % key.lower(),
                                 "text": properties_text(key, acct, props)}
    used = set()
    for a, call in sends:
        used.add(_send_step(ctx, a, call, primary))
    for n in ctx.cats.get("notifications", []):
        _notification(ctx, n)
    for key, acct in sorted(ctx.accounts.items()):
        if key not in used:
            _account_only(ctx, key, acct, primary)


def _connection(ctx, it, t, acct_key, primary):
    cfg = ctx.mail_configs.get(acct_key)
    if not cfg:
        ctx.unresolved(it, t, "e-mail account %r is not in the archive: configure the engine's mail-config.properties" % acct_key)
        return
    it["mail_config"] = {k: cfg[k] for k in ("account", "file", "primary", "properties")}
    for p in cfg["problems"]:
        ctx.unresolved(it, t, p)
    if not cfg["primary"]:
        ctx.unresolved(it, t, "account %r is not the engine's mail account (%r is): camunda-platform-7-mail reads one "
                              "mail-config.properties per engine; run a second engine, or send this mail through %r"
                              % (cfg["account"], ctx.mail_configs[primary]["account"], ctx.mail_configs[primary]["account"]))
    sender = cfg["properties"].get("mail.sender")
    if sender:
        t.inp("from", juel_text(sender))
        ctx.field(it, "pyEmailAddress", sender, "from", sender, "copied")
    else:
        ctx.unresolved(it, t, "sender address not in the e-mail account")
    ctx.field(it, "send host/port/protocol", cfg["properties"], cfg["file"], cfg["properties"],
              "SMTP settings -> mail-config.properties (credentials from the secret store)")
    k = env_name("EMAIL", acct_key)
    if cfg["properties"].get("mail.smtp.auth") == "true":
        it["env"] += [k + "_USERNAME", k + "_PASSWORD"]


def _value(v):
    ref = pega_ref(v)
    if ref:
        return juel_ref(ref), "reference"
    s = str(v)
    if len(s) >= 2 and s[0] == s[-1] == '"':
        s = s[1:-1]
    return juel_text(s), "literal"


def _send_step(ctx, a, call, primary):
    p = call.get("params", {})
    acct = (unquote(p.get("EmailAccount")) or "Default").upper()
    corr = unquote(p.get("CorrName"))
    pega = {"class": "DATA-EMAILACCOUNT + " + a["class"], "key": a["key"], "ruleset": a["ruleset"],
            "name": "%s step %s -> %s(%s)" % (a["name"], call["step"], call["activity"], corr or "")}
    it, t = ctx.new_item(pega, "mail_send", "one_to_one", "Send %s email" % (corr or call["activity"]),
                         "Email_%s_%s" % (corr or short_name(a), call["step"]))
    _connection(ctx, it, t, acct, primary)
    refs = []
    for pk, inp in (("To", "to"), ("CC", "cc"), ("BCC", "bcc"), ("Subject", "subject")):
        if p.get(pk):
            v, how = _value(p[pk])
            t.inp(inp, v)
            ctx.field(it, "step parameter " + pk, p[pk], inp, v, how)
            if how == "reference":
                refs.append(pega_ref(p[pk]))
                ctx.need(it, pega_ref(p[pk]), "text" if pk == "Subject" else "email")
    if refs:
        it["notes"].append("Provide process variables %s (Pega passed them as %s activity parameters)." % (", ".join(refs), short_name(a)))
    if not p.get("To"):
        ctx.unresolved(it, t, "recipient (To) not set on the step")
    if not p.get("Subject"):
        ctx.unresolved(it, t, "subject not set on the step (mail-send requires it)")
    if corr:
        _body(ctx, it, t, corr, a["summary"].get("class"))
    elif p.get("Message"):
        v, how = _value(p["Message"])
        t.inp("text", v)
        if how == "reference":
            ctx.need(it, pega_ref(p["Message"]))
        ctx.field(it, "step parameter Message", p["Message"], "text", v, how)
    else:
        ctx.unresolved(it, t, "no correspondence or message on the step")
    if str(p.get("SendDiscreteMails", "")).lower() == "true":
        it["notes"].append("Pega sent one mail per recipient (SendDiscreteMails=true): use a multi-instance task over "
                           "the recipient list if To can hold several addresses.")
    it["invoked_by"] = ["activity %s step %s" % (a["name"], call["step"])]
    ctx.finish(it, t)
    return acct


def _body(ctx, it, t, corr_name, cls=None):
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
    script, refs, bad = correspondence_to_groovy(html)
    t.inp("html", Value.script(script))
    ctx.field(it, "correspondence %s (pySourceStream)" % corr_name, "%d chars" % len(html), "html", Value.script(script),
              "HTML copied; <pega:reference> -> variable value ('' when null)")
    for r in refs:
        ctx.need(it, r)
    if refs:
        it["notes"].append("Body uses process variables: %s." % ", ".join(refs))
    if "pyID" in refs:
        it["notes"].append("pyID is the Pega case id: map it to your business key variable.")
    for b in bad:
        ctx.unresolved(it, t, "correspondence tag %r was not converted" % b)


def _notification(ctx, n):
    channels = n["summary"].get("channels") or {}
    em = channels.get("Email") or {}
    if str(em.get("pyEnableChannel")).lower() != "true":
        return
    it, t = ctx.new_item(ctx.pega_ref(n), "mail_send", "partial", "Notify %s (email)" % short_name(n), "Notify_" + short_name(n))
    ctx.unresolved(it, t, "Pega notifications send through the platform's default notification account: use the "
                          "engine's mail-config.properties account or set from")
    subj = n["summary"].get("subject")
    if subj:
        t.inp("subject", juel_text(subj))
        ctx.field(it, "pyNotificationSubject", subj, "subject", subj, "literal")
    ctx.unresolved(it, t, "recipients: Pega resolves them from the notification's recipient list at runtime")
    if em.get("pyCorrespondence"):
        _body(ctx, it, t, em["pyCorrespondence"])
    others = [k for k in channels if k != "Email"]
    if others:
        it["notes"].append("Only the e-mail channel maps to a connector; %s have no Camunda 7 equivalent." % ", ".join(others))
    ctx.finish(it, t)


def _account_only(ctx, key, acct, primary):
    it, t = ctx.new_item(ctx.pega_ref(acct), "mail_send", "one_to_one", "Send email via %s" % acct["name"], "Email_" + acct["name"])
    _connection(ctx, it, t, key, primary)
    it["notes"].append("No send step using this account was found in the exported rules. If it only feeds an e-mail "
                       "listener, its inbound side maps to the extension's mail-poll / MailNotificationService.")
    ctx.unresolved(it, t, "recipient, subject and body: no send step references this account")
    ctx.finish(it, t)
