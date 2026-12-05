#!/usr/bin/env python3
"""build_report.py - developer report (Markdown + HTML + PDF) from merged findings and controls.

Usage:
  python3 build_report.py --findings out/findings.json --controls out/controls.json
      [--inventory out/inventory.json] [--tools out/tools.json] --repo <repo>
      --out-dir out [--name security-review] [--formats md,html,pdf]

The report is built from one block model so the three formats always say the same thing.
The PDF writer is pure Python (no browser, pandoc or fonts needed): A4, Helvetica/Courier, WinAnsi text.
"""
import argparse
import datetime
import html
import json
import re
import sys
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rules import AUTH_RULES, RULES  # noqa: E402

SEV_ORDER = ["Critical", "High", "Medium", "Low"]
SEV_RGB = {"Critical": (0.62, 0.05, 0.10), "High": (0.80, 0.30, 0.00), "Medium": (0.65, 0.50, 0.00),
           "Low": (0.25, 0.40, 0.60)}
AREAS = [("Java / Spring job workers", "JW-"), ("BPMN process models", "BP-"), ("DMN decision tables", "DM-"),
         ("Forms", "FM-"), ("Platform and pipeline", "PL-"), ("Beyond the source report (extension)", "EX-")]


def load(p, default):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8")) if p and Path(p).exists() else default
    except ValueError:
        return default


# ---------------------------------------------------------------- block model

def applicability(inv):
    has = {k: bool(inv.get(k)) for k in ("java", "workers", "bpmn", "dmn", "form", "html", "frontend", "config", "build",
                                         "docker")}
    line = inv.get("camunda_line")

    def applies(rule):
        p = rule[:3]
        if p == "JW-":
            return has["java"] or (has["workers"] and rule in ("JW-01", "JW-02", "JW-03", "JW-04", "JW-05", "JW-11", "JW-14")) or (rule in ("JW-06", "JW-18", "JW-19") and (has["config"] or has["build"]))
        if p == "BP-":
            return has["bpmn"]
        if p == "DM-":
            return has["dmn"]
        if p == "FM-":
            return has["form"] or has["html"] if rule != "FM-07" else has["frontend"]
        if rule in ("PL-01", "PL-02"):
            return line in (None, "camunda7", "mixed")
        if rule == "PL-06":
            return line in (None, "camunda7", "mixed") or has["java"]
        if rule == "PL-03":
            return line in (None, "camunda8", "mixed")
        if rule == "PL-05":
            return has["docker"]
        return True
    return applies


def area_rules(area):
    """'DM-03' / 'BP-01, DM-02' / 'FM-01..07' / 'JW-01..JW-05' -> list of rule IDs (empty for free text)."""
    ids = []
    for m in re.finditer(r"\b([A-Z]{2})-(\d{2})(?:\s*\.\.\s*(?:[A-Z]{2}-)?(\d{2}))?", area or ""):
        lo, hi = int(m.group(2)), int(m.group(3) or m.group(2))
        ids += ["%s-%02d" % (m.group(1), n) for n in range(lo, hi + 1) if "%s-%02d" % (m.group(1), n) in RULES]
    return ids


