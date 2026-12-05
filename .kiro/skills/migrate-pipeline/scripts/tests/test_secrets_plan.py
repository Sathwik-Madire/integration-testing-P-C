"""secrets_plan.py: names, references and a leak scan; a secret VALUE never appears anywhere."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from mfixtures import run_tool
import secrets_plan as sp

VALUE = "hunter2-Sup3rS3cret"


def _intake(ws: Path, **answers) -> None:
    (ws / "migration" / f"{ws.name}-intake.json").write_text(json.dumps({"discovered": {}, "answers": answers}), encoding="utf-8")


def _run(ws: Path, *args: str):
    return run_tool("secrets_plan.py", "--project", str(ws), *args)


def _names(ws: Path) -> dict[str, dict]:
    plan = json.loads(_run(ws, "plan", "--json").stdout)
    return {s["name"]: s for s in plan["secrets"]}


def test_nothing_is_needed_when_neither_data_nor_deployment_is_asked(workspace):
    _intake(workspace, migrateData="no", deployAfter="no (record 'not deployed')")
    assert _names(workspace) == {}


def test_names_follow_the_answers(workspace):
    _intake(workspace, migrateData="yes, rehearse first (recommended)", deployAfter="yes", clusterFlavor="saas", clusterAuth="oidc client credentials", platform="saas")
    names = _names(workspace)
    assert {"C7_JDBC_URL", "C7_DB_PASSWORD", "CAMUNDA_CLUSTER_ID", "CAMUNDA_CLIENT_SECRET"} <= set(names)
    assert names["C7_DB_PASSWORD"]["kind"] == "secret" and names["C7_JDBC_URL"]["kind"] == "setting"
    assert "data migration" in names["C7_DB_PASSWORD"]["usedBy"]
    assert "deployment and the migrated workers" in names["CAMUNDA_CLIENT_SECRET"]["usedBy"]


def test_a_chosen_connector_adds_a_proposed_secret_name(workspace):
    _intake(workspace, migrateData="no", deployAfter="no")
    b = workspace / "migration" / f"{workspace.name}-migration-bindings.json"
    data = json.loads(b.read_text(encoding="utf-8"))
    data["delegateDecisions"] = [{"c7Class": "com.acme.PayDelegate", "decision": "connector", "templateId": "x"}]
    b.write_text(json.dumps(data), encoding="utf-8")
    name = _names(workspace)["PAYDELEGATE_CREDENTIAL"]
    assert name["required"] is False and "rename it" in name["purpose"]


@pytest.mark.parametrize("source,ref,ok", [
    ("env", "C7_DB_PASSWORD", True),
    ("env", VALUE, False),            # a value typed into the name field
    ("env", "lower_case", False),
    ("manager", "kv/data/camunda", True),
    ("manager", "has a space", False),
    ("later", None, True),
    ("env", None, False),
])
def test_only_names_and_references_are_accepted(workspace, source, ref, ok):
    _intake(workspace, migrateData="yes", clusterFlavor="self-managed", clusterAuth="basic")
    _run(workspace, "plan")
    args = ["reference", "--name", "C7_DB_PASSWORD", "--source", source] + (["--ref", ref] if ref else [])
    done = _run(workspace, *args)
    assert (done.returncode == 0) == ok, done.stdout + done.stderr
    assert VALUE not in done.stdout + done.stderr


def test_a_file_inside_the_project_is_refused_and_one_outside_is_accepted(workspace, tmp_path):
    _intake(workspace, migrateData="yes", clusterFlavor="self-managed", clusterAuth="basic")
    _run(workspace, "plan")
    inside = _run(workspace, "reference", "--name", "C7_DB_PASSWORD", "--source", "file", "--ref", str(workspace / ".secrets" / "x.env"))
    assert inside.returncode == 1 and "outside the project" in inside.stderr
    outside = tmp_path / "keep" / "camunda.env"
    outside.parent.mkdir()
    outside.write_text(f"C7_DB_PASSWORD={VALUE}\n", encoding="utf-8")
    ok = _run(workspace, "reference", "--name", "C7_DB_PASSWORD", "--source", "file", "--ref", str(outside))
    assert ok.returncode == 0


def test_an_unknown_name_is_refused(workspace):
    _intake(workspace, migrateData="yes", clusterFlavor="self-managed", clusterAuth="basic")
    _run(workspace, "plan")
    assert _run(workspace, "reference", "--name", "NOT_A_NAME", "--source", "later").returncode == 1


def test_status_waits_then_opens_and_never_prints_a_value(workspace, tmp_path, monkeypatch):
    _intake(workspace, migrateData="yes", clusterFlavor="self-managed", clusterAuth="basic")
    plan = json.loads(_run(workspace, "plan", "--json").stdout)
    waiting = _run(workspace, "status")
    assert waiting.returncode == 3 and "AWAITING-REFERENCES" in waiting.stderr

    monkeypatch.setenv("MY_DB_PASS", VALUE)
    for s in plan["secrets"]:
        done = _run(workspace, "reference", "--name", s["name"], "--source", "env", "--ref", "MY_DB_PASS" if s["name"] == "C7_DB_PASSWORD" else s["name"])
        assert done.returncode == 0, done.stderr
    opened = _run(workspace, "status")
    assert opened.returncode == 0
    row = next(line for line in opened.stdout.splitlines() if line.startswith("C7_DB_PASSWORD"))
    assert " set " in row
    assert VALUE not in opened.stdout + opened.stderr


def test_manifest_lists_names_only_and_protects_the_folder(workspace, monkeypatch):
    _intake(workspace, migrateData="yes", clusterFlavor="self-managed", clusterAuth="basic")
    _run(workspace, "plan")
    monkeypatch.setenv("MY_DB_PASS", VALUE)
    _run(workspace, "reference", "--name", "C7_DB_PASSWORD", "--source", "env", "--ref", "MY_DB_PASS")
    assert _run(workspace, "manifest").returncode == 0
    text = (workspace / "docs" / f"{workspace.name}-secrets-manifest.md").read_text(encoding="utf-8")
    assert "`C7_DB_PASSWORD`" in text and "MY_DB_PASS" in text and VALUE not in text
    ignore = (workspace / ".gitignore").read_text(encoding="utf-8")
    assert ".secrets/" in ignore and "*.env" in ignore
    assert (workspace / ".secrets" / ".gitignore").read_text(encoding="utf-8").startswith("*")


def test_scan_finds_a_literal_and_never_prints_it(workspace):
    res = workspace / "app" / "src" / "main" / "resources"
    res.mkdir(parents=True)
    (res / "application.yaml").write_text(f"camunda:\n  client:\n    auth:\n      client-secret: {VALUE}\n", encoding="utf-8")
    done = _run(workspace, "scan")
    assert done.returncode == 1
    assert "app/src/main/resources/application.yaml:4" in done.stdout
    assert VALUE not in done.stdout + done.stderr


def test_scan_accepts_placeholders_and_references(workspace):
    res = workspace / "app" / "src" / "main" / "resources"
    res.mkdir(parents=True)
    (res / "application.yaml").write_text("camunda:\n  client:\n    auth:\n      client-secret: ${CAMUNDA_CLIENT_SECRET}\nspring:\n  datasource:\n    password: {{secrets.DB_PASSWORD}}\n", encoding="utf-8")
    assert _run(workspace, "scan").returncode == 0


def test_scan_catches_a_key_in_a_url_and_a_private_key(workspace):
    res = workspace / "docs"
    res.mkdir(exist_ok=True)
    (res / "x.md").write_text(f"jdbc: postgresql://app:{VALUE}@db.example:5432/x\n-----BEGIN RSA PRIVATE KEY-----\n", encoding="utf-8")
    done = _run(workspace, "scan", "--json")
    rules = {h["rule"] for h in json.loads(done.stdout)["leaks"]}
    assert done.returncode == 1 and {"password-in-url", "private-key"} <= rules
    assert VALUE not in done.stdout


def test_the_original_c7_snapshot_is_reported_apart_and_does_not_fail(workspace):
    snap = workspace / "c7-source" / "src" / "main" / "resources"
    snap.mkdir(parents=True, exist_ok=True)
    (snap / "application.yaml").write_text(f"spring:\n  datasource:\n    password: {VALUE}\n", encoding="utf-8")
    done = _run(workspace, "scan", "--json")
    data = json.loads(done.stdout)
    assert done.returncode == 0 and data["leaks"] == [] and data["inOriginalSnapshot"]
    assert VALUE not in done.stdout


def test_helper_rejects_values_directly():
    p = type("P", (), {"root": Path("/tmp/none")})()
    assert sp.check_reference(p, "A_B", "env", VALUE, {"A_B"})
    assert sp.check_reference(p, "A_B", "env", "A_B", {"A_B"}) is None
