#!/usr/bin/env python3
"""connector_match.py - decide, from evidence, which Camunda 8 connector (if any) replaces a Pega Connect-* rule.

No connector is named in this code. The candidates are every outbound connector in c8_9-connector-index.json (all templates
Camunda ships, discovered from camunda/connectors) plus the Marketplace listings in c8_9-marketplace-connectors.json. For each
candidate two questions are asked, in this order:

1. IDENTITY - is this the same technology?  The connector's name is split into words (words that appear in most connector
   names, such as 'connector' and 'outbound', are ignored: they are measured, not listed). The candidate qualifies only if
   EVERY remaining word is evidenced by the Pega side:
     * the words of the Pega rule type's terms (c8_9-pega-connect-kinds.json: Connect-MQ -> 'ibm mq', 'websphere mq'), and
     * words found in the rule's own values and in the records it links to (a JNDI class 'org.apache.activemq...' evidences
       'activemq'; a URL host 'hooks.slack.com' evidences 'slack').
   'RabbitMQ' is therefore never evidence for MQ, and 'ActiveMQ' is only a JMS candidate when the rule says ActiveMQ.
2. FIELDS - can its inputs be filled?  Each required input of the connector (no default) is classed as: covered by a Pega
   field (matched by the words on its label), a secret (user, password, token ...), a runtime input (message, payload ...)
   or MISSING (nothing in the Pega rule supplies it).

Verdict: one_to_one = identity complete and nothing missing; partial = identity complete but an input is missing, the
listing publishes no field list, or the Pega kind documents a difference; none = no candidate has every identity word
(the report then names related connectors and a custom-connector specification).

REST special case (search first, fall back to REST): find_dedicated() looks for a connector whose name words are all
evidenced by the endpoint URL (at least one by the host); if there is none the REST connector is used.

Usage:  connector_match.py --matrix [--camunda 8.9] [--md]     (what each Pega kind maps to, and why)
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_INDEX = os.path.join(HERE, "c8_9-connector-index.json")
DEFAULT_MARKET = os.path.join(HERE, "c8_9-marketplace-connectors.json")
DEFAULT_KINDS = os.path.join(HERE, "c8_9-pega-connect-kinds.json")
SDK_DOCS = "https://docs.camunda.io/docs/components/connectors/custom-built-connectors/connector-sdk/"
TIER_RANK = {"official": 4, "certified": 3, "partner": 2, "community": 1}
GENERIC_SHARE = 0.3  # a name word used by at least this share of connectors is not an identity word


def words(text):
    """Whole lower-case words ('ActiveMQ' -> 'activemq'): used for connector names."""
    return set(re.findall(r"[a-z0-9]+", str(text).lower()))


def evidence_words(text):
    """Words of a value, also split at camelCase and joined with the next part ('ActiveMQInitial' -> activemq, active, mq)."""
    out = set()
    for run in re.findall(r"[A-Za-z0-9]+", str(text)):
        parts = [p.lower() for p in re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+", run)]
        out.add(run.lower())
        out.update(parts)
        out.update(parts[i] + parts[i + 1] for i in range(len(parts) - 1))
    return out


def phrase_in(phrase, label_words):
    return words(phrase) <= label_words


def norm_field_name(name):
    """'pyMQServerName' -> words {mq, server, name, mqserver ...} (the py prefix is dropped)."""
    return evidence_words(re.sub(r"^py(?=[A-Z])", "", str(name)))


def condition_holds(cond, defaults, depth=0):
    """Is an element-template condition true when every property has its default value? An input whose condition is
    false by default (for example the fields of an authentication type nobody selected) is not required."""
    if not cond or depth > 20:
        return True
    if "allMatch" in cond:
        return all(condition_holds(c, defaults, depth + 1) for c in cond["allMatch"])
    if "property" not in cond:
        return True
    val = defaults.get(cond["property"])
    if "equals" in cond:
        return val == cond["equals"]
    if "oneOf" in cond:
        return val in cond["oneOf"]
    if "isEmpty" in cond:
        return (val in (None, "")) == bool(cond["isEmpty"])
    return True


def flatten(obj, path=""):
    """(property path, string value) for every non-empty scalar below obj."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from flatten(v, "%s.%s" % (path, k) if path else str(k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from flatten(v, "%s[%d]" % (path, i))
    elif obj not in (None, "", False):
        yield path, str(obj)