def blocks(data, controls, inv, tools, repo, name):
    gone = {(d.get("control"), d.get("file")) for d in data.get("controls_dismissed", [])}
    controls = [c for c in controls if (c["control"], c["file"]) not in gone and (c["control"], None) not in gone]
    auth_in_scope = data.get("scope", {}).get("auth", False)
    if not auth_in_scope:  # do not credit or discuss controls that only concern authentication/authorization
        controls = [c for c in controls if not set(c["mitigates"]) <= AUTH_RULES]
    counter = [0]

    def h2(title):
        counter[0] += 1
        return ("h2", "%d. %s" % (counter[0], title))
    fs = data.get("findings", [])
    active = [f for f in fs if not f.get("suppressed") and f.get("status") != "LIKELY-FALSE-POSITIVE"]
    dismissed = [f for f in fs if f.get("status") == "LIKELY-FALSE-POSITIVE"]
    suppressed = [f for f in fs if f.get("suppressed")]
    blockers = [f for f in active if f.get("gate")]
    applies = applicability(inv)
    skipped = tools.get("skipped", [])
    B = []
    B.append(("title", "Security review: %s" % name))
    B.append(("kv", [("Project", str(repo)), ("Date", datetime.date.today().isoformat()),
                     ("Engine", ", ".join(inv.get("engines", [])) or "not detected"),
                     ("Camunda", "%s %s" % (inv.get("camunda_line") or "not detected", inv.get("camunda_version") or "")),
                     ("Gate", "BLOCK (%d blocking finding%s)" % (len(blockers), "" if len(blockers) == 1 else "s")
                      if blockers else "PASS"),
                     ("Tools run", ", ".join(tools.get("ran", [])) or "stdlib scanners only"),
                     ("Tools not run", ", ".join(s["tool"] for s in skipped) or "none")]))
    B.append(h2("Summary"))
    if data.get("summary"):
        B.append(("p", data["summary"]))
    else:
        B.append(("p", "%d open finding(s) (%s), %d control(s) observed, %d dismissed as false positives, %d suppressed. "
                       "Findings are untriaged unless a status is shown; severities are defaults from the rule catalogue."
                  % (len(active), ", ".join("%d %s" % (sum(f["severity"] == s for f in active), s) for s in SEV_ORDER),
                     len(controls), len(dismissed), len(suppressed))))
    rows = []
    for area, prefix in AREAS:
        af = [f for f in active if f["rule"].startswith(prefix)]
        ac = [c for c in controls if any(m.startswith(prefix) for m in c["mitigates"])]
        rows.append([area] + [str(sum(f["severity"] == s for f in af)) for s in SEV_ORDER] + [str(len(ac))])
    B.append(("table", ["Area", "Critical", "High", "Medium", "Low", "Controls"], rows, [34, 11, 11, 11, 11, 12]))
    B.append(h2("Security controls in place"))
    B.append(("p", "What the code already does well. Each control lists the rules it mitigates, so a finding can be "
                   "weighed against the controls around it."))
    if controls:
        B.append(("table", ["Control", "Where", "Mitigates"],
                  [[c["title"] + (" (x%d)" % c["count"] if c.get("count", 1) > 1 else ""), "%s:%d" % (c["file"], c["line"]),
                    " ".join(c["mitigates"])] for c in controls], [48, 36, 16]))
    else:
        B.append(("p", "No positive controls were detected automatically."))
    B.append(h2("Findings (blocking first)"))
    if not active:
        B.append(("p", "No open findings."))
    for n, f in enumerate(active, 1):
        meta = RULES.get(f["rule"], {})
        B.append(("finding_head", "%d. %s %s" % (n, f["rule"], meta.get("title", "")), f["severity"]))
        kv = [("Location", "%s:%d" % (f["file"], f["line"])),
              ("Status", "%s, confidence %s%s" % (f.get("status", "UNTRIAGED"), f.get("confidence", "medium"),
                                                  ", BLOCKS RELEASE (%s)" % f["gate"] if f.get("gate") else "")),
              ("Source", "%s, %s, detected by %s" % (meta.get("cwe", ""), "beyond the source report"
                                                    if f.get("source") == "extension" else "source report",
                                                    f.get("detector", "")))]
        if f.get("severity_change"):
            kv.append(("Severity change", f["severity_change"]))
        if f.get("detail"):
            kv.append(("Seen", f["detail"]))
        B.append(("kv", kv))
        B.append(("code", f["evidence"]))
        B.append(("p", f.get("why_it_matters") or f["message"]))
        if f.get("data_flow"):
            B.append(("p", "Data flow: " + f["data_flow"]))
        B.append(("p", "Fix: " + (f.get("fix") or "%s (details: references/%s.md, %s)" % (
            meta.get("fix", "see the rule reference"), meta.get("ref", "rule-catalogue"), f["rule"]))))
    B.append(h2("Coverage: every rule checked"))
    B.append(("p", "N/A = the artifact type is not in this repository. 'Not checked' = the rule needs a tool or a "
                   "manual step that did not run."))
    by_rule = {}
    for f in active:
        by_rule.setdefault(f["rule"], []).append(f)
    manual = {}
    for m in data.get("manual_review", []):
        for rid in area_rules(m.get("area")):
            manual.setdefault(rid, m)
    cov = []
    for rid, meta in RULES.items():
        if rid in AUTH_RULES and not auth_in_scope:
            res = "Out of scope (authentication/authorization)"
        elif by_rule.get(rid):
            res = "%d finding(s)" % len(by_rule[rid])
        elif not applies(rid):
            res = "N/A"
        elif rid in ("JW-18", "PL-03", "FM-07") and any(s["tool"] in ("osv-scanner", "trivy") for s in skipped) \
                and not any(t in tools.get("ran", []) for t in ("osv-scanner", "trivy")):
            res = "Partly checked (offline floors only)"
        elif rid in manual:
            res = manual[rid].get("result", "Reviewed")
        elif "agent" in meta["detection"] and rid not in data.get("agent_reviewed", []) and not data.get("summary"):
            res = "No finding (agent review pending)"
        else:
            res = "No finding"
        cov.append([rid, meta["title"], meta["severity"], res])
    B.append(("table", ["ID", "Check", "Default", "Result"], cov, [9, 57, 11, 23]))
    ext = [f for f in active if f.get("source") == "extension"]
    B.append(h2("Issues beyond the source report"))
    B.append(("p", "EX-* rules cover gaps in the Camunda pre-production report: business-flow abuse, outbound message "
                   "injection, untyped request bodies and resource limits, "
                   "connector security, caller-supplied identifiers, audit integrity, personal data lifecycle, poison "
                   "jobs, front-end hardening, supply chain, repository hygiene, security tests, message correlation "
                   "and fail-open defaults. %d such finding(s) in this run." % len(ext)))
    if dismissed:
        B.append(h2("Dismissed as likely false positives"))
        B.append(("table", ["ID", "Location", "Reason"], [[f["rule"], "%s:%d" % (f["file"], f["line"]),
                                                         f.get("reason", "")] for f in dismissed], [10, 40, 50]))
    if suppressed:
        B.append(h2("Suppressed (approved exceptions)"))
        B.append(("table", ["ID", "Location", "Approved by / expires", "Reason"],
                  [[f["rule"], "%s:%d" % (f["file"], f["line"]), "%s / %s" % (f["suppression"]["approved_by"],
                                                                            f["suppression"]["expires"]),
                    f["suppression"]["reason"]] for f in suppressed], [10, 34, 24, 32]))
    if data.get("manual_review"):
        B.append(h2("Manual review"))
        B.append(("table", ["Area", "Result", "Notes"], [[m.get("area", ""), m.get("result", ""), m.get("notes", "")]
                                                        for m in data["manual_review"]], [20, 30, 50]))
    if data.get("controls_dismissed"):
        B.append(("p", "Controls not credited after review: " + "; ".join(
            "%s in %s (%s)" % (d.get("control"), d.get("file") or "all files", d.get("reason", ""))
            for d in data["controls_dismissed"])))
    B.append(h2("Not checked"))
    nc = ["%s: %s" % (s["tool"], s["reason"]) for s in skipped]
    for extra in data.get("not_checked", []):
        if not any(s["tool"] in extra for s in skipped):  # agent lines that repeat a skipped tool are dropped
            nc.append(extra)
    if not auth_in_scope:
        nc.append("Authentication and authorization (login, roles, object ownership, cluster client credentials, user "
                  "task assignment): out of scope for this review; assumed to be handled by the platform "
                  "(re-run with --include-auth to include them).")
    nc += inv.get("coverage_notes", [])
    nc += ["Runtime configuration outside the repository (cluster settings, secret stores, network rules).",
           "CVEs published after this scan; re-run dependency scanning nightly."]
    if inv.get("skipped_files"):
        nc.append("Files skipped (too large): " + ", ".join(inv["skipped_files"][:10]))
    B.append(("bullets", nc))
    if data.get("notes"):
        B.append(h2("Merge notes"))
        B.append(("bullets", data["notes"]))
    B.append(("h2", "Method"))
    B.append(("p", "Deterministic scanners first (scan_models, scan_java, scan_config, detect_controls and any installed "
                   "Semgrep/gitleaks/OSV/Trivy), then agent triage of each finding against the code (CONFIRMED / "
                   "LIKELY-FALSE-POSITIVE / NEEDS-HUMAN) and the manual-review checklist. Every finding cites a real "
                   "file:line and quoted line; secrets are cut to at most 4 characters. Gate: new, unsuppressed "
                   "Critical/High findings block; 'Block if confirmed' rules block only when CONFIRMED or NEEDS-HUMAN."))
    return B


