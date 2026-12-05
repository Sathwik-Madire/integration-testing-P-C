#!/usr/bin/env python3
"""security_summary.py - the security review in plain language, rendered the same way every time (no AI text).

Reads what the scanner published (findings.json, controls.json, inventory.json, tools.json, result.json in one folder) and writes
  summary.json   what Studio's Security tab reads (every field is plain words except `details`)
  <slug>-security-review.md   the same content as a document, with one collapsed "Technical details" block
Every sentence about a finding comes from the skill's rule catalogue (plain_title, plain_impact, plain_fix in
.claude/skills/camunda-security-review/scripts/plain.py), never from the scanner's own messages or from a model. Code names, rule ids,
file paths and tool output appear only in `details`. .claude/skills/camunda-security-review/scripts/tests/test_security_summary.py rejects code words elsewhere.

Usage: python .claude/skills/camunda-security-review/scripts/security_summary.py --security-dir <dir> [--name "<project name>"] [--md <file>] [--json <file>]
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = _SKILLS / "orkest-core" / "scripts"
SKILL_SCRIPTS = _SKILLS / "camunda-security-review" / "scripts"
SCHEMA_VERSION = 1
ACCEPTED_RISKS_FILE = _SKILLS / "camunda-security-review" / "scripts" / "security-accepted-risks.json"
SEVERITIES = ("Critical", "High", "Medium", "Low")
NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]


def load_rules() -> dict:
    """The rule catalogue of the skill (one source of truth for ids, severities and the plain-language fields)."""
    sys.dont_write_bytecode = True
    if str(SKILL_SCRIPTS) not in sys.path:
        sys.path.insert(0, str(SKILL_SCRIPTS))
    import rules  # noqa: PLC0415
    return rules.RULES


def words(n: int) -> str:
    return NUMBER_WORDS[n] if 0 <= n < len(NUMBER_WORDS) else str(n)


def count_phrase(n: int, one: str, many: str | None = None) -> str:
    return f"{words(n)} {one if n == 1 else (many or one + 's')}"


def join_words(items: list[str]) -> str:
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


# ---------------------------------------------------------------- where, in plain words

def where_words(file: str) -> str:
    """Which kind of file a finding is in, in plain words. The file itself is shown only in the technical details."""
    path = file.replace("\\", "/").lower()
    name = path.rsplit("/", 1)[-1]
    suffix = name.rsplit(".", 1)[-1] if "." in name else ""
    if suffix == "bpmn":
        return "In the process diagram"
    if suffix == "dmn":
        return "In a decision table"
    if suffix == "form":
        return "In a task form"
    if name in ("pom.xml", "package.json", "go.mod", "requirements.txt", "pyproject.toml") or name.startswith("build.gradle"):
        return "In the list of libraries the project uses"
    if name.startswith("dockerfile") or name.startswith("containerfile"):
        return "In the container setup"
    if name.startswith(".env") or suffix in ("yml", "yaml", "properties", "toml", "ini", "conf", "cfg"):
        return "In a settings file"
    if suffix in ("html", "htm", "tsx", "jsx", "vue", "svelte", "css"):
        return "In the screens"
    if suffix in ("java", "kt", "py", "go", "ts", "js", "mjs", "cjs"):
        if "/worker" in path or "worker" in name or "activit" in path:
            return "In the code that carries out a process step"
        if "/api/" in path or "controller" in name or "/web/" in path:
            return "In the code behind the application's web endpoints"
        return "In the application's code"
    if suffix in ("md", "txt", "csv", "json", "jsonl"):
        return "In a project document or data file"
    return "In a project file"


# ---------------------------------------------------------------- what was not checked

TOOL_WHAT = {
    "semgrep": "A deeper pattern search of the code",
    "gitleaks": "Secrets hidden in older versions of the files",
    "osv-scanner": "Known weaknesses in the libraries the project uses",
    "trivy": "Known weaknesses in the libraries and the container setup",
}


def tool_why(reason: str) -> str:
    text = reason.lower()
    if "internet" in text or "network" in text:
        return "It needs internet access, so it is switched off unless you turn it on."
    if "not installed" in text:
        return "The program for it is not installed on this computer."
    if "disabled" in text:
        return "It was switched off for this run."
    if "timed out" in text:
        return "It took too long and was stopped."
    return "It did not produce a result."


def not_checked(tools: dict, inventory: dict) -> list[dict]:
    items = [{"what": "Part of the built-in checks", "why": "A check stopped with an error, so its results are missing."} for _ in tools.get("failed", [])[:1]]
    for skipped in tools.get("skipped", []):
        tool = str(skipped.get("tool", ""))
        items.append({"what": TOOL_WHAT.get(tool, "A check that is not part of the built-in rules"), "why": tool_why(str(skipped.get("reason", "")))})
    for note in inventory.get("coverage_notes", []):
        items.append({"what": "Parts of this kind of project are only partly covered", "why": note})
    if inventory.get("skipped_files"):
        items.append({"what": "Some files", "why": "They were over 2 MB or could not be read, for example because their path is too long."})
    items.append({"what": "Settings kept outside the project, such as the engine's own setup, stored secrets and network rules",
                  "why": "They are not in the project files, so the check cannot see them."})
    items.append({"what": "Weaknesses published after this check", "why": "New ones appear all the time, so run the check again before every release."})
    return items


def accepted_risks(inventory: dict, auth_in_scope: bool) -> list[dict]:
    if auth_in_scope:
        return []
    try:
        risks = json.loads(ACCEPTED_RISKS_FILE.read_text(encoding="utf-8"))["risks"]
    except (OSError, ValueError, KeyError):
        return []
    engines = set(inventory.get("engines", []))
    return [{k: r[k] for k in ("what", "why", "condition")} for r in risks if not r.get("engines") or engines & set(r["engines"])]


# ---------------------------------------------------------------- findings

STATUS = {
    "CONFIRMED": ("confirmed", "Confirmed by review"),
    "NEEDS-HUMAN": ("needs-decision", "A person must decide"),
    "UNTRIAGED": ("not-reviewed", "Not reviewed yet"),
}
FALLBACK = ("A tool reported a possible weakness", "The tool's own message is in the technical details.",
            "Open the technical details for the tool's advice.")


def finding_entry(f: dict, rules: dict) -> dict:
    meta = rules.get(f.get("rule", ""), {})
    title, impact, fix = (meta["plain_title"], meta["plain_impact"], meta["plain_fix"]) if meta.get("plain_title") else FALLBACK
    state, state_word = STATUS.get(f.get("status", "UNTRIAGED"), STATUS["UNTRIAGED"])
    notes = [f[k] for k in ("why_it_matters", "data_flow", "fix", "reason", "severity_change") if f.get(k)]
    return {
        "title": title,
        "severity": f.get("severity", "Medium"),
        "blocking": bool(f.get("gate")),
        "status": state,
        "statusWord": state_word,
        "where": where_words(f.get("file", "")),
        "whyItMatters": impact,
        "howToFix": fix,
        "details": {
            "rule": f.get("rule", ""), "cwe": meta.get("cwe", ""), "file": f.get("file", ""), "line": f.get("line", 0),
            "evidence": f.get("evidence", ""), "detectedBy": f.get("detector", ""), "confidence": f.get("confidence", ""),
            "reviewerNotes": notes,
        },
    }


def verdict_and_counts(active: list[dict], blockers: list[dict], triaged: bool, harmless: int, excepted: int, ran: bool,
                       crashed: bool = False) -> tuple[str, str, str]:
    """(state, one-sentence verdict, counts in words)."""
    by = [sum(1 for f in active if f["severity"] == s) for s in SEVERITIES]
    parts = [f"{words(n)} {s.lower()}" for n, s in zip(by, SEVERITIES) if n]
    total = len(active)
    counts = f"Found {count_phrase(total, 'problem')}: {join_words(parts)}." if total else "No problems were found."
    extras = []
    if harmless:
        extras.append(f"{count_phrase(harmless, 'possible problem')} reviewed and judged harmless")
    if excepted:
        extras.append(f"{count_phrase(excepted, 'problem')} covered by an approved exception")
    if extras:
        counts += " Also: " + join_words(extras) + "."
    if not ran:
        return "not-run", "The security review has not been run yet.", ""
    if crashed:
        return "incomplete", "The scan did not finish, so no verdict can be given.", counts
    if not triaged:
        return "untriaged", "The scan ran, but nobody has reviewed its results yet, so this cannot pass.", counts
    if blockers:
        return "blocked", f"Not ready to release: {count_phrase(len(blockers), 'problem')} must be fixed first.", counts
    if total:
        return "passed", f"Nothing blocks the release, but {count_phrase(total, 'smaller problem')} {'is' if total == 1 else 'are'} worth fixing.", counts
    return "passed", "Nothing was found that blocks the release, in the parts that were checked.", counts


def build_summary(security_dir: Path, name: str = "", rules: dict | None = None, now: datetime.datetime | None = None) -> dict:
    """The plain-language summary of a published scan folder. A folder with no findings.json is 'not run'."""
    rules = rules if rules is not None else load_rules()

    def load(file: str, default):
        try:
            return json.loads((security_dir / file).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return default

    doc = load("findings.json", None)
    ran = isinstance(doc, dict)
    doc = doc if ran else {"findings": [], "notes": [], "scope": {}}
    if isinstance(doc, dict) and isinstance(doc.get("findings"), list):
        findings = doc["findings"]
    else:
        findings = []
    inventory, tools, result = load("inventory.json", {}), load("tools.json", {}), load("result.json", {})
    harmless = [f for f in findings if f.get("status") == "LIKELY-FALSE-POSITIVE"]
    excepted = [f for f in findings if f.get("suppressed")]
    active = [f for f in findings if not f.get("suppressed") and f.get("status") != "LIKELY-FALSE-POSITIVE"]
    order = {s: i for i, s in enumerate(SEVERITIES)}
    active.sort(key=lambda f: (not f.get("gate"), order.get(f.get("severity"), 9), f.get("file", ""), f.get("line", 0)))
    blockers = [f for f in active if f.get("gate")]
    triaged = bool(result.get("triaged"))
    state, verdict, counts = verdict_and_counts(active, blockers, triaged, len(harmless), len(excepted), ran, bool(tools.get("failed")))
    entries = [finding_entry(f, rules) for f in active]
    auth_in_scope = bool(doc.get("scope", {}).get("auth"))
    when = (now or datetime.datetime.now(datetime.timezone.utc)).replace(microsecond=0)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "name": name,
        "checkedAt": when.isoformat().replace("+00:00", "Z"),
        "state": state,
        "verdict": verdict,
        "counts": {s.lower(): sum(1 for f in active if f["severity"] == s) for s in SEVERITIES} | {"harmless": len(harmless), "excepted": len(excepted)},
        "countsText": counts,
        "findings": entries,
        "notChecked": not_checked(tools, inventory) if ran else [],
        "acceptedRisks": accepted_risks(inventory, auth_in_scope) if ran else [],
        "details": {
            "rules": sorted({f.get("rule", "") for f in active}),
            "published": [f"security/{n}" for n in ("findings.json", "results.sarif", "controls.json", "inventory.json", "tools.json",
                                                    "security-review.md", "security-review.html", "security-review.pdf") if (security_dir / n).exists()],
            "tools": {"ran": tools.get("ran", []), "details": tools.get("details", []), "skipped": tools.get("skipped", []), "failed": tools.get("failed", [])},
            "engines": inventory.get("engines", []),
            "mergeNotes": doc.get("notes", []),
            "reviewerSummary": doc.get("summary", ""),
            "reviewerNotChecked": doc.get("not_checked", []),
            "gate": {k: result.get(k) for k in ("passed", "triaged", "blockers", "reasons") if k in result},
        },
    }


# ---------------------------------------------------------------- Markdown

def to_markdown(summary: dict) -> str:
    out = [f"# Security review{': ' + summary['name'] if summary.get('name') else ''}", "", f"**{summary['verdict']}**", ""]
    if summary["countsText"]:
        out += [summary["countsText"], ""]
    out += [f"Checked on {summary['checkedAt'][:10]}.", ""]
    if summary["findings"]:
        out += ["## What was found", ""]
        for n, f in enumerate(summary["findings"], 1):
            tag = "must be fixed before release" if f["blocking"] else "worth fixing"
            out += [f"### {n}. {f['title']}", "", f"*{f['severity']}, {tag}. {f['statusWord']}.*", "",
                    f"- **What is wrong:** {f['title']}.", f"- **Where:** {f['where']}.",
                    f"- **Why it matters:** {f['whyItMatters']}", f"- **How to fix:** {f['howToFix']}", ""]
    out += ["## What was not checked, and why", ""]
    out += [f"- **{i['what']}.** {i['why']}" for i in summary["notChecked"]] or ["- Nothing was skipped."]
    out.append("")
    if summary["acceptedRisks"]:
        out += ["## Accepted risks", ""]
        out += [f"- **{r['what']}** {r['why']} {r['condition']}" for r in summary["acceptedRisks"]]
        out.append("")
    d = summary["details"]
    out += ["<details>", "<summary>Technical details</summary>", ""]
    out += [f"- Rules involved: {', '.join(d['rules']) or 'none'}", f"- Published files: {', '.join(d['published']) or 'none'}",
            f"- Tools that ran: {', '.join(d['tools']['ran']) or 'none'}",
            f"- Tools that did not run: {', '.join(t['tool'] + ' (' + t['reason'] + ')' for t in d['tools']['skipped']) or 'none'}"]
    for n, f in enumerate(summary["findings"], 1):
        x = f["details"]
        out += ["", f"{n}. {x['rule']} {x['cwe']} at {x['file']}:{x['line']} (found by {x['detectedBy']}, confidence {x['confidence']})",
                f"   Evidence: `{x['evidence']}`"] + [f"   Reviewer note: {note}" for note in x["reviewerNotes"]]
    out += ["", "</details>", ""]
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--security-dir", required=True)
    ap.add_argument("--name", default="")
    ap.add_argument("--md")
    ap.add_argument("--json")
    a = ap.parse_args()
    summary = build_summary(Path(a.security_dir), a.name)
    if a.json:
        Path(a.json).write_text(json.dumps(summary, indent=2), encoding="utf-8")
    if a.md:
        Path(a.md).write_text(to_markdown(summary), encoding="utf-8")
    if not a.json and not a.md:
        sys.stdout.write(to_markdown(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