class Matcher:
    def __init__(self, index, market, kinds, version):
        self.version, self.kinds = version, kinds
        self.groups = kinds.get("generic_field_groups", {})
        self.cands = []
        for key, c in sorted(index.get("connectors", {}).items()):
            info = (c.get("versions") or {}).get(version)
            if not info or info.get("direction") != "outbound":
                continue
            self.cands.append({
                "key": key, "name": info["name"], "source": "official", "tier": "official", "url": info.get("source"),
                "template_id": info["template_id"], "template_version": info["template_version"], "job_type": info["job_type"],
                "description": info.get("description", ""),
                "inputs": [{"label": i.get("label") or i["binding"], "binding": i["binding"],
                            "needed": bool(i["required"]) and not i["has_value"]
                            and condition_holds(i.get("condition"), info.get("defaults") or {})} for i in info["inputs"]],
                "fields_published": True})
        for m in market.get("connectors", []):
            self.cands.append({
                "key": "marketplace:" + m["id"], "name": m["name"], "source": "marketplace", "tier": m.get("tier", "community"),
                "url": m["url"], "description": m.get("description", ""), "template_id": None, "job_type": None,
                "inputs": [{"label": i["label"], "binding": i["label"], "needed": bool(i.get("required"))}
                           for i in m.get("inputs", [])],
                "fields_published": bool(m.get("inputs"))})
        df = {}
        for c in self.cands:
            c["name_words"] = words(c["name"])
            for w in c["name_words"]:
                df[w] = df.get(w, 0) + 1
        self.generic = {w for w, n in df.items() if n >= GENERIC_SHARE * len(self.cands)}
        for c in self.cands:
            # a connector is the same technology when all the words of its display name OR of its stable file key are
            # evidenced (the display name is reworded between releases: 'REST Connector' -> 'Send a Request with REST')
            sets = [(c["name_words"] - self.generic) or c["name_words"]]
            if c["source"] == "official":
                kw = words(c["key"].replace("-", " ")) - self.generic
                if kw and kw != sets[0]:
                    sets.append(kw)
            c["identity_sets"] = sets
            c["identity"] = set().union(*sets)

    def cand(self, key):
        return next((c for c in self.cands if c["key"] == key), None)

    # ---------------------------------------------------------------------------------------------
    def kind_info(self, kind):
        k = (self.kinds.get("kinds") or {}).get(kind.upper()) or {}
        return {"terms": k.get("terms") or [kind.lower()], "fields": k.get("fields") or {}, "linked": k.get("linked") or [],
                "category": k.get("category") or [kind.lower()], "partial_reason": k.get("partial_reason"),
                "note": k.get("note"), "doc": k.get("doc"), "verified": k.get("verified", False), "known": bool(k)}

    def classify_input(self, inp, fields):
        """('covered', pega field) | ('secret', None) | ('runtime', None) | ('missing', None) for one required input.
        Only the label is read (bindings like 'authentication.username' would match every authentication field). A secret
        is recognised first; among Pega fields the longest matching phrase wins ('queue manager host' -> 'queue manager')."""
        lw = evidence_words(inp["label"]) | words(inp["label"])
        if any(phrase_in(s, lw) for s in self.groups.get("secret", [])):
            return "secret", None
        best = None
        for f, syns in fields.items():
            n = max((len(words(s)) for s in syns if phrase_in(s, lw)), default=0)
            if n and (best is None or n > best[0]):
                best = (n, f)
        if best:
            return "covered", best[1]
        if any(phrase_in(s, lw) for s in self.groups.get("runtime", [])):
            return "runtime", None
        return "missing", None

    def field_check(self, cand, fields):
        out = {"covered": [], "secret": [], "runtime": [], "missing": []}
        for inp in cand["inputs"]:
            if not inp["needed"]:
                continue
            cls, f = self.classify_input(inp, fields)
            row = {"input": inp["label"], "binding": inp["binding"]}
            if f:
                row["pega_field"] = f
            if not any(r["input"] == row["input"] for r in out[cls]):  # one template lists a label once per operation
                out[cls].append(row)
        return out

    @staticmethod
    def identity_covered(cand, evidence):
        """The first identity word set (display name, else file key) whose words are all evidenced, or None."""
        return next((st for st in cand["identity_sets"] if st <= set(evidence)), None)

    def evaluate(self, cand, kind, evidence, fields=None):
        """Identity + field verdict of one candidate. evidence: {word: where it was seen}."""
        ki = self.kind_info(kind)
        fields = ki["fields"] if fields is None else fields
        whole = self.identity_covered(cand, evidence)
        ident_words = whole or cand["identity_sets"][0]
        seen = {w: evidence[w] for w in ident_words if w in evidence}
        identity_ok = whole is not None
        res = {"candidate": {k: cand[k] for k in ("key", "name", "source", "tier", "url", "template_id", "job_type")},
               "identity": {"words": sorted(ident_words), "evidence": {w: seen[w] for w in sorted(seen)}, "ok": identity_ok},
               "fields": self.field_check(cand, fields), "reasons": []}
        res["_cand"] = cand
        if not identity_ok:
            return res
        r, f = res["reasons"], res["fields"]
        r.append("identity: every identity word %s of '%s' is evidenced (%s)"
                 % (sorted(ident_words), cand["name"], "; ".join("%s <- %s" % (w, seen[w]) for w in sorted(seen))))
        for x in f["covered"]:
            r.append("field: input '%s' is supplied by Pega field '%s'" % (x["input"], x["pega_field"]))
        if f["secret"]:
            r.append("secrets (create in Camunda, never read from Pega): " + ", ".join(x["input"] for x in f["secret"]))
        if f["runtime"]:
            r.append("runtime inputs (come from process variables): " + ", ".join(x["input"] for x in f["runtime"]))
        verdict = "one_to_one"
        if f["missing"]:
            verdict = "partial"
            r.append("MISSING: no Pega field supplies required input(s) " + ", ".join("'%s'" % x["input"] for x in f["missing"]))
        if not cand["fields_published"]:
            verdict = "partial"
            r.append("the connector's inputs are not published (Marketplace listing): field coverage cannot be verified")
        if ki["partial_reason"]:
            verdict = "partial"
            r.append("difference documented for Connect-%s: %s" % (kind, ki["partial_reason"]))
        if cand["source"] == "marketplace":
            r.append("Marketplace listing (%s tier): check Camunda version support and licence at %s" % (cand["tier"], cand["url"]))
        res["verdict"] = verdict
        return res

    def alternatives(self, kind, exclude_key=None, limit=5):
        """Connectors whose name/description share the kind's category words (related, not equivalent)."""
        cat = set()
        for c in self.kind_info(kind)["category"]:
            cat |= words(c)
        scored = []
        for c in self.cands:
            if c["key"] == exclude_key:
                continue
            n = len(cat & (words(c["name"]) | words(c["description"])))
            if n:
                scored.append((-n, -TIER_RANK[c["tier"]], c["name"], c))
        return [{"name": c["name"], "key": c["key"], "source": c["source"], "url": c["url"]}
                for _, _, _, c in sorted(scored, key=lambda t: t[:3])[:limit]]

    def custom_spec(self, kind, ki):
        names = sorted(ki["fields"]) or ["(no fields known: read them from the Pega rule form)"]
        return {"why": "no Camunda connector (official or Marketplace) matches Connect-%s: none has all its name words evidenced "
                       "by the Pega rule" % kind,
                "build_with": SDK_DOCS,
                "options": ["custom outbound connector (Connector SDK, Java)", "job worker in any language with this job type"],
                "inputs_to_carry": names, "secrets": ["credentials of the target system"],
                "pega_note": ki["note"]}

    def decide(self, kind, evidence=None, fields=None, only=None):
        """Best candidate for a Pega connector kind. evidence: {word: where}. Returns the decision dict."""
        ki = self.kind_info(kind)
        ev = dict(evidence or {})
        for t in ki["terms"]:  # the rule type is stronger evidence than an incidental value: it overwrites
            for w in evidence_words(t) | words(t):
                ev[w] = "Pega rule type Connect-%s (term '%s')" % (kind, t)
        full = []
        for c in self.cands:
            if only and not only(c):
                continue
            res = self.evaluate(c, kind, ev, fields)
            if res["identity"]["ok"]:
                full.append(res)
        order = {"one_to_one": 0, "partial": 1}
        full.sort(key=lambda r: (order[r["verdict"]], -TIER_RANK[r["candidate"]["tier"]], r["candidate"]["name"]))
        out = {"kind": kind, "pega_doc": ki["doc"], "pega_note": ki["note"], "known_kind": ki["known"]}
        if full:
            best = full[0]
            out.update({k: best[k] for k in ("verdict", "candidate", "identity", "fields", "reasons")})
            out["_cand"] = best["_cand"]
            out["other_candidates"] = [{"name": r["candidate"]["name"], "verdict": r["verdict"]} for r in full[1:]]
        else:
            out.update({"verdict": "none", "candidate": None, "reasons": [
                "no connector has every word of its name evidenced by the Pega rule (terms %s)" % ki["terms"]],
                "alternatives": self.alternatives(kind), "custom_connector": self.custom_spec(kind, ki)})
        return out

    # ---------------------------------------------------------------------------------------------
    def find_dedicated(self, url, handles_rest=lambda c: False):
        """REST rule: a connector, other than the plain HTTP ones, whose name words are all in the endpoint URL (>= 1 in the
        host). Returns an evaluate() result or None (-> use the REST connector)."""
        m = re.match(r"^(?:[a-z][a-z0-9+.-]*://)?([^/?#:]+)([^?#]*)", str(url or "").strip(), re.I)
        if not m or "{{" in m.group(1):
            return None
        host, path = evidence_words(m.group(1)), evidence_words(m.group(2))
        ev = {w: "endpoint URL path" for w in path}
        ev.update({w: "endpoint URL host" for w in host})
        best = None
        for c in self.cands:
            if handles_rest(c) or not any(st & host and st <= (host | path) for st in c["identity_sets"]):
                continue
            res = self.evaluate(c, "REST", ev, fields=self.kind_info("REST")["fields"])
            if res["identity"]["ok"] and (best is None or TIER_RANK[c["tier"]] > TIER_RANK[best["candidate"]["tier"]]):
                best = res
        return best

    def instance_evidence(self, c, cats, kind):
        """Evidence words and supplied Pega fields from the rule itself and the records it links to."""
        ki = self.kind_info(kind)
        recs = [c]
        own = [(p, v) for p, v in flatten(c.get("properties") or {})]
        values = {v.upper() for _, v in own}
        for cat in cats.values():
            for r in cat:
                cls = (r.get("class") or "").upper()
                if r is not c and any(t.upper() in cls for t in ki["linked"]) and \
                        r["name"].split(" ")[-1].upper() in values:
                    recs.append(r)
        ev, supplied = {}, {}
        for r in recs:
            where = "" if r is c else "linked record %s: " % r["name"]
            for p, v in flatten(r.get("properties") or {}):
                if len(v) <= 200:
                    for w in evidence_words(v):
                        ev.setdefault(w, "%svalue of property %s" % (where, p))
                pw = norm_field_name(p.split(".")[-1])
                for f, syns in ki["fields"].items():
                    if f not in supplied and any(phrase_in(s, pw) for s in syns):
                        supplied[f] = {"where": where + p, "value": v}
        return ev, supplied


