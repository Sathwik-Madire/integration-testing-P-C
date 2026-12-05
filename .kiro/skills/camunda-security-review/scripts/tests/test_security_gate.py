"""The security stage's evidence gate: an untriaged first run cannot pass, only new Critical/High findings after triage block,
suppressions need an approver and at most 90 days, the scanner writes outside the project and never rereads its own report.
The gate runs the code phase of Stage 8 itself (graph_check.py is replaced by a stand-in at the subprocess boundary: `sg.run_graph_check`), and in signed mode
(Studio's key present) a dismissal of a Critical or High finding counts only with a Studio-signed record."""
import base64
import datetime
import json
import shutil
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = _SKILLS / "orkest-core" / "scripts"
sys.dont_write_bytecode = True
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import security_gate as sg  # noqa: E402

WORKER = "backend/src/main/java/app/workers/AssignWorker.java"
TODAY = datetime.date.today()


def iso(days: int) -> str:
    return (TODAY + datetime.timedelta(days=days)).isoformat()


@pytest.fixture()
def project(tmp_path, monkeypatch):
    """A project with exactly one High finding (JW-04), and a work folder outside it."""
    monkeypatch.setattr(sg, "WORK_ROOT", tmp_path / "work")
    monkeypatch.setattr(sg, "run_graph_check", fake_graph_check)
    monkeypatch.setenv("ORKEST_STUDIO_HOME", str(tmp_path / "no-studio"))  # unsigned mode unless a test installs a key
    CODE_PHASE.update(exit=0, commands=[])
    root = tmp_path / "projects" / "shop"
    java = root / WORKER
    java.parent.mkdir(parents=True)
    java.write_text("class AssignWorker {\n  Object o = new ObjectInputStream(in).readObject();\n}\n", encoding="utf-8")
    add_inputs(root)
    return root


CODE_PHASE = {"exit": 0, "commands": []}


def fake_graph_check(cmd):
    """The subprocess boundary: what graph_check.py --phase code would answer."""
    CODE_PHASE["commands"].append(cmd)
    return CODE_PHASE["exit"], "ERRORS   : %d\n" % CODE_PHASE["exit"]


def add_inputs(project: Path) -> None:
    """The two files the code phase needs; their content is the stand-in's business."""
    folder = project / "requirements"
    folder.mkdir(parents=True, exist_ok=True)
    for name in ("req-graph", "design-bindings"):
        (folder / f"{project.name}-{name}.json").write_text("{}", encoding="utf-8")


def run(project: Path, monkeypatch, *flags: str) -> int:
    monkeypatch.setattr(sys, "argv", ["security_gate.py", "--project", str(project), "--no-optional", *flags])
    return sg.main()


def write_security(project: Path, name: str, data) -> None:
    folder = project / "security"
    folder.mkdir(exist_ok=True)
    (folder / name).write_text(json.dumps(data), encoding="utf-8")


def triage(status="CONFIRMED", **extra) -> dict:
    return {"summary": "Reviewed by the test.", "findings": [{"rule": "JW-04", "file": WORKER, "line": 2, "status": status, **extra}]}


def result(project: Path) -> dict:
    return json.loads((project / "security" / "result.json").read_text(encoding="utf-8"))


# ------------------------------------------------------------------ first run
def test_an_untriaged_first_run_cannot_pass_and_publishes_its_results(project, monkeypatch):
    assert run(project, monkeypatch) == 1
    r = result(project)
    assert r["passed"] is False and r["triaged"] is False and r["blockers"] == 1
    for name in ("findings.json", "results.sarif", "tools.json", "inventory.json", "summary.json", "result.json", "security-review.md"):
        assert (project / "security" / name).is_file(), name
    assert (project / "docs" / "shop-security-review.md").is_file()


