#!/usr/bin/env python3
"""scan_models.py - scanner for BPMN, DMN, Camunda Forms (.form) and embedded HTML forms.

Plain: Checks the process diagrams, decision tables and forms for unsafe settings, such as steps that run code or content that could be misused.

Usage: python3 scan_models.py <repo_dir> [findings-models.json]
Python 3 stdlib only. A model file containing DOCTYPE/ENTITY/XInclude is reported (BP-04/DM-01)
and never handed to an XML parser. Camunda 8 FEEL script tasks (<zeebe:script>) are not BP-01.
Exit code 0 unless the arguments are wrong; gating is merge_report.py's job.
"""
import json
import re
import sys
import xml.etree.ElementTree as ET

from _common import NESTED_QUANTIFIER, cli, finding, is_test, line_of, read, walk, write_findings

ZEEBE_NS = "http://camunda.org/schema/zeebe/1.0"
C7_NS = "http://camunda.org/schema/1.0/bpmn"
HOSTILE_XML = re.compile(r"<!DOCTYPE|<!ENTITY|<xi:include|XInclude", re.I)
SECRET_NAME = re.compile(r"(?i)(pass(word|wd)?|secret|token|api[-_]?key|authorization|credential|private[-_]?key)")
TOKEN_SHAPE = re.compile(r"AKIA[0-9A-Z]{16}|sk_live_|gh[pousr]_[0-9A-Za-z]{20,}|xox[abprs]-|-----BEGIN [A-Z ]*PRIVATE KEY"
                         r"|Bearer\s+[A-Za-z0-9._-]{10,}|eyJ[0-9A-Za-z_-]{10,}\.|://[^/\s:@\"]+:[^/\s@\"]+@")
RISKY_EXPR = re.compile(r"getBean|Runtime|forName|\.class\b|ProcessBuilder|\.execute\(|getClass|ClassLoader"
                        r"|invoke\(|getVariable\(|\[[^\]]*\]\s*\}")
SENSITIVE_VAR = re.compile(r"(?i)\b(ssn|social_?security\w*|passport\w*|card_?number|card_?no|cvv|iban|tax_?id"
                           r"|date_?of_?birth|dob|password)\b")
GENERIC_TYPES = {"process", "task", "email", "worker", "default", "service", "job", "handler", "run",
                 "execute", "send", "http", "test"}
APPROVING = re.compile(r'(?i)^"?\s*(approve\w*|accept\w*|allow\w*|grant\w*|auto[-_ ]?approve\w*|yes|true|ok|pass)\s*"?$')
BIG_RANGE = re.compile(r"\bin\s+\d+\s*\.\.\s*\d{7,}")
PII_TEXT = re.compile(r"[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}"
                      r"|\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b|\b(?:\d[ -]?){13,16}\b")
OUTBOUND = re.compile(r"^io\.camunda:(email|sendgrid|slack|twilio|http-json|graphql|soap|msteams|whatsapp|"
                      r"aws-sns|aws-sqs|kafka|rabbitmq)")
RECIPIENT = re.compile(r"(?i)(^|\.)(to|cc|bcc|recipients?|receiver|phone\w*|channel|chatid)$")
CONTENT = re.compile(r"(?i)(^|\.)(subject|body|text|message|content|html\w*)$")
URLISH = re.compile(r"(?i)(^|\.)(url|uri|endpoint|host|baseurl)$")
FEEL_WORDS = {"and", "or", "not", "null", "true", "false", "if", "then", "else", "for", "in", "return", "some",
              "every", "satisfies", "instance", "of", "between", "function", "item", "context", "string", "number"}

findings = []
REPO = None


def add(rule, path, line, evidence, message, severity=None, confidence="medium", topic=None):
    f = finding(rule, severity, REPO, path, line, evidence, message, confidence, "scan_models")
    if topic:
        f["topic"] = topic
    findings.append(f)


def local(name):
    return name.split("}")[-1]


def ns(name):
    return name[1:].split("}")[0] if name.startswith("{") else ""