# ---------------------------------------------------------------- Markdown / HTML

def md_cell(s):
    return str(s).replace("|", "\\|").replace("\n", " ")


def to_md(B):
    out = []
    for b in B:
        k = b[0]
        if k == "title":
            out += ["# " + b[1], ""]
        elif k == "h2":
            out += ["## " + b[1], ""]
        elif k == "finding_head":
            out += ["### %s - %s" % (b[1], b[2]), ""]
        elif k == "p":
            out += [b[1], ""]
        elif k == "kv":
            out += ["- **%s:** %s" % (md_cell(x), md_cell(y)) for x, y in b[1]] + [""]
        elif k == "code":
            out += ["```", b[1], "```", ""]
        elif k == "bullets":
            out += ["- " + md_cell(x) for x in b[1]] + [""]
        elif k == "table":
            out += ["| " + " | ".join(b[1]) + " |", "|" + "---|" * len(b[1])]
            out += ["| " + " | ".join(md_cell(c) for c in r) + " |" for r in b[2]] + [""]
    return "\n".join(out)


CSS = """body{font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1d1d1f;max-width:960px;margin:24px auto;padding:0 16px;background:#fff}
h1{font-size:24px;border-bottom:2px solid #1d1d1f;padding-bottom:6px}h2{font-size:18px;margin-top:28px;border-bottom:1px solid #ddd}
h3{font-size:15px;margin:22px 0 4px}table{border-collapse:collapse;width:100%;margin:8px 0;font-size:12.5px}
th,td{border:1px solid #d0d0d0;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f2f2f2}
pre{background:#f6f6f6;border:1px solid #e3e3e3;padding:6px 8px;white-space:pre-wrap;word-break:break-word;font-size:12px}
.sev{display:inline-block;color:#fff;border-radius:3px;padding:0 6px;font-size:12px;margin-left:6px}
.Critical{background:#9e0d1a}.High{background:#cc4d00}.Medium{background:#a68000}.Low{background:#406699}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:4px 0}dt{font-weight:600}dd{margin:0}
@media print{body{margin:0;max-width:none}h3{break-after:avoid}pre,table{break-inside:avoid}}"""