def test_the_gate_runs_the_code_phase_itself_with_the_runbook_arguments(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="Not reachable from outside."))
    assert run(project, monkeypatch) == 0
    (cmd,) = CODE_PHASE["commands"]
    assert cmd[1].replace("\\", "/").endswith(".claude/skills/camunda-e2e-pipeline/scripts/graph_check.py")
    assert cmd[2:] == ["--req-graph", str(project / "requirements" / "shop-req-graph.json"), "--bindings", str(project / "requirements" / "shop-design-bindings.json"),
                       "--project", str(project), "--phase", "code"]


def test_a_forged_code_phase_report_does_not_let_the_gate_pass(project, monkeypatch):
    """The old gate believed <slug>-graph-check-report.jsonl; an agent can write that file. The gate now believes only the exit code of the code phase."""
    (project / "shop-graph-check-report.jsonl").write_text("", encoding="utf-8")
    CODE_PHASE["exit"] = 1
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="Not reachable from outside."))
    assert run(project, monkeypatch) == 1
    assert result(project)["passed"] is False
    assert any("code phase" in reason and "exited 1" in reason for reason in result(project)["reasons"])


def test_a_project_without_the_graph_inputs_fails_plainly_even_with_a_report_file(project, monkeypatch):
    (project / "requirements" / "shop-req-graph.json").unlink()
    (project / "shop-graph-check-report.jsonl").write_text("", encoding="utf-8")
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="Not reachable from outside."))
    assert run(project, monkeypatch) == 1
    assert any("cannot be run" in reason and "shop-req-graph.json" in reason for reason in result(project)["reasons"])
    assert CODE_PHASE["commands"] == []


def test_the_code_phase_tool_follows_the_engine_of_the_project(project, monkeypatch):
    (project / ".agents").mkdir()
    (project / ".agents" / "generation-state.json").write_text(json.dumps({"engine": "camunda7"}), encoding="utf-8")
    run(project, monkeypatch)
    assert CODE_PHASE["commands"][0][1].replace("\\", "/").endswith(".claude/skills/camunda7-e2e-pipeline/scripts/graph_check.py")


def test_a_project_with_nothing_found_still_needs_a_review(tmp_path, monkeypatch):
    monkeypatch.setattr(sg, "WORK_ROOT", tmp_path / "work")
    monkeypatch.setattr(sg, "run_graph_check", fake_graph_check)
    CODE_PHASE.update(exit=0, commands=[])
    clean = tmp_path / "projects" / "clean"
    (clean / "docs").mkdir(parents=True)
    add_inputs(clean)
    assert run(clean, monkeypatch) == 1 and result(clean)["blockers"] == 0 and result(clean)["triaged"] is False
    write_security(clean, "triage.json", {"summary": "Nothing to report."})
    assert run(clean, monkeypatch) == 0 and result(clean)["passed"] is True


def test_the_scanner_writes_outside_the_project(project, monkeypatch, tmp_path):
    run(project, monkeypatch)
    assert (tmp_path / "work" / "shop" / "findings.json").is_file()
    assert not (project / ".security-work").exists()


def test_a_missing_project_fails_plainly(tmp_path, monkeypatch, capsys):
    assert run(tmp_path / "nowhere", monkeypatch) == 1
    assert "not a project folder" in capsys.readouterr().err


# ------------------------------------------------------------------ triage decides
def test_a_confirmed_high_finding_blocks_even_when_triaged(project, monkeypatch):
    run(project, monkeypatch)
    write_security(project, "triage.json", triage("CONFIRMED"))
    assert run(project, monkeypatch) == 1
    r = result(project)
    assert r["triaged"] is True and r["blockers"] == 1 and any("JW-04" in reason for reason in r["reasons"])