def attrs(el):
    return {local(k): v for k, v in el.attrib.items()}


def feel_roots(expr):
    """Root identifiers a FEEL expression reads (strings and function names removed)."""
    expr = re.sub(r'"(?:[^"\\]|\\.)*"', '""', expr.lstrip("="))
    roots = set()
    for m in re.finditer(r"(?<![\w.])([A-Za-z_]\w*)\b(?!\s*\()", expr):
        if m.group(1) not in FEEL_WORDS:
            roots.add(m.group(1))
    return roots


def parse_xml(path, text, kind):
    """Return the root element, or None after recording why it was not parsed."""
    m = HOSTILE_XML.search(text)
    if m:
        rule = "BP-04" if kind == "bpmn" else "DM-01"
        line = line_of(text, m.group(0))
        add(rule, path, line, text.splitlines()[line - 1].strip(),
            "DOCTYPE/ENTITY/XInclude in a model file: XXE on unpatched parsers; no legitimate use. "
            "File was not parsed further.", "High", "high")
        return None
    for loc in re.finditer(r'schemaLocation="([^"]*)"', text):
        toks = loc.group(1).split()
        if any(t.startswith(("http://", "https://", "file:")) for t in toks[1::2]):
            add(rule_for(kind), path, line_of(text, loc.group(0)), loc.group(0),
                "schemaLocation points at a remote/file location", "Medium", "medium")
    try:
        return ET.fromstring(text)
    except ET.ParseError as ex:
        add("BP-04" if kind == "bpmn" else "DM-01", path, 1, str(ex)[:120],
            "Model could not be parsed; review by hand", "Low", "low")
        return None


def rule_for(kind):
    return "BP-04" if kind == "bpmn" else "DM-01"


# ---------------------------------------------------------------- Java pre-pass (cross references)

def java_context(repo):
    """Job types declared by workers and variable names workers return (treated as engine-produced)."""
    types, produced, texts = {}, set(), {}
    for p in walk(repo, suffixes={".java", ".kt"}):
        if is_test(p, repo):
            continue
        t = read(p)
        texts[p] = t
        for m in re.finditer(r"@JobWorker\s*(\(([^)]*)\))?", t):
            body = m.group(2) or ""
            tm = re.search(r'type\s*=\s*"([^"]+)"', body)
            if tm:
                name = tm.group(1)
            else:
                mm = re.search(r"\s(\w+)\s*\(", t[m.end():m.end() + 300])
                name = mm.group(1) if mm else None
            if name:
                types.setdefault(name, (p, line_of(t, m.group(0))))
        if "@JobWorker" in t:
            for mm in re.finditer(r"Map\.of\(([^;]*)", t):
                produced.update(re.findall(r'"(\w+)"\s*,', mm.group(1)))
            produced.update(re.findall(r'(?:setVariable|put)\(\s*"(\w+)"', t))
    return types, produced, texts


# ---------------------------------------------------------------- DMN

def parse_entry(text):
    t = (text or "").strip()
    if t in ("", "-"):
        return ("any",)
    strs = [s.strip() for s in t.split(",")]
    if all(re.fullmatch(r'"(?:[^"\\]|\\.)*"', s) for s in strs):
        return ("set", frozenset(s[1:-1] for s in strs))
    if all(s in ("true", "false") for s in strs):
        return ("set", frozenset(strs))
    ivs = []
    for s in strs:
        num = r"-?\d+(?:\.\d+)?"
        m = re.fullmatch(r"([\[\](])\s*(%s)\s*\.\.\s*(%s)\s*([\])[])" % (num, num), s)
        if m:
            ivs.append((float(m.group(2)), m.group(1) == "[", float(m.group(3)), m.group(4) == "]"))
            continue
        m = re.fullmatch(r"(<=|>=|<|>|=)?\s*(%s)" % num, s)
        if m:
            op, v = m.group(1) or "=", float(m.group(2))
            inf = float("inf")
            ivs.append({"<": (-inf, False, v, False), "<=": (-inf, False, v, True), ">": (v, False, inf, False),
                        ">=": (v, True, inf, False), "=": (v, True, v, True)}[op])
            continue
        return ("unknown",)
    return ("num", ivs)


