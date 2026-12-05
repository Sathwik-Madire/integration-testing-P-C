#!/usr/bin/env python3
"""merge_report.py - merge scanner outputs, apply suppressions/baseline/triage, gate, write SARIF.

Usage:
  python3 merge_report.py --repo <repo> --inputs out/findings-*.json
      [--semgrep semgrep.json] [--gitleaks gitleaks.json] [--osv osv.json] [--trivy trivy.json] [--sarif-in x.sarif ...]
      [--suppress suppressions.json] [--baseline baseline.json] [--triage triage.json]
      --out findings.json [--sarif results.sarif] [--write-baseline new-baseline.json]

suppressions.json: [{"rule","file","line" (or "fingerprint"),"reason","approved_by","expires": "YYYY-MM-DD"}]  (expiry <= 90 days ahead;
                    one entry silences the one finding it names, not every finding of the rule in that file)
Signed mode (Studio's public key or the project's attestation exists, see .claude/skills/orkest-core/scripts/signed_records.js): a triage dismissal or downgrade
of a Critical/High finding, and a suppression of one, count only when <repo>/security/studio-decisions.jsonl holds a Studio-signed record for
that exact finding; `approved_by` is then not trusted. Without Studio nothing changes.
baseline.json:     a previous findings.json (or --write-baseline output); matching findings are not "new".
triage.json:       {"findings": [{"rule","file","line","status","reason","severity"?,"confidence"?,
                                  "data_flow"?,"why_it_matters"?,"fix"?}],
                    "added": [ same + "evidence" (must exist at file:line) + "message" ],
                    "summary": "...", "not_checked": ["..."],
                    "manual_review": [{"area": "DM-03" | "BP-01, DM-02" | "FM-01..07" | free text, "result","notes"}],
                    "controls_dismissed": [{"control","file","reason"}]}
Exit code: 1 when the gate blocks (see references/severity-and-gating.md), else 0.
"""
import argparse
import datetime
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import read, redact  # noqa: E402
from rules import AUTH_RULES, RULES  # noqa: E402

ORDER = {"Critical": 0, "High": 1, "Medium": 2, "Low": 3}
STATUSES = ("CONFIRMED", "LIKELY-FALSE-POSITIVE", "NEEDS-HUMAN", "UNTRIAGED")
KEEPS_BLOCKING = ("CONFIRMED", "NEEDS-HUMAN", "UNTRIAGED")  # any other status dismisses a finding
SIGNED_TOOL = Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]) / ".claude" / "skills" / "orkest-core" / "scripts" / "signed_records.js"
SEMGREP_SEV = {"ERROR": "High", "WARNING": "Medium", "INFO": "Low"}


class Signed:
    """Studio-signed person decisions (.claude/skills/orkest-core/scripts/signed_records.js, called with a list-argument subprocess, never a shell).

    Without that tool in the repository (this skill used on its own) there is no Studio and nothing is required. With it, a missing `node` or an unreadable
    answer counts as signed mode and no decision verifies: fail closed."""

    def __init__(self, repo):
        self.repo = Path(repo).resolve()
        self.node = shutil.which("node")
        self.mode = self._mode()

    def _run(self, *args):
        try:
            return subprocess.run([self.node, str(SIGNED_TOOL), *args], capture_output=True, text=True, timeout=60).returncode
        except (OSError, subprocess.SubprocessError):
            return 1

    def _mode(self):
        if not SIGNED_TOOL.is_file():
            return False
        return True if not self.node else self._run("status", "--project", str(self.repo)) != 3

    def ok(self, rule, file, line, disposition, reason):
        """True when Studio signed exactly this decision. Only asked in signed mode."""
        if not self.node:
            return False
        return self._run("verify-triage", "--project", str(self.repo), "--rule", str(rule), "--file", str(file), "--line", str(line),
                         "--disposition", str(disposition), "--reason", str(reason)) == 0


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8")) if path and Path(path).exists() else None


def norm(rule, sev, file, line, evidence, message, detector, confidence="medium", **extra):
    meta = RULES.get(rule, {})
    f = {"rule": rule, "severity": sev if sev in ORDER else meta.get("severity", "Medium"), "file": file,
         "line": int(line or 0), "evidence": redact(" ".join(str(evidence or "").split()))[:200], "message": message,
         "confidence": confidence, "detector": detector, "source": meta.get("source", "external")}
    f.update(extra)
    return f


def from_semgrep(doc):
    for r in (doc or {}).get("results", []):
        meta = r.get("extra", {}).get("metadata", {})
        rule = meta.get("rule-ref") or "SG:" + r["check_id"].split(".")[-1]
        yield norm(rule, RULES.get(rule, {}).get("severity") or SEMGREP_SEV.get(r["extra"].get("severity")),
                   r["path"], r["start"]["line"], r["extra"].get("lines", ""), r["extra"]["message"], "semgrep", "high")