def test_a_finding_dismissed_with_a_reason_does_not_block(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    assert run(project, monkeypatch) == 0
    summary = json.loads((project / "security" / "summary.json").read_text(encoding="utf-8"))
    assert summary["state"] == "passed" and summary["counts"]["harmless"] == 1 and summary["findings"] == []


def test_a_triage_file_without_a_summary_does_not_count(project, monkeypatch):
    write_security(project, "triage.json", {"findings": [{"rule": "JW-04", "file": WORKER, "line": 2, "status": "LIKELY-FALSE-POSITIVE", "reason": "x"}]})
    assert run(project, monkeypatch) == 1 and result(project)["triaged"] is False


# ------------------------------------------------------------------ suppressions
def suppression(**changes) -> list:
    return [{"rule": "JW-04", "file": WORKER, "line": 2, "reason": "reviewed with the security lead", "approved_by": "security-lead", "expires": iso(30), **changes}]


def test_an_approved_suppression_within_ninety_days_lets_the_run_pass(project, monkeypatch):
    write_security(project, "triage.json", triage("CONFIRMED"))
    write_security(project, "suppressions.json", suppression())
    assert run(project, monkeypatch) == 0
    summary = json.loads((project / "security" / "summary.json").read_text(encoding="utf-8"))
    assert summary["counts"]["excepted"] == 1 and summary["findings"] == []


@pytest.mark.parametrize("bad", [
    {"expires": iso(-1)},           # expired: counts as new again
    {"approved_by": ""},            # nobody approved it
    {"expires": iso(91)},           # longer than 90 days
    {"expires": "next spring"},     # not a date
    {"reason": ""},
])
def test_an_expired_or_unapproved_suppression_counts_as_a_new_finding(project, monkeypatch, bad):
    write_security(project, "triage.json", triage("CONFIRMED"))
    write_security(project, "suppressions.json", suppression(**bad))
    assert run(project, monkeypatch) == 1
    assert result(project)["blockers"] == 1


# ------------------------------------------------------------------ never rereads its own report
def test_the_published_report_is_not_scanned_again(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="r"))
    run(project, monkeypatch)
    first = json.loads((project / "security" / "findings.json").read_text(encoding="utf-8"))["findings"]
    run(project, monkeypatch)
    second = json.loads((project / "security" / "findings.json").read_text(encoding="utf-8"))["findings"]
    assert len(first) == len(second) == 1
    assert all(not f["file"].startswith("security/") and "security-review" not in f["file"] for f in second)


# ------------------------------------------------------------------ the scanner failing is never a pass
def test_a_scanner_that_crashed_blocks_the_gate(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="r"))
    real_scan = sg.scan

    def crashed(*args, **kwargs):
        finished, text = real_scan(*args, **kwargs)
        work = args[1]
        tools = json.loads((work / "tools.json").read_text(encoding="utf-8"))
        tools["failed"] = [{"tool": "scan_java", "error": "boom"}]
        (work / "tools.json").write_text(json.dumps(tools), encoding="utf-8")
        return finished, text

    monkeypatch.setattr(sg, "scan", crashed)
    assert run(project, monkeypatch) == 1
    assert any("stopped with an error" in reason for reason in result(project)["reasons"])


def test_network_tools_stay_off_unless_the_project_opts_in(project, monkeypatch):
    asked = []

    def spy(project_dir, work, security, network_tools, no_optional):
        asked.append(network_tools)
        return False, ""

    monkeypatch.setattr(sg, "scan", spy)
    run(project, monkeypatch)
    write_security(project, "options.json", {"networkTools": True})
    run(project, monkeypatch)
    run(project, monkeypatch, "--network-tools")
    assert asked == [False, True, True]


def test_without_the_opt_in_the_online_lookups_are_listed_as_not_checked(project, monkeypatch):
    monkeypatch.setattr(sys, "argv", ["security_gate.py", "--project", str(project)])
    sg.main()
    tools = json.loads((project / "security" / "tools.json").read_text(encoding="utf-8"))
    assert {"osv-scanner", "trivy"} <= {t["tool"] for t in tools["skipped"]}
    assert all("internet" in t["reason"] for t in tools["skipped"] if t["tool"] in ("osv-scanner", "trivy"))
    assert not {"osv-scanner", "trivy"} & set(tools["ran"])