def iv_overlap(a, b):
    lo = max((a[0], not a[1]), (b[0], not b[1]))
    hi = min((a[2], a[3]), (b[2], b[3]))
    return lo[0] < hi[0] or (lo[0] == hi[0] and not lo[1] and hi[1])


def iv_within(inner, outer):
    lo_ok = outer[0] < inner[0] or (outer[0] == inner[0] and (outer[1] or not inner[1]))
    hi_ok = inner[2] < outer[2] or (inner[2] == outer[2] and (outer[3] or not inner[3]))
    return lo_ok and hi_ok


def entries_intersect(a, b):
    if a[0] == "any" or b[0] == "any":
        return True
    if "unknown" in (a[0], b[0]) or a[0] != b[0]:
        return None
    if a[0] == "set":
        return bool(a[1] & b[1])
    return any(iv_overlap(x, y) for x in a[1] for y in b[1])


def entry_covers(a, b):
    if a[0] == "any":
        return True
    if "unknown" in (a[0], b[0]) or b[0] == "any" or a[0] != b[0]:
        return None
    if a[0] == "set":
        return b[1] <= a[1]
    return all(any(iv_within(y, x) for x in a[1]) for y in b[1])


def tri_all(values):
    if any(v is False for v in values):
        return False
    return None if any(v is None for v in values) else True


def numeric_gaps(ivs):
    """Uncovered parts of the real line for a list of intervals (ignores null)."""
    inf = float("inf")
    pts = sorted(ivs, key=lambda x: (x[0], not x[1]))
    cur, cur_incl, gaps = -inf, False, []
    for lo, lo_i, hi, hi_i in pts:
        if lo > cur or (lo == cur and not lo_i and not cur_incl and lo != -inf):
            gaps.append((cur, lo))
        if hi > cur or (hi == cur and hi_i):
            cur, cur_incl = hi, hi_i
    if cur != inf:
        gaps.append((cur, inf))
    return gaps


def scan_decision_table(path, text, table, decision_id, domains):
    hit = table.attrib.get("hitPolicy", "UNIQUE").upper()
    inputs = [el for el in table if local(el.tag) == "input"]
    in_exprs = ["".join(i.itertext()).strip() for i in inputs]
    rules = []
    for r in table:
        if local(r.tag) != "rule":
            continue
        ins = [parse_entry("".join(e.itertext())) for e in r if local(e.tag) == "inputEntry"]
        outs = ["".join(e.itertext()).strip() for e in r if local(e.tag) == "outputEntry"]
        rules.append((r.attrib.get("id", "?"), ins, outs))
    tline = line_of(text, 'id="%s"' % table.attrib.get("id", ""))
    catch = [i for i, (_, ins, _) in enumerate(rules) if ins and all(e[0] == "any" for e in ins)]
    for i in catch:
        rid, _, outs = rules[i]
        rline = line_of(text, 'id="%s"' % rid)
        if outs and any(APPROVING.match(o) for o in outs):
            add("DM-03", path, rline, 'rule %s: all inputs "-" -> %s' % (rid, ", ".join(outs)),
                "Catch-all rule returns an approving outcome: unknown/unexpected input is approved (fail-open).",
                "High", "high")
        if hit in ("FIRST", "PRIORITY") and i < len(rules) - 1:
            add("DM-03", path, rline, "rule %s is a catch-all above %d later rule(s)" % (rid, len(rules) - 1 - i),
                "With hit policy %s the catch-all hides every rule below it." % hit, "High", "high")
    for a in range(len(rules)):
        for b in range(a + 1, len(rules)):
            ra, rb = rules[a], rules[b]
            if len(ra[1]) != len(rb[1]):
                continue
            ov = tri_all([entries_intersect(x, y) for x, y in zip(ra[1], rb[1])])
            if ov and hit == "UNIQUE":
                add("DM-03", path, line_of(text, 'id="%s"' % rb[0]), "rules %s and %s overlap" % (ra[0], rb[0]),
                    "Overlap under hit policy UNIQUE: evaluation fails at runtime for inputs matching both.",
                    "High", "high")
            elif hit == "FIRST" and a not in catch and tri_all([entry_covers(x, y) for x, y in zip(ra[1], rb[1])]):
                add("DM-03", path, line_of(text, 'id="%s"' % rb[0]), "rule %s is covered by earlier rule %s" % (rb[0], ra[0]),
                    "Shadowed rule under hit policy FIRST: it can never match.", "Medium", "high")
    if catch or not rules or hit in ("COLLECT", "RULE ORDER", "OUTPUT ORDER"):
        return
    # No catch-all: decide whether the table is still complete.
    if len(inputs) == 1:
        col = [ins[0] for _, ins, _ in rules if ins]
        dom = domains.get(in_exprs[0])
        if col and all(e[0] == "num" for e in col) and not numeric_gaps([iv for e in col for iv in e[1]]):
            return
        if col and dom and all(e[0] == "set" for e in col) and dom <= frozenset().union(*[e[1] for e in col]):
            return
    add("DM-03", path, tline, 'decisionTable %s hitPolicy="%s", %d rules, no catch-all'
        % (table.attrib.get("id", "?"), hit, len(rules)),
        "No default rule: inputs outside the listed values return no result. Check what the calling "
        "process does with an empty decision result (fail-open?).", "Medium", "medium")