def to_html(B, title):
    e = html.escape
    out = ["<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" "
           "content=\"width=device-width,initial-scale=1\"><title>%s</title><style>%s</style></head><body>" % (e(title), CSS)]
    for b in B:
        k = b[0]
        if k == "title":
            out.append("<h1>%s</h1>" % e(b[1]))
        elif k == "h2":
            out.append("<h2>%s</h2>" % e(b[1]))
        elif k == "finding_head":
            out.append("<h3>%s<span class=\"sev %s\">%s</span></h3>" % (e(b[1]), e(b[2]), e(b[2])))
        elif k == "p":
            out.append("<p>%s</p>" % e(b[1]))
        elif k == "kv":
            out.append("<dl>%s</dl>" % "".join("<dt>%s</dt><dd>%s</dd>" % (e(x), e(str(y))) for x, y in b[1]))
        elif k == "code":
            out.append("<pre>%s</pre>" % e(b[1]))
        elif k == "bullets":
            out.append("<ul>%s</ul>" % "".join("<li>%s</li>" % e(str(x)) for x in b[1]))
        elif k == "table":
            out.append("<table><thead><tr>%s</tr></thead><tbody>%s</tbody></table>" % (
                "".join("<th>%s</th>" % e(h) for h in b[1]),
                "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % e(str(c)) for c in r) for r in b[2])))
    out.append("</body></html>")
    return "\n".join(out)


# ---------------------------------------------------------------- PDF (stdlib)

_HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278] + [556] * 10 + \
        [278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
         667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556,
         278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
         260, 334, 584]
FONTS = {"F1": "Helvetica", "F2": "Helvetica-Bold", "F3": "Courier"}
PAGE_W, PAGE_H, MARGIN = 595.28, 841.89, 50


def pdf_text(s):
    s = str(s).replace("\u2013", "-").replace("\u2014", "-").replace("\u2019", "'").replace("\u201c", '"') \
        .replace("\u201d", '"').replace("\u2192", "->").replace("\u2026", "...")
    s = s.encode("cp1252", "replace").decode("cp1252")
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def text_width(s, font, size):
    if font == "F3":
        return 0.6 * size * len(s)
    w = sum(_HELV[ord(c) - 32] if 32 <= ord(c) < 127 else 556 for c in s)
    return w * size / 1000.0 * (1.06 if font == "F2" else 1.0)


def wrap(s, font, size, width):
    lines = []
    for para in str(s).split("\n"):
        cur = ""
        for word in re.split(r"(\s+)", para):
            if not word:
                continue
            trial = cur + word
            if text_width(trial, font, size) <= width or not cur.strip():
                while text_width(trial, font, size) > width and len(trial) > 1:  # hard-break long tokens
                    cut = max(1, int(len(trial) * width / max(text_width(trial, font, size), 1)))
                    lines.append(trial[:cut])
                    trial = trial[cut:]
                cur = trial
            else:
                lines.append(cur.rstrip())
                cur = word.lstrip()
        lines.append(cur.rstrip())
    return lines or [""]


class PDF:
    def __init__(self, title):
        self.title, self.pages, self.ops, self.y = title, [], [], 0
        self.new_page()

    def new_page(self):
        if self.ops:
            self.pages.append(self.ops)
        self.ops, self.y = [], PAGE_H - MARGIN

    def need(self, h):
        if self.y - h < MARGIN + 20:
            self.new_page()

    def text(self, x, y, s, font="F1", size=9.5, rgb=(0, 0, 0)):
        self.ops.append("BT %.3f %.3f %.3f rg /%s %.1f Tf %.2f %.2f Td (%s) Tj ET" % (rgb + (font, size, x, y, pdf_text(s))))

    def rect(self, x, y, w, h, fill=None, stroke=None):
        op = []
        if fill:
            op.append("%.3f %.3f %.3f rg" % fill)
        if stroke:
            op.append("%.3f %.3f %.3f RG 0.5 w" % stroke)
        op.append("%.2f %.2f %.2f %.2f re %s" % (x, y, w, h, "B" if fill and stroke else ("f" if fill else "S")))
        self.ops.append(" ".join(op))

    def para(self, s, font="F1", size=9.5, gap=4, rgb=(0, 0, 0), indent=0):
        lh = size * 1.32
        for ln in wrap(s, font, size, PAGE_W - 2 * MARGIN - indent):
            self.need(lh)
            self.y -= lh
            self.text(MARGIN + indent, self.y, ln, font, size, rgb)
        self.y -= gap

    def table(self, headers, rows, ratios, size=8):
        total = PAGE_W - 2 * MARGIN
        widths = [total * r / float(sum(ratios)) for r in ratios]
        lh = size * 1.3

        def row(cells, font, fill):
            wrapped = [wrap(c, font, size, w - 6) for c, w in zip(cells, widths)]
            h = max(len(w) for w in wrapped) * lh + 4
            if self.y - h < MARGIN + 20:
                self.new_page()
                if font != "F2":
                    row(headers, "F2", (0.93, 0.93, 0.93))
            x = MARGIN
            for w, lines in zip(widths, wrapped):
                self.rect(x, self.y - h, w, h, fill=fill, stroke=(0.75, 0.75, 0.75))
                for i, ln in enumerate(lines):
                    self.text(x + 3, self.y - (i + 1) * lh, ln, font, size)
                x += w
            self.y -= h
        self.need(lh * 3)
        row(headers, "F2", (0.93, 0.93, 0.93))
        for r in rows:
            row([str(c) for c in r], "F1", None)
        self.y -= 8

    def code(self, s, size=8):
        lines = wrap(s, "F3", size, PAGE_W - 2 * MARGIN - 12)
        lh = size * 1.3
        h = len(lines) * lh + 8
        self.need(h)
        self.rect(MARGIN, self.y - h, PAGE_W - 2 * MARGIN, h, fill=(0.96, 0.96, 0.96), stroke=(0.85, 0.85, 0.85))
        for i, ln in enumerate(lines):
            self.text(MARGIN + 6, self.y - 4 - (i + 1) * lh + 2, ln, "F3", size)
        self.y -= h + 5

    def render(self, B):
        for b in B:
            k = b[0]
            if k == "title":
                self.para(b[1], "F2", 18, 8)
                self.ops.append("0 0 0 RG 1.2 w %.2f %.2f m %.2f %.2f l S" % (MARGIN, self.y + 2, PAGE_W - MARGIN, self.y + 2))
                self.y -= 6
            elif k == "h2":
                self.need(60)
                self.y -= 8
                self.para(b[1], "F2", 13, 4)
            elif k == "finding_head":
                self.need(90)
                self.y -= 4
                label = " %s " % b[2]
                self.para(b[1], "F2", 10.5, 1)
                w = text_width(label, "F2", 8)
                self.rect(MARGIN, self.y - 11, w + 2, 11, fill=SEV_RGB.get(b[2], (0.3, 0.3, 0.3)))
                self.text(MARGIN + 1, self.y - 8.5, label, "F2", 8, (1, 1, 1))
                self.y -= 15
            elif k == "p":
                self.para(b[1])
            elif k == "kv":
                for x, y in b[1]:
                    self.para("%s: %s" % (x, y), "F1", 9, 0)
                self.y -= 3
            elif k == "code":
                self.code(b[1])
            elif k == "bullets":
                for x in b[1]:
                    self.para("- " + str(x), indent=6, gap=1)
                self.y -= 3
            elif k == "table":
                self.table(b[1], b[2], b[3])
        self.pages.append(self.ops)

    def bytes(self):
        objs = []

        def obj(body):
            objs.append(body)
            return len(objs)
        font_ids = {k: obj("<< /Type /Font /Subtype /Type1 /BaseFont /%s /Encoding /WinAnsiEncoding >>" % v)
                    for k, v in FONTS.items()}
        pages_id = len(objs) + 1 + 2 * len(self.pages)
        kids = []
        n = len(self.pages)
        for i, ops in enumerate(self.pages, 1):
            footer = "BT 0.4 0.4 0.4 rg /F1 7.5 Tf %.2f 25 Td (%s) Tj ET BT 0.4 0.4 0.4 rg /F1 7.5 Tf %.2f 25 Td (Page %d of %d) Tj ET" % (
                MARGIN, pdf_text(self.title), PAGE_W - MARGIN - 50, i, n)
            data = zlib.compress(("\n".join(ops + [footer])).encode("latin-1"))
            objs.append(("stream", data))
            cid = len(objs)
            kids.append(obj("<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.2f %.2f] /Contents %d 0 R "
                            "/Resources << /Font << %s >> >> >>" % (pages_id, PAGE_W, PAGE_H, cid,
                                                                    " ".join("/%s %d 0 R" % (k, v) for k, v in font_ids.items()))))
        obj("<< /Type /Pages /Kids [%s] /Count %d >>" % (" ".join("%d 0 R" % k for k in kids), n))
        info = obj("<< /Title (%s) /Producer (camunda-security-review) >>" % pdf_text(self.title))
        cat = obj("<< /Type /Catalog /Pages %d 0 R >>" % pages_id)
        out, offsets = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"), []
        for i, body in enumerate(objs, 1):
            offsets.append(len(out))
            if isinstance(body, tuple):
                out += b"%d 0 obj\n<< /Length %d /Filter /FlateDecode >>\nstream\n" % (i, len(body[1])) + body[1] + \
                    b"\nendstream\nendobj\n"
            else:
                out += ("%d 0 obj\n%s\nendobj\n" % (i, body)).encode("latin-1")
        xref = len(out)
        out += ("xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)).encode()
        out += "".join("%010d 00000 n \n" % o for o in offsets).encode()
        out += ("trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
            len(objs) + 1, cat, info, xref)).encode()
        return bytes(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--findings", required=True)
    ap.add_argument("--controls")
    ap.add_argument("--inventory")
    ap.add_argument("--tools")
    ap.add_argument("--repo", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--name", default="security-review")
    ap.add_argument("--formats", default="md,html,pdf")
    a = ap.parse_args()
    data = load(a.findings, {})
    if isinstance(data, list):
        data = {"findings": data}
    B = blocks(data, load(a.controls, []), load(a.inventory, {}), load(a.tools, {}), Path(a.repo).resolve(),
               Path(a.repo).resolve().name)
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    title = "Security review: %s" % Path(a.repo).resolve().name
    written = []
    for fmt in a.formats.split(","):
        p = out / ("%s.%s" % (a.name, fmt.strip()))
        if fmt == "md":
            p.write_text(to_md(B), encoding="utf-8")
        elif fmt == "html":
            p.write_text(to_html(B, title), encoding="utf-8")
        elif fmt == "pdf":
            pdf = PDF(title)
            pdf.render(B)
            p.write_bytes(pdf.bytes())
        else:
            continue
        written.append(str(p))
    print("build_report: " + ", ".join(written))


if __name__ == "__main__":
    main()