# ------------------------------------------------------------------ signed mode: a person's decision needs Studio's signature
class Studio:
    """Studio's key pair: the public half goes where signed_chat.js looks for it (ORKEST_STUDIO_HOME), the private half signs decisions."""

    def __init__(self, tmp_path, monkeypatch):
        pytest.importorskip("cryptography")
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        self.key = Ed25519PrivateKey.generate()
        home = tmp_path / "studio-home"
        home.mkdir()
        pem = self.key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
        (home / "approval-key.pub.pem").write_bytes(pem)
        monkeypatch.setenv("ORKEST_STUDIO_HOME", str(home))

    def record(self, rule="JW-04", file=WORKER, line=2, disposition="LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files", project="shop", **changes) -> dict:
        text = json.dumps(["orkest-triage-v1", project, rule, file, line, disposition, reason], ensure_ascii=False, separators=(",", ":"))
        rec = {"rule": rule, "file": file, "line": line, "disposition": disposition, "reason": reason, "decidedAt": "2026-11-28T10:00:00Z",
               "sig": base64.b64encode(self.key.sign(text.encode())).decode()}
        rec.update(changes)
        return rec


def write_decisions(project: Path, records) -> None:
    (project / "security").mkdir(exist_ok=True)
    (project / "security" / "studio-decisions.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")


needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="signed decisions are checked with node")


@needs_node
def test_a_forged_dismissal_of_a_high_finding_blocks_in_signed_mode(project, monkeypatch, tmp_path):
    Studio(tmp_path, monkeypatch)
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    assert run(project, monkeypatch) == 1
    assert result(project)["blockers"] == 1


@needs_node
def test_a_dismissal_with_a_studio_signed_decision_is_accepted(project, monkeypatch, tmp_path):
    studio = Studio(tmp_path, monkeypatch)
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    write_decisions(project, [studio.record()])
    assert run(project, monkeypatch) == 0
    assert result(project)["passed"] is True


@needs_node
@pytest.mark.parametrize("change", [
    {"project": "other"},                         # signed for another project folder
    {"reason": "edited after signing"},           # the person said something else
    {"sig": ""},                                  # not signed
    {"sig": "AAAA"},                              # a signature that is not Studio's
    {"line": 3},                                  # another finding
    {"disposition": "NEEDS-HUMAN"},               # another decision
])
def test_a_wrong_edited_or_unsigned_record_does_not_count(project, monkeypatch, tmp_path, change):
    studio = Studio(tmp_path, monkeypatch)
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    rec = studio.record(**{k: v for k, v in change.items() if k == "project"})
    rec.update({k: v for k, v in change.items() if k != "project"})
    write_decisions(project, [rec])
    assert run(project, monkeypatch) == 1


@needs_node
def test_a_forged_severity_downgrade_blocks_in_signed_mode_and_a_signed_one_passes(project, monkeypatch, tmp_path):
    studio = Studio(tmp_path, monkeypatch)
    write_security(project, "triage.json", triage("CONFIRMED", severity="Low", reason="harmless"))
    assert run(project, monkeypatch) == 1
    write_decisions(project, [studio.record(disposition="severity:Low", reason="harmless")])
    assert run(project, monkeypatch) == 0


@needs_node
def test_a_suppression_of_a_high_finding_needs_a_signed_record_in_signed_mode(project, monkeypatch, tmp_path):
    studio = Studio(tmp_path, monkeypatch)
    write_security(project, "triage.json", triage("CONFIRMED"))
    write_security(project, "suppressions.json", suppression())
    assert run(project, monkeypatch) == 1  # approved_by is not trusted in signed mode
    write_decisions(project, [studio.record(disposition="suppress", reason="reviewed with the security lead")])
    assert run(project, monkeypatch) == 0