def scan_dmn(path, text, root, domains):
    for el in root.iter():
        tag, a = local(el.tag), attrs(el)
        lang = a.get("expressionLanguage")
        if lang and "feel" not in lang.lower():
            add("DM-02", path, line_of(text, 'expressionLanguage="%s"' % lang),
                '%s expressionLanguage="%s"' % (tag, lang),
                "Non-FEEL expression language can run arbitrary code on the engine.", "High", "high")
        if tag == "import":
            loc = a.get("locationURI", "") or a.get("href", "")
            if loc.startswith(("http://", "https://", "file:")):
                add("DM-06", path, line_of(text, loc), "import locationURI=" + loc,
                    "DMN import from an external location; only same-repo imports are reviewed.", "Low", "high")
        body = (el.text or "").strip()
        if body and (BIG_RANGE.search(body) or ("matches(" in body and NESTED_QUANTIFIER.search(body))):
            add("DM-04", path, line_of(text, body[:40]), body, "Expensive expression (huge range or nested-quantifier regex).",
                "Medium", "high")
        if body and tag in ("description", "text", "annotation") and (PII_TEXT.search(body) or TOKEN_SHAPE.search(body)):
            hit = (PII_TEXT.search(body) or TOKEN_SHAPE.search(body)).group(0)
            add("DM-05", path, line_of(text, hit), hit, "Personal data or secret in a decision table.", "Medium", "medium")
        if tag == "decisionTable":
            scan_decision_table(path, text, el, "", domains)


def dmn_index(root):
    """decisionId -> (input expression roots, single-output literal domain)"""
    out = {}
    for d in root.iter():
        if local(d.tag) != "decision":
            continue
        roots, values = set(), set()
        for el in d.iter():
            if local(el.tag) == "inputExpression":
                roots |= feel_roots("".join(el.itertext()))
            if local(el.tag) == "outputEntry":
                v = "".join(el.itertext()).strip()
                values.add(v[1:-1] if re.fullmatch(r'"[^"]*"', v) else None)
        out[d.attrib.get("id", "")] = (roots, None if None in values else frozenset(values))
    return out


# ---------------------------------------------------------------- BPMN

