"""The plain-language security report: deterministic, built only from the rule catalogue, and free of code words outside
the one collapsed "Technical details" block (the Studio rule in DESIGN.md, "Plain language")."""
import datetime
import json
import re
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = _SKILLS / "orkest-core" / "scripts"
sys.dont_write_bytecode = True
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import security_summary as ss  # noqa: E402

RULES = ss.load_rules()
NOW = datetime.datetime(2026, 10, 25, 9, 30, tzinfo=datetime.timezone.utc)

# What a person who has never seen the code must not meet outside "Technical details".
RULE_ID = re.compile(r"\b[A-Z]{2}-\d{2}\b")
JARGON = re.compile(r"\b(CWE|CVE|SARIF|SSRF|XXE|XSS|CSRF|CORS|SBOM|JNDI|OAuth|OIDC|SpEL|JUEL|FEEL|BPMN|DMN|JSON|SQL|YAML|TLS|HTTPS?|API|JVM|JDBC|XML)\b")
FILE_NAME = re.compile(r"\b[\w-]+\.(java|kt|ya?ml|xml|bpmn|dmn|json|ts|tsx|js|py|go|properties|md|html|pdf|sarif)\b")
PATH = re.compile(r"[\w.-]+[/\\][\w.-]+")
SNAKE = re.compile(r"\b[a-z]+_[a-z_]+\b")
CAMEL = re.compile(r"\b[a-z]+[A-Z]\w*\b")
ALLOWED_CAMEL = {"TypeScript", "JavaScript"}  # language names, not code names


def jargon_in(text: str) -> list[str]:
    hits = [m.group(0) for rx in (RULE_ID, JARGON, FILE_NAME, SNAKE) for m in rx.finditer(text)]
    hits += [m.group(0) for m in PATH.finditer(re.sub(r"\b\d{4}-\d{2}-\d{2}\b|and/or|\d+/\d+", "", text))]
    hits += [m.group(0) for m in CAMEL.finditer(text) if m.group(0) not in ALLOWED_CAMEL]
    return hits


