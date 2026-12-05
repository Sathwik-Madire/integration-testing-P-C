"""The camunda-security-review skill as wired into this repository: engine detection, the non-Java worker rules,
what is never scanned again, and the network tools staying off. The scanner scripts are run as the skill documents them."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
SKILL = ROOT / ".claude" / "skills" / "camunda-security-review"
SCRIPTS = SKILL / "scripts"
sys.dont_write_bytecode = True
sys.path.insert(0, str(SCRIPTS))
import classify_files  # noqa: E402
import rules  # noqa: E402
import scan_engines  # noqa: E402
from _common import walk  # noqa: E402


def write(root: Path, rel: str, text: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def found(root: Path) -> set[tuple[str, str]]:
    scan_engines.findings.clear()
    return {(f["rule"], f["file"]) for f in scan_engines.scan(root)}


# ------------------------------------------------------------------ engine detection and the partial-coverage notes
def test_non_java_workers_are_recognised_and_reported_as_partly_covered(tmp_path):
    write(tmp_path, "package.json", json.dumps({"dependencies": {"io.camunda.zeebe-client-node": "8.8.0"}}))
    write(tmp_path, "src/worker.ts", "export async function a() {}")
    inv = classify_files.classify(tmp_path)
    assert "camunda" in inv["engines"] and inv["workers"] == ["src/worker.ts"]
    assert any("pattern search only" in note for note in inv["coverage_notes"])


def test_a_camunda_project_has_no_partial_coverage_note(tmp_path):
    write(tmp_path, "pom.xml", "<project><dependency><groupId>io.camunda</groupId><artifactId>spring-boot-starter-camunda-sdk</artifactId>"
                               "<version>8.8.0</version></dependency></project>")
    inv = classify_files.classify(tmp_path)
    assert inv["engines"] == ["camunda"] and inv["coverage_notes"] == []


# ------------------------------------------------------------------ rules for the languages the Java scanner does not read
def test_non_java_workers_in_typescript_python_and_go_are_scanned(tmp_path):
    write(tmp_path, "src/activities.ts", """
import { exec } from 'child_process';
export async function lookup(input: { url: string; id: string }) {
  await db.query(`SELECT * FROM tickets WHERE id = '${input.id}'`);
  exec(`convert ${input.id}`);
  await fetch(input.url);
  const agent = new https.Agent({ rejectUnauthorized: false });
}
""")
    write(tmp_path, "worker/job.py", """
import os, pickle, requests
def run(args):
    os.system(args["cmd"])
    pickle.loads(args["blob"])
    requests.get(args["url"], verify=False)
""")
    write(tmp_path, "worker/main.go", 'package main\nfunc f(){ tls := &tls.Config{InsecureSkipVerify: true}; exec.Command("sh", "-c", x) }\n')
    rules_found = {rule for rule, _ in found(tmp_path)}
    assert {"JW-01", "JW-02", "JW-04", "JW-05", "JW-11"} <= rules_found
    assert ("JW-11", "worker/main.go") in found(tmp_path) and ("JW-02", "worker/main.go") in found(tmp_path)


def test_safe_worker_code_raises_nothing(tmp_path):
    write(tmp_path, "src/activities.ts", """