def scan_bpmn(path, text, root, decisions, worker_types, produced):
    def ln(needle, anchor=None):
        start = text.find('id="%s"' % anchor) if anchor else 0
        return line_of(text, needle, max(start, 0))

    owner = {}  # child element -> enclosing flow element id
    for el in root.iter():
        eid = el.attrib.get("id")
        for c in el.iter():
            if eid and c is not el and "id" not in c.attrib:
                owner[c] = eid
    produced = set(produced)
    for el in root.iter():
        a = attrs(el)
        for key in ("resultVariable", "outputElement", "inputElement"):
            if a.get(key):
                produced.add(a[key])
        if local(el.tag) in ("output", "input") and ns(el.tag) == ZEEBE_NS and a.get("target"):
            produced.add(a["target"].split(".")[0])

    def external(expr):
        return sorted(feel_roots(expr) - produced) if expr.startswith("=") else []

    job_types, brt_result, flows, nodes = {}, {}, [], {}
    for el in root.iter():
        tag, a, eid = local(el.tag), attrs(el), el.attrib.get("id")
        anchor = eid or owner.get(el)
        if eid and tag not in ("sequenceFlow", "process", "definitions"):
            nodes[eid] = el
        # BP-01: Camunda 7 scripts / non-FEEL languages. Camunda 8 <zeebe:script> is FEEL, not BP-01.
        if "scriptFormat" in a or (tag == "script" and ns(el.tag) == C7_NS) or \
                (tag == "conditionExpression" and a.get("language", "feel").lower() not in ("feel", "")):
            fmt = a.get("scriptFormat") or a.get("language") or "script"
            add("BP-01", path, ln('scriptFormat="%s"' % fmt if "scriptFormat" in a else ("language" if "language" in a else "script"), anchor),
                "<%s %s>" % (tag, ("scriptFormat=" + fmt)), "Script code executes inside the engine (Camunda 7 / non-FEEL).",
                "Critical", "high")
        if "resource" in a and ns(list(el.attrib)[0] if el.attrib else "") == C7_NS and re.search(r"\.(groovy|js|py|rb)$", a["resource"]):
            add("BP-01", path, ln(a["resource"], anchor), "camunda:resource=" + a["resource"],
                "External script resource executed by the engine.", "Critical", "high")
        for key in ("delegateExpression", "expression"):
            v = a.get(key, "")
            if v and RISKY_EXPR.search(v):
                add("BP-02", path, ln(v[:30], anchor), '%s="%s"' % (key, v),
                    "Expression chooses a bean/method or uses reflection; variable input can steer it.", "High", "high")
        if tag == "taskDefinition":
            jt = a.get("type", "")
            if jt.startswith("="):
                add("BP-02", path, ln('type="%s"' % jt, anchor), 'taskDefinition type="%s"' % jt,
                    "Job type computed from process data: a variable can route the job to any worker.", "High", "medium")
            else:
                job_types.setdefault(jt, ln('type="%s"' % jt, anchor))
            if a.get("retries", "").isdigit() and int(a["retries"]) > 50:
                add("JW-09", path, ln('retries="%s"' % a["retries"], anchor), 'retries="%s"' % a["retries"],
                    "Very high retry count floods the downstream system and the incident list.", "Medium", "high")
        # BP-03: literal secrets in headers / io mappings / properties
        if tag in ("header", "input", "inputParameter", "property"):
            name = a.get("key") or a.get("target") or a.get("name") or ""
            value = a.get("value") or a.get("source") or (el.text or "").strip()
            literal = value and not value.startswith(("=", "{{", "${", "#{"))
            if (SECRET_NAME.search(name) and literal) or TOKEN_SHAPE.search(value or ""):
                add("BP-03", path, ln(name or value[:20], anchor), "%s = %s" % (name, value),
                    "Literal secret in the model; models are copied, exported and shown in Operate/Cockpit.", "High", "high")
        if tag == "timeCycle":
            m = re.search(r"R(\d*)/.*?PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?", el.text or "")
            if m and any(m.group(i) for i in (2, 3, 4)):
                secs = int(m.group(2) or 0) * 3600 + int(m.group(3) or 0) * 60 + float(m.group(4) or 0)
                if secs < 60 and (not m.group(1) or int(m.group(1)) > 100):
                    add("BP-05", path, ln(el.text.strip(), anchor), "timeCycle " + el.text.strip(),
                        "Timer fires more often than once a minute without a small repetition limit.", "Medium", "high")
        if tag == "multiInstanceLoopCharacteristics":
            add("BP-05", path, ln("multiInstanceLoopCharacteristics", anchor), "multi-instance on " + str(anchor),
                "Multi-instance over a collection: check an upper bound exists for externally supplied lists.",
                "Medium", "low")
        if tag == "userTask":
            assigned = any(k in a for k in ("assignee", "candidateGroups", "candidateUsers")) or any(
                local(c.tag) == "assignmentDefinition" for c in el.iter())
            if not assigned:
                add("BP-06", path, ln('id="%s"' % eid), "userTask %s without assignee/candidate groups" % eid,
                    "Anyone with Tasklist access can claim and complete this task.", "Medium", "medium", topic="auth")
        if tag == "calledDecision":
            brt_result[a.get("resultVariable", "")] = a.get("decisionId", "")
        if tag == "subscription" and external(a.get("correlationKey", "")):
            add("EX-17", path, ln("correlationKey", anchor), 'correlationKey="%s"' % a["correlationKey"],
                "Correlation key comes from caller-supplied data: a caller who can publish messages can "
                "guess/collide keys and drive another instance.", "Medium", "medium")
        if tag == "sequenceFlow":
            flows.append(el)
        if tag == "property" and a.get("name") == "inbound.type" and "webhook" in a.get("value", ""):
            props = {attrs(p).get("name"): attrs(p).get("value") for p in nodes.get(anchor, el).iter()
                     if local(p.tag) == "property"}
            if props.get("inbound.shouldValidateHmac", "disabled") != "enabled" and \
                    props.get("inbound.auth.type", "NONE").upper() == "NONE":
                add("EX-06", path, ln("inbound.type", anchor), "inbound webhook %s without HMAC or auth" % anchor,
                    "Anyone who can reach the webhook URL can start/correlate processes.", "High", "high")
    # Connector inputs: recipient/content/url taken from caller data
    for eid, el in nodes.items():
        tdefs = [attrs(c).get("type", "") for c in el.iter() if local(c.tag) == "taskDefinition"]
        if not tdefs or not OUTBOUND.match(tdefs[0]):
            continue
        for c in el.iter():
            if local(c.tag) != "input" or ns(c.tag) != ZEEBE_NS:
                continue
            tgt, src = attrs(c).get("target", ""), attrs(c).get("source", "")
            ext = external(src)
            line = ln('target="%s"' % tgt, eid)
            if URLISH.search(tgt) and src.startswith("="):
                add("EX-06", path, line, "%s <- %s" % (tgt, src),
                    "Connector URL built from process data: SSRF through the connector runtime.", "High", "medium")
            elif ext and RECIPIENT.search(tgt):
                add("EX-05", path, line, "%s <- %s" % (tgt, src),
                    "Recipient taken from caller-supplied data (%s): the system can be used to send mail to "
                    "arbitrary addresses from a trusted sender." % ", ".join(ext), "Medium", "medium")
            elif ext and CONTENT.search(tgt):
                add("EX-05", path, line, "%s <- %s" % (tgt, src),
                    "Caller-supplied text (%s) placed in an outgoing message: content/header injection, "
                    "phishing from a trusted sender; cap length, strip CR/LF." % ", ".join(ext), "Low", "medium")
            if SENSITIVE_VAR.search(src):
                add("EX-11", path, line, "%s <- %s" % (tgt, src),
                    "Sensitive personal data sent out through a connector.", "Medium", "medium")
    for el in root.iter():
        for key in ("name", "source", "expression", "correlationKey"):
            v = el.attrib.get(key, "")
            if SENSITIVE_VAR.search(v) and local(el.tag) != "input":
                add("BP-06", path, line_of(text, v[:30]), "%s=%s" % (key, v),
                    "Sensitive personal data in process variables ends up in history, Operate/Cockpit and exports.",
                    "Medium", "medium")
    # EX-04: a decision fed by caller data guards an outbound/privileged action
    for fl in flows:
        cond = "".join(c.text or "" for c in fl if local(c.tag) == "conditionExpression").strip()
        tgt = nodes.get(fl.attrib.get("targetRef"))
        if not cond or tgt is None:
            continue
        for var in feel_roots(cond):
            dec = decisions.get(brt_result.get(var, ""))
            if not dec:
                continue
            ext = sorted(dec[0] - produced)
            tdefs = [attrs(c).get("type", "") for c in tgt.iter() if local(c.tag) == "taskDefinition"]
            if ext and local(tgt.tag) in ("serviceTask", "sendTask", "intermediateThrowEvent") and tdefs:
                add("EX-04", path, line_of(text, cond), "%s -> %s (%s)" % (cond, tgt.attrib.get("name") or tgt.attrib["id"], tdefs[0]),
                    "Decision result '%s' comes from caller-supplied input (%s) and triggers this action; a caller can "
                    "choose the outcome (e.g. self-declared severity). Verify the outcome is acceptable for any caller, or derive it server-side."
                    % (var, ", ".join(ext)), "Medium", "medium")
    # BP-05: loops without an obvious counter
    graph = {}
    for fl in flows:
        graph.setdefault(fl.attrib.get("sourceRef"), []).append((fl.attrib.get("targetRef"), fl))
    state = {}

    def dfs(n):
        state[n] = 1
        for nxt, fl in graph.get(n, []):
            if state.get(nxt) == 1:
                cond = "".join(c.text or "" for c in fl)
                if not re.search(r"(?i)count|attempt|retr|loop|iteration|max", cond):
                    add("BP-05", path, line_of(text, 'id="%s"' % fl.attrib["id"]),
                        "sequenceFlow %s %s -> %s closes a loop" % (fl.attrib["id"], n, nxt),
                        "Loop without a visible counter/maximum.", "Medium", "medium")
            elif nxt not in state:
                dfs(nxt)
        state[n] = 2

    for n in list(graph):
        if n not in state:
            dfs(n)
    # BP-07: generic job types and model/worker mismatch
    for jt, line in job_types.items():
        if jt.lower() in GENERIC_TYPES:
            add("BP-07", path, line, 'type="%s"' % jt,
                "Generic job type: any client allowed to activate jobs can subscribe to it and read its variables.",
                "Medium", "high")
        elif worker_types and not jt.startswith("io.camunda:") and jt not in worker_types:
            add("BP-07", path, line, 'type="%s"' % jt, "No @JobWorker for this job type in the repository.",
                "Low", "low")
    return set(job_types)