def load(version, index=DEFAULT_INDEX, market=DEFAULT_MARKET, kinds=DEFAULT_KINDS):
    """Matcher for one Camunda minor version, or None when the index is missing (the caller keeps its fixed mapping)."""
    try:
        with open(index, encoding="utf-8") as f:
            idx = json.load(f)
        if version not in idx.get("tags", {}):
            return None
        with open(market, encoding="utf-8") as f:
            mk = json.load(f)
        with open(kinds, encoding="utf-8") as f:
            kd = json.load(f)
    except (OSError, ValueError):
        return None
    return Matcher(idx, mk, kd, version)


def channel_key(name):
    """'MobilePush' -> 'MOBILEPUSH' (the key of a Pega notification channel in the kinds file)."""
    return re.sub(r"[^A-Za-z0-9]", "", str(name)).upper()


def channel_support(m, channels):
    """Decision per Pega notification channel other than e-mail. `channels`: {name: channel record}. A channel the rule
    switches off (pyEnableChannel false) is skipped. m may be None (index missing): the rows then say 'unknown'."""
    rows = []
    for name, rec in sorted((channels or {}).items()):
        if name.upper() == "EMAIL" or str((rec or {}).get("pyEnableChannel")).lower() == "false":
            continue
        if m is None:
            rows.append({"channel": name, "verdict": "unknown", "connector": None, "related": [], "custom_connector": None})
            continue
        d = m.decide(channel_key(name))
        c = d["candidate"]
        rows.append({"channel": name, "verdict": d["verdict"], "connector": c and c["name"],
                     "tier": c and c["source"], "reasons": d["reasons"], "related": [a["name"] for a in d.get("alternatives", [])],
                     "custom_connector": d.get("custom_connector")})
    return rows