def strings(value):
    """Every text value in a JSON document (the keys are names for the program, not words for a reader)."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from strings(v)


def outside_details(markdown: str) -> str:
    return re.sub(r"<details>.*?</details>", "", markdown, flags=re.S)


def finding(rule="JW-04", severity="High", file="backend/src/main/java/app/workers/AssignWorker.java", line=12, status="CONFIRMED",
            gate=None, **extra):
    return {"rule": rule, "severity": severity, "file": file, "line": line, "evidence": "new ObjectInputStream(in).readObject();",
            "message": "scanner message with ObjectInputStream", "confidence": "high", "detector": "scan_java", "status": status,
            "gate": gate, "suppressed": False, "new": True, **extra}


def folder(tmp_path: Path, findings=(), triaged=True, tools=None, inventory=None, scope=None, notes=()) -> Path:
    (tmp_path / "findings.json").write_text(json.dumps({"findings": list(findings), "notes": list(notes), "summary": "r", "not_checked": ["gateway"],
                                                        "scope": scope or {"auth": False}}), encoding="utf-8")
    (tmp_path / "tools.json").write_text(json.dumps(tools or {"ran": ["scan_java"], "skipped": [], "failed": []}), encoding="utf-8")
    (tmp_path / "inventory.json").write_text(json.dumps(inventory or {"engines": ["camunda"], "coverage_notes": [], "skipped_files": []}), encoding="utf-8")
    (tmp_path / "result.json").write_text(json.dumps({"triaged": triaged, "passed": False}), encoding="utf-8")
    return tmp_path


def summary(tmp_path, **kw):
    return ss.build_summary(folder(tmp_path, **kw), "Shop", RULES, NOW)


# ------------------------------------------------------------------ verdict and counts in words
def test_a_blocking_problem_gives_a_not_ready_verdict_and_counts_in_words(tmp_path):
    s = summary(tmp_path, findings=[finding(gate="confirmed blocker"), finding("JW-07", "Medium", line=3), finding("JW-09", "Low", line=4)])
    assert s["state"] == "blocked"
    assert s["verdict"] == "Not ready to release: one problem must be fixed first."
    assert s["countsText"] == "Found three problems: one high, one medium and one low."


def test_no_blocker_but_smaller_problems_is_a_pass_with_advice(tmp_path):
    s = summary(tmp_path, findings=[finding("JW-07", "Medium"), finding("JW-09", "Medium", line=4)])
    assert s["state"] == "passed" and s["verdict"] == "Nothing blocks the release, but two smaller problems are worth fixing."


def test_no_findings_still_says_what_the_verdict_covers(tmp_path):
    s = summary(tmp_path)
    assert s["state"] == "passed" and s["countsText"] == "No problems were found."
    assert "in the parts that were checked" in s["verdict"]


def test_an_unreviewed_run_cannot_read_as_a_pass(tmp_path):
    s = summary(tmp_path, triaged=False)
    assert s["state"] == "untriaged" and "cannot pass" in s["verdict"]


def test_a_folder_without_a_scan_is_not_run(tmp_path):
    s = ss.build_summary(tmp_path, "Shop", RULES, NOW)
    assert s["state"] == "not-run" and s["findings"] == [] and s["notChecked"] == [] and s["acceptedRisks"] == []


def test_a_crashed_scanner_means_no_verdict(tmp_path):
    s = summary(tmp_path, tools={"ran": [], "skipped": [], "failed": [{"tool": "scan_java", "error": "boom"}]})
    assert s["state"] == "incomplete"
    assert any("stopped with an error" in i["why"] for i in s["notChecked"])


def test_dismissed_and_excepted_findings_are_counted_but_not_listed(tmp_path):
    excepted = finding("JW-07", "Medium", suppressed=True)
    s = summary(tmp_path, findings=[finding("JW-09", "Medium"), finding("JW-10", status="LIKELY-FALSE-POSITIVE"), excepted])
    assert len(s["findings"]) == 1
    assert s["counts"]["harmless"] == 1 and s["counts"]["excepted"] == 1
    assert "reviewed and judged harmless" in s["countsText"] and "approved exception" in s["countsText"]


# ------------------------------------------------------------------ each finding, from the catalogue
def test_a_finding_reads_from_the_rule_catalogue_not_the_scanner(tmp_path):
    f = summary(tmp_path, findings=[finding(gate="confirmed blocker")])["findings"][0]
    meta = RULES["JW-04"]
    assert (f["title"], f["whyItMatters"], f["howToFix"]) == (meta["plain_title"], meta["plain_impact"], meta["plain_fix"])
    assert f["where"] == "In the code that carries out a process step"
    assert f["blocking"] is True and f["severity"] == "High"


def test_blockers_come_first_then_by_severity(tmp_path):
    s = summary(tmp_path, findings=[finding("JW-07", "Medium", line=1), finding("JW-04", "High", line=2, gate="confirmed blocker"),
                                    finding("JW-09", "Low", line=3), finding("JW-14", "Medium", line=4)])
    assert [f["details"]["rule"] for f in s["findings"]] == ["JW-04", "JW-07", "JW-14", "JW-09"]


def test_a_rule_the_catalogue_does_not_know_still_reads_plainly(tmp_path):
    f = summary(tmp_path, findings=[finding("SG:custom-rule", "Medium")])["findings"][0]
    assert f["title"] == "A tool reported a possible weakness" and f["details"]["rule"] == "SG:custom-rule"


def test_the_place_is_described_by_the_kind_of_file():
    assert ss.where_words("resources/shop.bpmn") == "In the process diagram"
    assert ss.where_words("backend/pom.xml") == "In the list of libraries the project uses"
    assert ss.where_words("backend/src/main/resources/application.yaml") == "In a settings file"
    assert ss.where_words("frontend/src/App.tsx") == "In the screens"
    assert ss.where_words("backend\\src\\api\\TicketController.java") == "In the code behind the application's web endpoints"
    assert ss.where_words("resources/rules/risk.dmn") == "In a decision table"


# ------------------------------------------------------------------ not checked and accepted risks
def test_tools_that_did_not_run_are_listed_with_their_reason_in_words(tmp_path):
    tools = {"ran": ["scan_java"], "skipped": [
        {"tool": "semgrep", "reason": "not installed; install it for taint-mode"},
        {"tool": "osv-scanner", "reason": "needs internet access, so it is off unless enabled with --network-tools"}], "failed": []}
    items = {i["what"]: i["why"] for i in summary(tmp_path, tools=tools)["notChecked"]}
    assert items["A deeper pattern search of the code"] == "The program for it is not installed on this computer."
    assert items["Known weaknesses in the libraries the project uses"] == "It needs internet access, so it is switched off unless you turn it on."


def test_partial_engine_coverage_is_listed_as_not_checked(tmp_path):
    inv = {"engines": ["camunda"], "coverage_notes": ["Workers written in Go are checked by pattern search only."], "skipped_files": []}
    assert any("pattern search only" in i["why"] for i in summary(tmp_path, inventory=inv)["notChecked"])


def test_no_login_is_an_accepted_risk_in_plain_words(tmp_path):
    risks = summary(tmp_path)["acceptedRisks"]
    assert len(risks) == 1 and "no login" in risks[0]["what"]
    assert "own computer" in risks[0]["condition"]


def test_a_review_that_included_login_has_no_accepted_login_risk(tmp_path):
    assert summary(tmp_path, scope={"auth": True})["acceptedRisks"] == []


# ------------------------------------------------------------------ deterministic and free of code words
def test_the_same_scan_always_renders_the_same_report(tmp_path):
    f = [finding(gate="confirmed blocker"), finding("JW-07", "Medium")]
    first, second = summary(tmp_path, findings=f), summary(tmp_path, findings=list(reversed(f)))
    assert first == second and ss.to_markdown(first) == ss.to_markdown(second)


def test_the_report_has_no_code_words_outside_the_technical_details(tmp_path):
    every_kind = [finding(rule, RULES[rule]["severity"], file=file, line=i, gate="confirmed blocker" if i % 3 == 0 else None)
                  for i, (rule, file) in enumerate(zip(sorted(RULES), ["a/b/Worker.java", "x.bpmn", "pom.xml", "application.yml", "App.tsx", "t.dmn"] * 12), 1)]
    tools = {"ran": ["scan_java"], "failed": [{"tool": "scan_config", "error": "x"}],
             "skipped": [{"tool": t, "reason": "not installed"} for t in ("semgrep", "gitleaks", "osv-scanner", "trivy", "other-tool")]}
    inv = {"engines": ["camunda"], "skipped_files": ["big.json"],
           "coverage_notes": ["Workers: partial."]}
    s = summary(tmp_path, findings=every_kind, tools=tools, inventory=inv)
    text = outside_details(ss.to_markdown(s))
    assert jargon_in(text) == []
    plain = {k: v for k, v in s.items() if k != "details"}
    plain["findings"] = [{k: v for k, v in f.items() if k != "details"} for f in s["findings"]]
    assert [w for text in strings(plain) for w in jargon_in(text)] == [], "summary.json must keep code words inside `details` only"


def test_the_technical_details_do_hold_the_exact_names(tmp_path):
    md = ss.to_markdown(summary(tmp_path, findings=[finding(gate="confirmed blocker")]))
    details = re.search(r"<details>.*?</details>", md, re.S).group(0)
    assert "JW-04" in details and "AssignWorker.java:12" in details and "results.sarif" not in outside_details(md)


@pytest.mark.parametrize("rule", sorted(RULES))
def test_every_catalogue_sentence_is_free_of_code_words(rule):
    meta = RULES[rule]
    for field in ("plain_title", "plain_impact", "plain_fix"):
        assert jargon_in(meta[field]) == [], f"{rule}.{field}: {meta[field]}"


def test_the_jargon_check_itself_catches_what_it_should():
    for bad in ("See JW-04.", "The SQL is wrong", "in Worker.java", "uses api_key here", "set maxRetries", "at src/main/App", "an XXE issue"):
        assert jargon_in(bad), bad
    assert jargon_in("The program runs a computer command made from outside data.") == []