# ---------------------------------------------------------------- Forms

def json_line(text, value):
    s = json.dumps(value)[1:-1][:40] if isinstance(value, str) else str(value)
    return line_of(text, s)


def scan_form(path, text, java_texts):
    try:
        data = json.loads(text)
    except ValueError as ex:
        add("FM-02", path, 1, str(ex)[:120], "Form JSON could not be parsed; review by hand.", "Low", "low")
        return
    java_blob = "\n".join(java_texts.values())

    def walk_node(node):
        if isinstance(node, list):
            for v in node:
                walk_node(v)
            return
        if not isinstance(node, dict):
            return
        typ, key, txt = node.get("type"), str(node.get("key", "")), node.get("text") or node.get("content")
        if isinstance(txt, str) and typ in ("text", "html", "markdown", "iframe"):
            if re.search(r"(?i)javascript:|data:text/html|<script|on\w+\s*=|<iframe", txt):
                add("FM-02", path, json_line(text, txt), txt, "Script-capable content in a form component.", "High", "high")
            elif txt.startswith("=") and feel_roots(txt):
                add("FM-02", path, json_line(text, txt), txt,
                    "Rich text built from variables: caller data rendered as markup to staff.", "Medium", "medium")
        if typ in ("iframe", "html"):
            add("FM-02", path, json_line(text, typ), '"type": "%s"' % typ, "Embedded external/HTML content component.",
                "Medium", "low")
        val = node.get("validate") if isinstance(node.get("validate"), dict) else {}
        pat = str(val.get("pattern", ""))
        if pat and NESTED_QUANTIFIER.search(pat):
            add("FM-05", path, json_line(text, pat), pat, "Regex with nested quantifier (ReDoS).", "Low", "high")
        limits = {k: v for k, v in val.items() if k in ("max", "min", "maxLength", "minLength", "pattern")}
        if limits and key:
            files = [t for t in java_texts.values() if re.search(r"\b%s\b" % re.escape(key), t)]
            enforced = any(re.search(r"@(Max|Min|Size|Pattern|DecimalMax|DecimalMin|Positive|Email)\b", t) or
                           any(str(v) in t for v in limits.values() if not isinstance(v, bool)) for t in files)
            if not enforced:
                add("FM-03", path, json_line(text, key), '"%s" validate %s' % (key, json.dumps(limits)),
                    "Limit enforced only in the browser: no matching server-side check found for '%s'%s." % (
                        key, "" if java_blob else " (no server code in scope)"), "High", "low")
        hidden = typ == "hidden" or node.get("hidden") is True
        dv = str(node.get("defaultValue", ""))
        if (hidden and (SECRET_NAME.search(key) or dv)) or TOKEN_SHAPE.search(dv) or PII_TEXT.search(dv) or \
                (SECRET_NAME.search(key) and dv):
            add("FM-04", path, json_line(text, key), "%s=%s (defaultValue)" % (key, dv),
                "Secret/personal value in a form definition; hidden fields still reach the browser.", "Medium", "medium")
        if typ in ("filepicker", "documentPreview") and "accept" not in node:
            add("FM-06", path, json_line(text, key or typ), '"type": "%s" key=%s' % (typ, key),
                "Upload without accepted types; check size/type/content limits in the worker.", "Medium", "medium")
        for v in node.values():
            if isinstance(v, (dict, list)):
                walk_node(v)

    walk_node(data)


