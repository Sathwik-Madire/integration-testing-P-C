"""notify_c8_9_dmn.py - DMN 1.3 decisions for Pega notification delivery on Camunda 8.9.

PegaNotificationPreference (hit policy FIRST) - the e-mail preference of one recipient for one notification,
in Pega's precedence (Pega help "Setting notification preferences"):
  1. the operator switched "Receive notifications" off           -> DISABLE (scope "global": always applies)
  2. preference for this notification on this case instance      -> its frequency (scope "user")
  3. preference for this notification for this case type         -> its frequency (scope "user")
  4. preference for this notification                             -> its frequency (scope "user")
  5. nothing                                                      -> null: the rule's default applies
Values: INSTANT | DAILY | WEEKLY | DISABLE (Pega: Instant, Daily, Weekly, Disable). Operator ids and notification
names are compared case-insensitively, as Pega does. Rows come from the operators' saved preferences, which live in
the Pega database (not in a RAP): they are supplied with --supplement (notification_preferences).

PegaOperatorEmail (hit policy FIRST) - operator id -> e-mail address (Data-Admin-Operator-ID pyEmailAddress from the
archive, plus supplement operators), used for recipients given as operator ids.
"""
from xml.sax.saxutils import escape

DMN_NS = "https://www.omg.org/spec/DMN/20191111/MODEL/"
FREQUENCIES = ("INSTANT", "DAILY", "WEEKLY", "DISABLE")
PREF_DECISION = "PegaNotificationPreference"
EMAIL_DECISION = "PegaOperatorEmail"


def _lit(v):
    """FEEL string literal (input / output entry)."""
    return '"%s"' % str(v).replace("\\", "\\\\").replace('"', '\\"')


def _entry(v):
    return "-" if v in (None, "") else _lit(str(v).upper())


def normalize_frequency(v):
    s = str(v or "").strip().upper()
    s = {"NEVER": "DISABLE", "DISABLED": "DISABLE", "OFF": "DISABLE", "INSTANTLY": "INSTANT"}.get(s, s)
    return s if s in FREQUENCIES else None


def preference_rows(prefs):
    """Supplement rows -> ordered DMN rules [(operator, notification, caseType, caseId, frequency, scope)].
    Raises ValueError for an unusable row (never guessed)."""
    glob, inst, ctype, gen = [], [], [], []
    for n, p in enumerate(prefs, 1):
        op = str(p.get("operator") or "").strip()
        if not op:
            raise ValueError("notification_preferences row %d: operator is required" % n)
        if p.get("receive_notifications") is False:
            glob.append((op, None, None, None, "DISABLE", "global"))
            continue
        if "receive_notifications" in p and len(p) == 2:
            continue  # receive_notifications true: nothing to add
        freq = normalize_frequency(p.get("email"))
        if not freq:
            raise ValueError("notification_preferences row %d: email must be one of %s" % (n, "|".join(FREQUENCIES)))
        if not p.get("notification"):
            raise ValueError("notification_preferences row %d: notification is required" % n)
        row = (op, p["notification"], p.get("case_type"), p.get("case_id"), freq, "user")
        (inst if p.get("case_id") else ctype if p.get("case_type") else gen).append(row)
    return glob + inst + ctype + gen


def _decision_xml(did, name, inputs, outputs, rules):
    """inputs: [(label, expression)], outputs: [(name, typeRef)], rules: [([input entries], [output entries])]."""
    out = ['  <decision id="%s" name="%s">' % (did, escape(name)),
           '    <decisionTable id="%s_Table" hitPolicy="FIRST">' % did]
    for i, (label, expr) in enumerate(inputs, 1):
        out.append('      <input id="%s_In%d" label="%s"><inputExpression id="%s_InE%d" typeRef="string">'
                   '<text>%s</text></inputExpression></input>' % (did, i, escape(label), did, i, escape(expr)))
    for i, (oname, typ) in enumerate(outputs, 1):
        out.append('      <output id="%s_Out%d" name="%s" typeRef="%s" />' % (did, i, oname, typ))
    for r, (ins, outs) in enumerate(rules, 1):
        out.append('      <rule id="%s_R%d">' % (did, r))
        for i, v in enumerate(ins, 1):
            out.append('        <inputEntry id="%s_R%d_I%d"><text>%s</text></inputEntry>' % (did, r, i, escape(v)))
        for i, v in enumerate(outs, 1):
            out.append('        <outputEntry id="%s_R%d_O%d"><text>%s</text></outputEntry>' % (did, r, i, escape(v)))
        out.append('      </rule>')
    out += ['    </decisionTable>', '  </decision>']
    return "\n".join(out)


def preference_dmn(rows):
    rules = [([_entry(op), _entry(nt), _entry(ct), _entry(cid)], [_lit(freq), _lit(scope)])
             for op, nt, ct, cid, freq, scope in rows]
    rules.append((["-", "-", "-", "-"], ["null", "null"]))
    inputs = [("Operator", 'upper case(if operator = null then "" else string(operator))'),
              ("Notification", 'upper case(if notificationName = null then "" else string(notificationName))'),
              ("Case type", 'upper case(if caseType = null then "" else string(caseType))'),
              ("Case id", 'upper case(if caseId = null then "" else string(caseId))')]
    return _wrap(PREF_DECISION, _decision_xml(PREF_DECISION, "Pega notification e-mail preference", inputs,
                                              [("frequency", "string"), ("scope", "string")], rules))


def operator_email_dmn(operators):
    """operators: {operator id: e-mail}."""
    rules = [([_entry(op)], [_lit(mail)]) for op, mail in sorted(operators.items()) if mail]
    rules.append((["-"], ["null"]))
    return _wrap(EMAIL_DECISION, _decision_xml(EMAIL_DECISION, "Pega operator e-mail address",
                                               [("Operator", 'upper case(if operator = null then "" else string(operator))')],
                                               [("email", "string")], rules))


def _wrap(did, body):
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<definitions xmlns="%s" id="%s_Definitions" name="%s" namespace="http://camunda.org/schema/1.0/dmn">\n'
            '%s\n</definitions>\n' % (DMN_NS, did, did, body))