def from_gitleaks(doc):
    for r in doc or []:
        yield norm("JW-06", "High", r.get("File"), r.get("StartLine"), r.get("Match") or r.get("Secret", "")[:4],
                   "gitleaks: %s" % r.get("Description", r.get("RuleID")), "gitleaks", "high")


def from_osv(doc):
    for res in (doc or {}).get("results", []):
        src = res.get("source", {}).get("path", "")
        for pkg in res.get("packages", []):
            p = pkg.get("package", {})
            for v in pkg.get("vulnerabilities", []):
                sev = "High"
                for s in v.get("database_specific", {}).get("severity", "").split():
                    sev = {"CRITICAL": "Critical", "HIGH": "High", "MODERATE": "Medium", "LOW": "Low"}.get(s, sev)
                rule = "FM-07" if p.get("ecosystem") == "npm" else "JW-18"
                yield norm(rule, sev, src, 1, "%s %s" % (p.get("name"), p.get("version")),
                           "%s: %s" % (v.get("id"), v.get("summary", "")), "osv-scanner", "high")


def from_trivy(doc):
    for res in (doc or {}).get("Results", []):
        for v in res.get("Vulnerabilities", []) or []:
            yield norm("JW-18", v.get("Severity", "HIGH").title(), res.get("Target", ""), 1,
                       "%s %s" % (v.get("PkgName"), v.get("InstalledVersion")),
                       "%s: %s (fixed in %s)" % (v.get("VulnerabilityID"), v.get("Title", ""), v.get("FixedVersion", "?")),
                       "trivy", "high")
        for m in res.get("Misconfigurations", []) or []:
            yield norm("PL-05", m.get("Severity", "MEDIUM").title(), res.get("Target", ""),
                       m.get("CauseMetadata", {}).get("StartLine", 1), m.get("Title"), m.get("Message"), "trivy", "high")


def from_sarif(doc):
    for run in (doc or {}).get("runs", []):
        tool = run.get("tool", {}).get("driver", {}).get("name", "sarif")
        for r in run.get("results", []):
            loc = (r.get("locations") or [{}])[0].get("physicalLocation", {})
            rule = r.get("properties", {}).get("rule-ref") or "SARIF:%s" % r.get("ruleId")
            sev = {"error": "High", "warning": "Medium", "note": "Low"}.get(r.get("level"), "Medium")
            yield norm(rule, sev, loc.get("artifactLocation", {}).get("uri", ""), loc.get("region", {}).get("startLine", 1),
                       loc.get("region", {}).get("snippet", {}).get("text", r.get("message", {}).get("text", "")),
                       r.get("message", {}).get("text", ""), tool, "medium")


def fingerprint(f):
    return hashlib.sha256(("%s|%s|%s" % (f["rule"], f["file"], f["evidence"])).encode()).hexdigest()[:16]


def evidence_at(repo, file, line, evidence):
    """True when the quoted evidence really is in the file within 2 lines of line."""
    lines = read(Path(repo) / file).splitlines()
    window = " ".join(" ".join(lines[max(0, line - 3):line + 2]).split())
    probe = " ".join(str(evidence).split())
    return bool(lines) and bool(probe) and (probe[:60] in window or redact(window).find(probe[:60]) >= 0)


def gate(f):
    if f["suppressed"] or not f["new"] or f["severity"] not in ("Critical", "High"):
        return None
    meta, status = RULES.get(f["rule"], {}), f["status"]
    if status == "LIKELY-FALSE-POSITIVE":
        return None
    if meta.get("gate") == "Block if confirmed":
        return "confirmed blocker" if status == "CONFIRMED" else (
            "needs a human decision" if status == "NEEDS-HUMAN" else None)
    if status == "UNTRIAGED" and f["confidence"] == "low":
        return None
    return {"CONFIRMED": "confirmed blocker", "NEEDS-HUMAN": "needs a human decision"}.get(status, "untriaged blocker")