export async function lookup(input: { id: string }) {
  await db.query('SELECT * FROM tickets WHERE id = $1', [input.id]);
  await fetch('https://api.example.test/status');
}
""")
    write(tmp_path, "worker/job.py", 'import json\ndef run(args):\n    return json.loads(args["blob"])\n')
    assert found(tmp_path) == set()


def test_a_browser_app_is_not_a_worker(tmp_path):
    write(tmp_path, "frontend/src/api.ts", "export const load = (url: string) => fetch(url);")
    write(tmp_path, "src/page.tsx", "import React from 'react'; export const p = (url) => fetch(url);")
    assert found(tmp_path) == set()


def test_a_dev_profile_is_not_judged_for_spring_settings(tmp_path):
    write(tmp_path, "src/main/resources/application-dev.properties", "management.endpoints.web.exposure.include=*\n")
    assert found(tmp_path) == set()


# ------------------------------------------------------------------ what is never scanned again
def test_earlier_reports_and_the_security_folder_are_skipped(tmp_path):
    secret = "password = \"hunter2hunter2\"\n"
    write(tmp_path, "security/findings.json", secret)
    write(tmp_path, "docs/shop-security-review.md", secret)
    write(tmp_path, "docs/shop-security-review-v2.html", secret)
    write(tmp_path, "results.sarif", secret)
    write(tmp_path, "backend/src/main/java/security/Policy.java", "class Policy {}")
    names = {p.name for p in walk(tmp_path, suffixes={".json", ".md", ".html", ".sarif", ".java"})}
    assert names == {"Policy.java"}, "a package called security is code, not a report"


def test_the_version_snapshots_folder_is_skipped_only_at_the_top(tmp_path):
    secret = "password = \"hunter2hunter2\"\n"
    write(tmp_path, "versions/bpmn/v1/process.bpmn", secret)
    write(tmp_path, "resources/process.bpmn", secret)
    write(tmp_path, "backend/src/main/java/versions/Api.java", "class Api {}")
    found_files = sorted(str(p.relative_to(tmp_path)).replace("\\", "/") for p in walk(tmp_path, suffixes={".bpmn", ".java"}))
    assert found_files == ["backend/src/main/java/versions/Api.java", "resources/process.bpmn"], "snapshots are copies of live files: scan the live ones once"


def test_vendored_folders_are_not_entered(tmp_path):
    write(tmp_path, "node_modules/pkg/index.js", "eval(location.hash)")
    write(tmp_path, ".agents/artifacts/plan.md", "x")
    write(tmp_path, "src/a.js", "x")
    assert [p.name for p in walk(tmp_path, suffixes={".js", ".md"})] == ["a.js"]


# ------------------------------------------------------------------ the rule catalogue
def test_every_rule_has_plain_language_fields_and_a_fix():
    missing = [k for k, r in rules.RULES.items() if not all(r.get(f) for f in ("plain_title", "plain_impact", "plain_fix", "fix"))]
    assert missing == []


def test_the_rule_catalogue_document_matches_the_rules():
    assert (SKILL / "references" / "rule-catalogue.md").read_text(encoding="utf-8").replace("\r\n", "\n") == rules.to_markdown()


# ------------------------------------------------------------------ the whole run
def run_all(project: Path, out: Path, *extra: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-B", str(SCRIPTS / "run_all.py"), str(project), str(out), *extra],
                          capture_output=True, text=True, encoding="utf-8", timeout=300)


@pytest.fixture()
def small_project(tmp_path):
    project = tmp_path / "project"
    write(project, "src/main/java/app/Worker.java", "class Worker { Object o = new ObjectInputStream(in).readObject(); }")
    return project


def test_network_tools_are_off_unless_asked_and_listed_as_not_checked(small_project, tmp_path):
    out = tmp_path / "out"
    run_all(small_project, out)
    tools = json.loads((out / "tools.json").read_text(encoding="utf-8"))
    skipped = {s["tool"]: s["reason"] for s in tools["skipped"]}
    assert "internet" in skipped["osv-scanner"] and "internet" in skipped["trivy"]
    assert "osv-scanner" not in tools["ran"] and "trivy" not in tools["ran"]
    assert tools["failed"] == []


def test_the_scanner_refuses_an_output_folder_inside_the_project(small_project):
    result = run_all(small_project, small_project / "out")
    assert result.returncode != 0 and "outside" in (result.stdout + result.stderr)
    assert not (small_project / "out").exists()


def test_a_blocking_finding_gives_exit_code_1(small_project, tmp_path):
    assert run_all(small_project, tmp_path / "out").returncode == 1


# ------------------------------------------------------------------ PL-01 / PL-02: Camunda 7 Community versus Enterprise
def _c7_pom(version: str, starter: str = "camunda-bpm-spring-boot-starter") -> str:
    return ("<project><dependencies><dependency><groupId>org.camunda.bpm.springboot</groupId>"
            "<artifactId>%s</artifactId><version>%s</version></dependency></dependencies></project>" % (starter, version))


def _platform_findings(tmp_path: Path, pom: str) -> set[str]:
    import scan_config
    write(tmp_path, "pom.xml", pom)
    scan_config.findings.clear()
    return {f["rule"] for f in scan_config.scan(tmp_path)} & {"PL-01", "PL-02"}


def test_a_community_7_24_0_project_reports_both_platform_findings(tmp_path):
    assert _platform_findings(tmp_path, _c7_pom("7.24.0")) == {"PL-01", "PL-02"}


def test_an_enterprise_7_24_14_project_clears_both_platform_findings(tmp_path):
    # Camunda's Maven page imports camunda-bom 7.24.0-ee, so Enterprise builds carry the "-ee" version suffix.
    assert _platform_findings(tmp_path, _c7_pom("7.24.14-ee")) == set()


def test_an_enterprise_build_below_the_fix_line_still_reports_pl_02(tmp_path):
    assert _platform_findings(tmp_path, _c7_pom("7.24.13-ee")) == {"PL-02"}


def test_the_enterprise_webapp_artifact_clears_pl_01(tmp_path):
    pom = _c7_pom("7.24.14-ee", "camunda-bpm-spring-boot-starter-webapp-ee")
    assert _platform_findings(tmp_path, pom) == set()


def test_c7_enterprise_facts_are_recorded_in_the_upgrade_doc():
    # Offline check that the documented (public) Enterprise facts stay written down; they cannot be proven without credentials.
    doc = (Path(__file__).resolve().parents[5] / "docs" / "camunda7-upgrade-path.md").read_text(encoding="utf-8")
    for fact in ("https://artifacts.camunda.com/artifactory/private/", "camunda-bpm-nexus-ee",
                 "camunda-bpm-spring-boot-starter-webapp-ee", "camunda.bpm.license-file", "camunda-license.txt",
                 "Not verifiable without Enterprise credentials"):
        assert fact in doc, fact


def test_the_licence_file_property_is_not_mistaken_for_a_secret(tmp_path):
    import scan_config
    write(tmp_path, "src/main/resources/application.properties", "camunda.bpm.license-file=file:./license/camunda-license.txt\n")
    scan_config.findings.clear()
    assert not [f for f in scan_config.scan(tmp_path) if f["rule"] == "JW-06"]


# ------------------------------------------------------------------ plain-language wording of the checks

def test_describe_tool_gives_each_scanner_a_plain_sentence():
    import run_all
    jargon = ("taint", "regex", "pattern", "docstring", ".py", "json", "stdlib", "SARIF", "CVE")
    for name in ("classify_files", "scan_models", "scan_java", "scan_engines", "scan_config", "detect_controls"):
        text = run_all.describe_tool(name)
        source = (SCRIPTS / (name + ".py")).read_text(encoding="utf-8")
        assert "\nPlain: " in source, name
        assert text and text != name and not text.startswith("Plain:"), name
        assert text.endswith("."), name
        assert not any(j.lower() in text.lower() for j in jargon), (name, text)
    assert run_all.describe_tool("no_such_script") == "no_such_script"


def test_skipped_optional_tool_reasons_are_plain():
    text = (SCRIPTS / "run_all.py").read_text(encoding="utf-8")
    for jargon in ("disabled with --no-optional", "taint-mode", "JW-18", "IaC", "incl. git history"):
        assert jargon not in text, jargon