def channel_note(rows):
    """One sentence per channel for the mapping notes."""
    out = []
    for r in rows:
        if r["verdict"] == "none":
            out.append("Channel %s is not converted (only e-mail is): no Camunda connector matches it. Related, not equivalent: %s. "
                       "Build a custom connector or job worker (%s), or call your own service with the REST connector."
                       % (r["channel"], ", ".join(r["related"]) or "none", SDK_DOCS))
        elif r["verdict"] == "unknown":
            out.append("Channel %s is not converted (only e-mail is); the connector index is missing, so no connector was looked up."
                       % r["channel"])
        else:
            out.append("Channel %s is not converted (only e-mail is); %s (%s) matches it%s: add a task for it."
                       % (r["channel"], r["connector"], r["tier"], " with gaps" if r["verdict"] == "partial" else ""))
    return out


def support_matrix(m):
    """Kind-level decision for every kind in the kinds file (no rule data): what maps directly and what needs a custom connector."""
    rows = []
    for kind in sorted(m.kinds.get("kinds", {})):
        d = m.decide(kind)
        d.pop("_cand", None)
        rows.append(d)
    return rows


def matrix_markdown(rows):
    lines = ["| Pega rule | Camunda connector | Verdict | Why |", "|---|---|---|---|"]
    label = {"one_to_one": "direct (one-to-one)", "partial": "direct, with gaps", "none": "CUSTOM CONNECTOR needed"}
    for d in rows:
        cand = d["candidate"]
        who = "%s (%s)" % (cand["name"], cand["source"]) if cand else "-"
        why = d["reasons"][0] if d["verdict"] == "none" else "; ".join(
            x for x in d["reasons"] if x.startswith(("MISSING", "difference", "the connector's inputs")) ) or d["reasons"][0]
        lines.append("| Connect-%s | %s | %s | %s |" % (d["kind"], who, label[d["verdict"]], why.replace("|", "/")))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--matrix", action="store_true", required=True, help="print the decision for every Pega kind")
    ap.add_argument("--camunda", default="8.9")
    ap.add_argument("--md", action="store_true", help="markdown table instead of JSON")
    a = ap.parse_args(argv)
    m = load(a.camunda)
    if m is None:
        print("error: index/market/kinds files missing or Camunda %s not in the index (run c8_9_connector_index.py)" % a.camunda,
              file=sys.stderr)
        return 2
    rows = support_matrix(m)
    print(matrix_markdown(rows) if a.md else json.dumps(rows, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