def merge(a):
    today = datetime.date.today()
    found, notes = [], []
    for p in a.inputs or []:
        found += load(p) or []
    for loader, path in ((from_semgrep, a.semgrep), (from_gitleaks, a.gitleaks), (from_osv, a.osv), (from_trivy, a.trivy)):
        found += list(loader(load(path)))
    for p in a.sarif_in or []:
        found += list(from_sarif(load(p)))
    triage = load(a.triage) or {}
    signed = Signed(a.repo)
    for add in triage.get("added", []):
        if not evidence_at(a.repo, add.get("file", ""), int(add.get("line", 0)), add.get("evidence", "")):
            notes.append("dropped agent finding without verifiable evidence: %s %s:%s" % (
                add.get("rule"), add.get("file"), add.get("line")))
            continue
        found.append(norm(add["rule"], add.get("severity"), add["file"], add["line"], add["evidence"],
                          add.get("message", ""), "agent", add.get("confidence", "medium")))
    if not a.include_auth:
        out_of_scope = [f for f in found if f.get("rule") in AUTH_RULES or f.get("topic") == "auth"]
        if out_of_scope:
            notes.append("%d authentication/authorization finding(s) not reported: out of scope "
                         "(re-run with --include-auth to see them)" % len(out_of_scope))
        found = [f for f in found if f not in out_of_scope]
    kept = []
    for f in found:
        if not f.get("file") or not f.get("line") or not str(f.get("evidence", "")).strip():
            notes.append("dropped finding without file/line/evidence: %s" % f.get("rule"))
            continue
        # Exact repeats collapse. The same rule from a *different* detector within 2 lines is one finding
        # (e.g. scan_java + Semgrep taint); hits from the same detector on nearby lines stay separate.
        twin = next((k for k in kept if k["rule"] == f["rule"] and k["file"] == f["file"] and (
            k["line"] == f["line"] or (abs(k["line"] - f["line"]) <= 2 and
                                       f["detector"] not in k["detector"].split("+")))), None)
        if twin:
            if f["detector"] not in twin["detector"].split("+"):
                twin["detector"] += "+" + f["detector"]
                twin["confidence"] = "high"
            if ORDER[f["severity"]] < ORDER[twin["severity"]]:
                twin["severity"] = f["severity"]
            if f["detector"] == "agent":  # the agent read the code and asserted it: keep that verdict
                twin["status"] = "CONFIRMED"
            continue
        f.setdefault("status", "UNTRIAGED")
        kept.append(f)
    verdicts = {(t["rule"], t["file"], int(t["line"])): t for t in triage.get("findings", [])}
    known = {(f["rule"], f["file"], f["line"]) for f in kept}
    for key in verdicts:
        if key not in known:
            notes.append("triage entry matched no finding (check rule/file/line): %s %s:%s" % key)
    for f in kept:
        t = verdicts.get((f["rule"], f["file"], f["line"]))
        if t:
            if t.get("status") not in STATUSES:
                notes.append("ignored triage entry with unknown status: %s" % t)
                continue
            reason = t.get("reason") or ""
            strict = signed.mode and f["severity"] in ("Critical", "High")

            def allowed(disposition):
                """In signed mode a person's decision to dismiss or downgrade a Critical/High finding needs Studio's signature."""
                if not strict or signed.ok(f["rule"], f["file"], f["line"], disposition, reason):
                    return True
                notes.append("ignored unsigned dismissal of a %s finding (%s): %s %s:%s needs a Studio-signed decision in "
                             "security/studio-decisions.jsonl" % (f["severity"], disposition, f["rule"], f["file"], f["line"]))
                return False

            if t["status"] in KEEPS_BLOCKING or allowed(t["status"]):
                f["status"] = t["status"]
            for k in ("reason", "data_flow", "why_it_matters", "fix"):
                if t.get(k):
                    f[k] = t[k]
            if t.get("severity") in ORDER and t["severity"] != f["severity"]:
                if ORDER[t["severity"]] <= ORDER["High"] or ORDER[t["severity"]] <= ORDER[f["severity"]] or allowed("severity:" + t["severity"]):
                    f["severity_change"] = "%s -> %s: %s" % (f["severity"], t["severity"], t.get("reason", "no reason given"))
                    f["severity"] = t["severity"]
            if t.get("confidence") and (t["confidence"] != "low" or allowed("confidence:low")):
                f["confidence"] = t["confidence"]
        elif f["detector"] == "agent":
            f["status"] = "CONFIRMED"
    sups = []
    for s in load(a.suppress) or []:
        try:
            exp = datetime.date.fromisoformat(s["expires"])
        except (KeyError, ValueError):
            notes.append("ignored suppression without valid expiry: %s" % s)
            continue
        if not s.get("approved_by") or not s.get("reason"):
            notes.append("ignored suppression without approver/reason: %s" % s)
        elif not s.get("fingerprint") and not s.get("line"):
            notes.append("ignored suppression without a line or fingerprint (it must name the one finding): %s %s" % (s.get("rule"), s.get("file")))
        elif (exp - today).days > 90:
            notes.append("ignored suppression longer than 90 days: %s %s" % (s.get("rule"), s.get("file")))
        else:
            sups.append((s, exp))
    base = {b.get("fingerprint") or fingerprint(b) for b in (load(a.baseline) or [])}
    for f in kept:
        f["fingerprint"] = fingerprint(f)
        f["new"] = f["fingerprint"] not in base
        def names(s):
            return s.get("rule") == f["rule"] and s.get("file") == f["file"] and (
                (s.get("fingerprint") and s["fingerprint"] == f["fingerprint"]) or str(s.get("line")) == str(f["line"]))
        hit = next((s for s, exp in sups if names(s)), None)
        expired = next((s for s, exp in sups if names(s) and exp < today), None)
        f["suppressed"] = bool(hit) and not expired
        if f["suppressed"] and signed.mode and f["severity"] in ("Critical", "High") and not signed.ok(
                f["rule"], f["file"], f["line"], "suppress", hit["reason"]):
            f["suppressed"] = False
            notes.append("ignored unsigned suppression of a %s finding: %s %s:%s needs a Studio-signed decision in "
                         "security/studio-decisions.jsonl" % (f["severity"], f["rule"], f["file"], f["line"]))
        if hit and not expired:
            f["suppression"] = {"reason": hit["reason"], "approved_by": hit["approved_by"], "expires": hit["expires"]}
        f["gate"] = gate(f)
    kept.sort(key=lambda f: (f["gate"] is None, ORDER[f["severity"]], f["file"], f["line"]))
    return kept, notes, triage