SINK = re.compile(r"\.html\(|\.append\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\("
                  r"|\son\w+\s*=\s*[\"']|javascript:")


def scan_embedded_html(path, text):
    if not re.search(r"cam-script|camForm|cam-variable", text):
        return
    for i, line in enumerate(text.splitlines(), 1):
        if SINK.search(line):
            add("FM-01", path, i, line, "HTML/script sink in an embedded Camunda form: stored XSS against task users.",
                "High", "high")


# ---------------------------------------------------------------- main

def scan(repo):
    global REPO
    REPO = repo
    worker_types, produced, java_texts = java_context(repo)
    models = {"bpmn": [], "dmn": []}
    for p in walk(repo, suffixes={".bpmn", ".dmn"}):
        text = read(p)
        kind = p.suffix.lower()[1:]
        root = parse_xml(p, text, kind)
        if root is not None:
            models[kind].append((p, text, root))
    decisions = {}
    for _, _, root in models["dmn"]:
        decisions.update(dmn_index(root))
    brt_domains, used_types = {}, set()
    for _, _, root in models["bpmn"]:
        for el in root.iter():
            a = attrs(el)
            if local(el.tag) == "calledDecision" and decisions.get(a.get("decisionId"), (0, None))[1]:
                brt_domains[a.get("resultVariable")] = decisions[a["decisionId"]][1]
    for p, text, root in models["dmn"]:
        scan_dmn(p, text, root, brt_domains)
    for p, text, root in models["bpmn"]:
        used_types |= scan_bpmn(p, text, root, decisions, worker_types, produced)
    if models["bpmn"]:
        for jt, (p, line) in worker_types.items():
            if jt not in used_types:
                add("BP-07", p, line, "@JobWorker type %s" % jt,
                    "Worker subscribes to a job type no model in this repository uses.", "Low", "low")
    for p in walk(repo, suffixes={".form"}):
        scan_form(p, read(p), java_texts)
    for p in walk(repo, suffixes={".html", ".htm"}):
        scan_embedded_html(p, read(p))
    return findings


def main():
    repo, out = cli(sys.argv, "findings-models.json")
    kept = write_findings(scan(repo), out)
    print("scan_models: %d finding(s) -> %s" % (len(kept), out))


if __name__ == "__main__":
    main()