def test_unsigned_mode_is_unchanged_a_dismissal_needs_no_signature(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    assert run(project, monkeypatch) == 0
    write_security(project, "triage.json", triage("CONFIRMED", severity="Low", reason="harmless"))
    assert run(project, monkeypatch) == 0


# ------------------------------------------------------------------ a suppression names one finding
TWO_HITS = "class AssignWorker {\n  Object o = new ObjectInputStream(in).readObject();\n  int a;\n  int b;\n  int c;\n  Object p = new ObjectInputStream(in).readObject();\n}\n"


def test_a_suppression_of_one_line_does_not_hide_a_second_finding_in_the_same_file(project, monkeypatch):
    (project / WORKER).write_text(TWO_HITS, encoding="utf-8")
    write_security(project, "triage.json", {"summary": "r", "findings": [{"rule": "JW-04", "file": WORKER, "line": n, "status": "CONFIRMED"} for n in (2, 6)]})
    write_security(project, "suppressions.json", suppression(line=2))
    assert run(project, monkeypatch) == 1
    assert result(project)["blockers"] == 1
    assert any(f"{WORKER}:6" in reason for reason in result(project)["reasons"])
    write_security(project, "suppressions.json", suppression(line=2) + suppression(line=6))
    assert run(project, monkeypatch) == 0


def test_a_suppression_naming_no_line_or_fingerprint_suppresses_nothing(project, monkeypatch):
    write_security(project, "triage.json", triage("CONFIRMED"))
    write_security(project, "suppressions.json", [{k: v for k, v in suppression()[0].items() if k != "line"}])
    assert run(project, monkeypatch) == 1


def test_a_suppression_can_name_the_finding_by_fingerprint(project, monkeypatch):
    write_security(project, "triage.json", triage("CONFIRMED"))
    run(project, monkeypatch)
    finding = json.loads((project / "security" / "findings.json").read_text(encoding="utf-8"))["findings"][0]
    write_security(project, "suppressions.json", [{k: v for k, v in suppression()[0].items() if k != "line"} | {"fingerprint": finding["fingerprint"]}])
    assert run(project, monkeypatch) == 0


# ------------------------------------------------------------------ skipped is not passed
def test_a_source_file_over_the_size_cap_fails_the_gate_and_is_listed(project, monkeypatch):
    (project / "backend/src/main/java/app/workers/Huge.java").write_text("// " + "x" * 2_100_000 + "\nclass Huge {}\n", encoding="utf-8")
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    assert run(project, monkeypatch) == 1
    r = result(project)
    assert r["passed"] is False
    assert any("NOT scanned" in reason and "Huge.java" in reason and "larger than 2 MB" in reason for reason in r["reasons"])
    assert any(x["check"].endswith("Huge.java") and x["optional"] is False for x in r["checksSkipped"])


def test_optional_scanners_that_were_not_run_are_listed_as_optional_and_do_not_fail(project, monkeypatch):
    write_security(project, "triage.json", triage("LIKELY-FALSE-POSITIVE", reason="the stream only reads our own files"))
    assert run(project, monkeypatch) == 0
    skipped = result(project)["checksSkipped"]
    assert skipped and all(x["optional"] is True for x in skipped)


# ------------------------------------------------------------------ build output folders
def test_a_source_package_called_build_below_src_is_scanned_but_build_output_is_not(project, monkeypatch):
    bad = "class Bad {\n  Object o = new ObjectInputStream(in).readObject();\n}\n"
    for rel in ("backend/src/main/java/app/build/Bad.java", "backend/src/main/java/app/dist/Bad.java", "backend/build/Bad.java", "backend/target/classes/Bad.java",
                "frontend/node_modules/lib/Bad.java"):
        path = project / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(bad, encoding="utf-8")
    run(project, monkeypatch)
    files = {f["file"] for f in json.loads((project / "security" / "findings.json").read_text(encoding="utf-8"))["findings"]}
    assert files == {WORKER, "backend/src/main/java/app/build/Bad.java", "backend/src/main/java/app/dist/Bad.java"}