def to_sarif(findings):
    rules = sorted({f["rule"] for f in findings})
    return {"version": "2.1.0", "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
            "runs": [{"tool": {"driver": {"name": "camunda-security-review", "informationUri": "https://agentskills.io",
                                          "rules": [{"id": r, "shortDescription": {"text": RULES.get(r, {}).get("title", r)},
                                                     "properties": {"cwe": RULES.get(r, {}).get("cwe", "")}} for r in rules]}},
                      "results": [{"ruleId": f["rule"], "level": "error" if f["severity"] in ("Critical", "High") else
                                   ("warning" if f["severity"] == "Medium" else "note"),
                                   "message": {"text": f["message"]},
                                   "partialFingerprints": {"primary": f["fingerprint"]},
                                   "suppressions": [{"kind": "external"}] if f["suppressed"] else [],
                                   "properties": {"status": f["status"], "confidence": f["confidence"], "new": f["new"]},
                                   "locations": [{"physicalLocation": {"artifactLocation": {"uri": f["file"]},
                                                                       "region": {"startLine": f["line"],
                                                                                  "snippet": {"text": f["evidence"]}}}}]}
                                  for f in findings]}]}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", required=True)
    ap.add_argument("--inputs", nargs="*")
    ap.add_argument("--semgrep")
    ap.add_argument("--gitleaks")
    ap.add_argument("--osv")
    ap.add_argument("--trivy")
    ap.add_argument("--sarif-in", nargs="*")
    ap.add_argument("--suppress")
    ap.add_argument("--baseline")
    ap.add_argument("--triage")
    ap.add_argument("--out", default="findings.json")
    ap.add_argument("--sarif")
    ap.add_argument("--write-baseline")
    ap.add_argument("--include-auth", action="store_true",
                    help="also report authentication/authorization findings (EX-01/02/03, PL-06, JW-15, unassigned user tasks)")
    a = ap.parse_args()
    findings, notes, triage = merge(a)
    Path(a.out).write_text(json.dumps({"findings": findings, "notes": notes, "summary": triage.get("summary", ""),
                                       "not_checked": triage.get("not_checked", []),
                                       "manual_review": triage.get("manual_review", []),
                                       "controls_dismissed": triage.get("controls_dismissed", []),
                                       "scope": {"auth": a.include_auth}}, indent=2), encoding="utf-8")
    if a.sarif:
        Path(a.sarif).write_text(json.dumps(to_sarif(findings), indent=2), encoding="utf-8")
    if a.write_baseline:
        Path(a.write_baseline).write_text(json.dumps([{"rule": f["rule"], "file": f["file"], "fingerprint": f["fingerprint"]}
                                                      for f in findings], indent=2), encoding="utf-8")
    blockers = [f for f in findings if f["gate"]]
    counts = {s: sum(1 for f in findings if f["severity"] == s and not f["suppressed"]) for s in ORDER}
    print("merge_report: %s | suppressed: %d | blocking: %d | gate: %s" % (
        counts, sum(f["suppressed"] for f in findings), len(blockers), "BLOCK" if blockers else "PASS"))
    for n in notes:
        print("  note:", n)
    raise SystemExit(1 if blockers else 0)


if __name__ == "__main__":
    main()
