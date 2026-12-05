"""Data-migration workflow, deployment tool, preflight, intake, safeguards, change summary and the outcome report."""
from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import pytest

from mfixtures import REPO_ROOT, run_tool  # first: puts tools/migrate on sys.path

from c7c8 import datamig  # noqa: E402
from lxml import etree  # noqa: E402


def convert(ws: Path, *extra: str):
    done = run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force", *extra)
    assert done.returncode == 0, done.stdout + done.stderr
    return done


# ---- converter changes -------------------------------------------------------------------------------------------------
def test_migrator_listener_goes_into_a_separate_copy_and_resources_stay_clean(workspace):
    convert(workspace, "--migrator-listener")
    clean = (workspace / "resources" / "loan-origination.bpmn").read_text(encoding="utf-8")
    variant = (workspace / "resources-data-migration" / "loan-origination.bpmn").read_text(encoding="utf-8")
    assert 'type="migrator"' not in clean and 'type="migrator"' in variant
    b = json.loads((workspace / "migration" / f"{workspace.name}-migration-bindings.json").read_text(encoding="utf-8"))
    assert "migrator" not in [j["jobType"] for j in b["jobTypeBindings"]]
    assert b["dataMigration"]["listenerAddedTo"] == ["loan-origination"]


def test_ensure_listener_is_idempotent_and_reports_message_only_processes():
    ns = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"'
    none_start = etree.ElementTree(etree.fromstring(f'<bpmn:definitions {ns}><bpmn:process id="p" isExecutable="true"><bpmn:startEvent id="s"/></bpmn:process></bpmn:definitions>'))
    assert datamig.ensure_migrator_listener(none_start)["added"] == ["p"]
    assert datamig.ensure_migrator_listener(none_start)["already"] == ["p"]
    msg = etree.ElementTree(etree.fromstring(f'<bpmn:definitions {ns}><bpmn:process id="m" isExecutable="true"><bpmn:startEvent id="s"><bpmn:messageEventDefinition/></bpmn:startEvent></bpmn:process></bpmn:definitions>'))
    assert datamig.ensure_migrator_listener(msg)["no_none_start"] == ["m"]


def test_builtin_converter_is_recorded_and_a_silent_fallback_opens_an_item(workspace):
    convert(workspace)  # explicit builtin: a finding, but no open item (the person chose it)
    b = json.loads((workspace / "migration" / f"{workspace.name}-migration-bindings.json").read_text(encoding="utf-8"))
    assert b["converter"]["used"] == "builtin-converter" and not b["converter"]["fellBackFromAuto"]
    assert not any(o["id"] == "OI-converter" for o in b["openItems"])
    f = json.loads((workspace / "migration" / "converter" / "findings.json").read_text(encoding="utf-8"))["findings"]
    assert any(x["category"] == "converter-builtin" for x in f)


def test_require_official_fails_without_the_jar(workspace, tmp_path):
    env_home = {**os.environ, "ORKEST_HOME": str(tmp_path / "nohome")}
    import subprocess
    done = subprocess.run([sys.executable, str(REPO_ROOT / ".claude/skills/c7-bpmn-conversion/scripts/convert_models.py"), "--project", str(workspace), "--require-official"],
                          capture_output=True, text=True, env=env_home)
    assert done.returncode == 1 and "official converter" in (done.stderr + done.stdout).lower()


def test_8_8_uses_the_0_2_converter_train():
    from c7c8 import official
    assert official.converter_version("8.8").startswith("0.2.")
    assert official.converter_version("8.9").startswith("0.3.")


# ---- config and secrets ------------------------------------------------------------------------------------------------
def test_rendered_config_has_placeholders_only():
    text = datamig.render_migrator_config("history", with_c8_db=True, tenant_ids=None, client_mode="saas", auth_method="oidc",
                                          c7_driver="org.postgresql.Driver", c8_driver="org.postgresql.Driver")
    assert "${C7_DB_PASSWORD}" in text and "${C8_CLIENT_SECRET}" in text
    assert "data-source: C8" in text  # C8 datasource configured before the first run (docs warning)
    assert not any(ch in text for ch in ("hunter2",))


def test_mask_url_hides_credentials():
    assert "s3cret" not in datamig.mask_url("jdbc:postgresql://u:s3cret@host/db?password=s3cret")
    assert datamig.db_vendor("jdbc:postgresql://h/db") == "postgresql" and datamig.db_vendor("jdbc:h2:mem:x") == "h2"


# ---- data migration workflow -------------------------------------------------------------------------------------------
def fake_migrator(home: Path, body: str = "echo migrated process-instance"):
    home.mkdir(parents=True)
    if os.name == "nt":
        (home / "start.bat").write_text(f"@echo off\r\necho password=hunter2\r\n{body}\r\nexit /b 0\r\n", encoding="utf-8")
    else:
        f = home / "start.sh"
        f.write_text(f"#!/bin/sh\necho password=hunter2\n{body}\nexit 0\n", encoding="utf-8")
        f.chmod(f.stat().st_mode | stat.S_IEXEC)


def dm(ws, *args):
    import subprocess
    # The database password comes from the environment (the secret store fills it); a file is never read for a credential.
    return subprocess.run([sys.executable, str(REPO_ROOT / ".claude/skills/c7-data-migration/scripts/data_migrate.py"), "--project", str(ws), *args],
                          capture_output=True, text=True, cwd=REPO_ROOT, env={**os.environ, "C7_DB_PASSWORD": "pw"})


def prepare(ws, tmp_path):
    convert(ws, "--migrator-listener")
    home = tmp_path / "migrator"
    fake_migrator(home)
    assert dm(ws, "config", "--mode", "runtime").returncode == 0
    secrets = ws / ".secrets" / "data-migration.env"
    secrets.write_text("C7_JDBC_URL=jdbc:h2:mem:x\nC7_DB_USER=sa\nC8_GRPC_ADDRESS=http://localhost:26500\nC8_REST_ADDRESS=http://localhost:8080\n", encoding="utf-8")
    return home


def approve(ws, stage, *, by="Ada", ok=True):
    phrase = f"I APPROVE {ws.name} {stage} runtime" if ok else "yes"
    return dm(ws, "approve", "--stage", stage, "--mode", "runtime", "--confirm", phrase, "--by", by, "--backup-confirmed", "--c7-stopped")


def test_run_is_refused_without_approval_and_production_without_a_reconciled_rehearsal(workspace, tmp_path):
    home = prepare(workspace, tmp_path)
    assert dm(workspace, "run", "--stage", "rehearsal", "--mode", "runtime", "--migrator-home", str(home)).returncode == 1
    assert approve(workspace, "rehearsal", ok=False).returncode == 1  # not the exact phrase
    done = dm(workspace, "run", "--stage", "production", "--mode", "runtime", "--migrator-home", str(home), "--confirm-target", "mem")
    assert done.returncode == 1 and "rehearsal" in done.stderr


def test_rehearsal_run_redacts_logs_and_a_reconciled_rehearsal_unlocks_production(workspace, tmp_path):
    home = prepare(workspace, tmp_path)
    assert approve(workspace, "rehearsal").returncode == 0
    done = dm(workspace, "run", "--stage", "rehearsal", "--mode", "runtime", "--migrator-home", str(home))
    assert done.returncode == 0, done.stdout + done.stderr
    logs = list((workspace / "migration" / "data-migration-logs").glob("*.log"))
    assert logs and "hunter2" not in logs[0].read_text(encoding="utf-8")
    # one approval = one run
    assert dm(workspace, "run", "--stage", "rehearsal", "--mode", "runtime", "--migrator-home", str(home)).returncode == 1
    # production needs a reconciled rehearsal
    bad = dm(workspace, "reconcile", "--stage", "rehearsal", "--mode", "runtime", "--expected", "10", "--migrated", "7", "--skipped", "1")
    assert bad.returncode == 1 and "MISMATCH" in bad.stdout
    good = dm(workspace, "reconcile", "--stage", "rehearsal", "--mode", "runtime", "--expected", "10", "--migrated", "8", "--skipped", "2")
    assert good.returncode == 0
    assert approve(workspace, "production").returncode == 0
    prod_no_target = dm(workspace, "run", "--stage", "production", "--mode", "runtime", "--migrator-home", str(home))
    assert prod_no_target.returncode == 1 and "confirm-target" in prod_no_target.stderr
    assert dm(workspace, "run", "--stage", "production", "--mode", "runtime", "--migrator-home", str(home), "--confirm-target", "wrong-host").returncode == 1


def test_changing_the_models_after_approval_invalidates_it(workspace, tmp_path):
    home = prepare(workspace, tmp_path)
    assert approve(workspace, "rehearsal").returncode == 0
    f = workspace / "resources" / "loan-origination.bpmn"
    f.write_text(f.read_text(encoding="utf-8") + "\n<!-- edited -->", encoding="utf-8")
    done = dm(workspace, "run", "--stage", "rehearsal", "--mode", "runtime", "--migrator-home", str(home))
    assert done.returncode == 1 and "models changed" in done.stderr


def test_saas_history_is_blocked_by_preflight(workspace):
    convert(workspace, "--migrator-listener")
    done = dm(workspace, "preflight", "--mode", "history", "--platform", "saas", "--history-level", "full")
    assert done.returncode == 1 and "SaaS" in done.stdout


def test_dry_run_is_labelled_static_and_lists_blockers(workspace):
    convert(workspace)  # no migration-window copy -> listener blocker
    assert dm(workspace, "dry-run").returncode == 0
    out = json.loads((workspace / "migration" / f"{workspace.name}-data-migration-dryrun.json").read_text(encoding="utf-8"))
    assert out["kind"] == "static-prediction" and any(b["severity"] == "BLOCKER" for b in out["blockers"])


# ---- deployment ---------------------------------------------------------------------------------------------------------
def dc(ws, *args, env=None):
    import subprocess
    return subprocess.run([sys.executable, str(REPO_ROOT / ".claude/skills/c8-deploy/scripts/deploy_cluster.py"), "--project", str(ws), *args],
                          capture_output=True, text=True, env={**{k: v for k, v in os.environ.items() if not k.startswith("CAMUNDA_")}, **(env or {})})


def test_preflight_catches_duplicate_ids_and_c7_residue(workspace):
    convert(workspace)
    res = workspace / "resources"
    (res / "copy.bpmn").write_text((res / "loan-origination.bpmn").read_text(encoding="utf-8"), encoding="utf-8")
    out = run_tool("deploy_preflight.py", "--project", str(workspace))
    assert out.returncode == 1 and "duplicate-id" in out.stdout


def test_preflight_passes_on_a_clean_conversion(workspace):
    convert(workspace)
    assert run_tool("deploy_preflight.py", "--project", str(workspace)).returncode == 0


def test_deploy_needs_credentials_the_exact_approval_and_https(workspace):
    convert(workspace)
    miss = dc(workspace, "deploy", "--flavor", "saas")
    assert miss.returncode == 1 and "missing values (names only)" in miss.stderr
    env = {"CAMUNDA_REST_ADDRESS": "http://cluster.example.com:8080"}
    insecure = dc(workspace, "deploy", "--approve-deploy", "x", env=env)
    assert insecure.returncode == 1 and "plain http" in (insecure.stderr + insecure.stdout)
    local = dc(workspace, "deploy", env={"CAMUNDA_REST_ADDRESS": "http://localhost:1"})
    assert local.returncode == 1 and "DEPLOY" in local.stderr  # exact approval phrase demanded before any call


def test_secrets_never_reach_output(workspace):
    convert(workspace)
    out = dc(workspace, "inputs", "--flavor", "saas", env={"CAMUNDA_CLIENT_SECRET": "TOPSECRET123", "CAMUNDA_CLIENT_ID": "id"})
    assert "TOPSECRET123" not in out.stdout + out.stderr


# ---- intake -----------------------------------------------------------------------------------------------------------------
def test_intake_discovers_the_database_and_never_stores_credentials(workspace, tmp_path):
    src = REPO_ROOT / ".claude" / "skills" / "migrate-pipeline" / "scripts" / "samples" / "c7-loan-springboot"
    done = run_tool("intake.py", "discover", "--source", str(src), "--project", str(workspace))
    d = json.loads(done.stdout)
    assert d["bpmnFiles"] == 1 and d["dbVendor"] == "h2" and d["hasDataSource"] is True
    bad = run_tool("intake.py", "record", "--project", str(workspace), "--set", "dbPassword=abc")
    assert bad.returncode == 1
    q = json.loads(run_tool("intake.py", "questions", "--project", str(workspace), "--group", "3").stdout)
    keys = [x["key"] for x in q[0]["ask"]]
    assert "dataLocation" not in keys and any(s["key"] == "dataLocation" for s in q[0]["skippedBecauseDiscovered"])
    assert all(len(g["ask"]) <= 4 for g in json.loads(run_tool("intake.py", "questions", "--project", str(workspace)).stdout))


# ---- safeguards ---------------------------------------------------------------------------------------------------------------
def test_frozen_tests_need_an_approval_and_mocks_are_listed(workspace):
    t = workspace / "app" / "src" / "test" / "java" / "a"
    t.mkdir(parents=True)
    (t / "ATest.java").write_text('class ATest { void x(){ ctx.mockJobWorker("pay"); } }', encoding="utf-8")
    sg = lambda *a: run_tool("cpt_safeguards.py", "--project", str(workspace), *a)  # noqa: E731
    assert sg("freeze", "--by", "Ada").returncode == 0 and sg("verify-freeze").returncode == 0
    (t / "ATest.java").write_text('class ATest { void x(){ } }', encoding="utf-8")
    assert sg("verify-freeze").returncode == 1
    assert sg("verify-freeze", "--approve-changes", "--by", "Ada").returncode == 1  # a reason is required
    assert sg("verify-freeze", "--approve-changes", "--by", "Ada", "--reason", "owner said remove").returncode == 0
    (t / "ATest.java").write_text('class ATest { void x(){ ctx.mockJobWorker("pay"); } }', encoding="utf-8")
    assert sg("mocks").returncode == 1
    key = json.loads((workspace / "migration" / f"{workspace.name}-test-mocks.json").read_text(encoding="utf-8"))["found"][0]
    assert sg("mocks", "--approve", key).returncode == 0


def test_two_runs_must_be_identical(workspace):
    rep = workspace / "app" / "target" / "surefire-reports"
    rep.mkdir(parents=True)
    xml = '<testsuite><testcase classname="A" name="t1"/><testcase classname="A" name="t2">{}</testcase></testsuite>'
    sg = lambda *a: run_tool("cpt_safeguards.py", "--project", str(workspace), *a)  # noqa: E731
    (rep / "TEST-A.xml").write_text(xml.format(""), encoding="utf-8")
    assert sg("record-run", "--label", "1").returncode == 0
    (rep / "TEST-A.xml").write_text(xml.format("<failure/>"), encoding="utf-8")
    assert sg("record-run", "--label", "2").returncode == 0
    out = sg("compare-runs")
    assert out.returncode == 1 and "flaky" in out.stdout


# ---- change summary and outcome report ---------------------------------------------------------------------------------------
def test_change_summary_counts_models(workspace):
    convert(workspace)
    out = run_tool("change_summary.py", "--project", str(workspace))
    assert out.returncode == 0 and "BPMN/DMN/forms" in out.stdout
    s = json.loads((workspace / "migration" / f"{workspace.name}-change-summary.json").read_text(encoding="utf-8"))
    assert s["rows"]["BPMN/DMN/forms"]["files"] == 2 and s["note"]


def test_outcome_report_never_says_ready_without_evidence_and_goes_stale(workspace):
    convert(workspace)
    gen = run_tool("outcome_report.py", "--project", str(workspace), "generate")
    assert gen.returncode == 0, gen.stderr
    text = (workspace / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")
    for heading in ("Executive summary", "Fully converted", "Partially converted", "Not converted", "Requires human review", "Recommended actions",
                    "Data migration status", "Deployment status", "Cannot be verified"):
        assert heading in text
    assert "INCOMPLETE" in text and "Not deployed" in text
    assert run_tool("outcome_report.py", "--project", str(workspace), "check").returncode == 0
    run_tool("intake.py", "record", "--project", str(workspace), "--set", "deployAfter=yes")
    assert run_tool("outcome_report.py", "--project", str(workspace), "check").returncode == 1  # inputs changed
    # MIGRATION_REPORT.md is never created or touched by the new report
    assert not (workspace / "MIGRATION_REPORT.md").exists()


def test_report_flags_no_data_found(workspace, tmp_path):
    convert(workspace)
    empty = tmp_path / "emptysrc"
    (empty / "src").mkdir(parents=True)
    run_tool("intake.py", "discover", "--source", str(empty), "--project", str(workspace))
    run_tool("outcome_report.py", "--project", str(workspace), "generate")
    assert "No C7 data found to migrate" in (workspace / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")


def test_non_executable_processes_are_not_runtime_blockers(tmp_path):
    ns = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"'
    res = tmp_path / "resources"
    res.mkdir()
    (res / "p.bpmn").write_text(f'<bpmn:definitions {ns}><bpmn:process id="doc" isExecutable="false"><bpmn:startEvent id="s"><bpmn:messageEventDefinition/></bpmn:startEvent></bpmn:process></bpmn:definitions>', encoding="utf-8")
    assert datamig.model_blockers(res, tmp_path / "none") == []


def test_report_lists_actions_for_data_blockers_and_stub_wording(workspace):
    convert(workspace)  # no migration-window copy -> hard blocker once data is wanted
    run_tool("intake.py", "record", "--project", str(workspace), "--set", "migrateData=yes, rehearse first")
    run_tool("data_migrate.py", "--project", str(workspace), "dry-run")
    run_tool("outcome_report.py", "--project", str(workspace), "generate")
    text = (workspace / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")
    assert "data-migration blocker" in text and "planned: no worker written yet" in text
    assert "deploy.Offline" not in text


# ---- deployment against a fake Camunda REST server (no real cluster; shapes follow the documented /v2 API, UNVERIFIED live) ----------
import threading  # noqa: E402
from http.server import BaseHTTPRequestHandler, HTTPServer  # noqa: E402
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder


class FakeCluster:
    def __init__(self):
        self.calls, self.deployed = [], {}
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, obj, code=200):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _body(self):
                return self.rfile.read(int(self.headers.get("Content-Length") or 0))

            def do_GET(self):
                outer.calls.append(("GET", self.path, self.headers.get("Authorization")))
                if self.path.endswith("/topology"):
                    return self._send({"brokers": [{}], "clusterSize": 1})
                if "/process-instances/" in self.path:
                    return self._send({"state": "COMPLETED"})
                if self.path.endswith("/xml"):  # the real endpoint returns raw text/xml
                    body = b"<old/>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/xml")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self._send({}, 404)

            def do_POST(self):
                raw = self._body()
                outer.calls.append(("POST", self.path, self.headers.get("Authorization")))
                if self.path == "/oauth/token":
                    return self._send({"access_token": "TOKEN-XYZ"})
                if self.path.endswith("/process-definitions/search"):
                    return self._send({"items": [{"processDefinitionId": k, "version": v, "processDefinitionKey": 1} for k, v in outer.deployed.items()]})
                if self.path.endswith("/deployments"):
                    import re
                    for pid in re.findall(rb'<bpmn\d*:process id="([^"]+)"', raw):
                        outer.deployed[pid.decode()] = outer.deployed.get(pid.decode(), 0) + 1
                    items = [{"processDefinition": {"processDefinitionId": k, "processDefinitionVersion": v}} for k, v in outer.deployed.items()]
                    return self._send({"deploymentKey": "2251", "deployments": items})
                if self.path.endswith("/process-instances"):
                    return self._send({"processInstanceKey": "99"})
                self._send({}, 404)

        self.srv = HTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()


def test_deploy_verify_and_smoke_against_a_fake_cluster_with_basic_auth(workspace):
    convert(workspace)
    fake = FakeCluster()
    try:
        env = {"CAMUNDA_REST_ADDRESS": f"http://127.0.0.1:{fake.port}", "CAMUNDA_BASIC_AUTH_USERNAME": "demo", "CAMUNDA_BASIC_AUTH_PASSWORD": "S3CRETPW"}
        base = ("--flavor", "self-managed", "--auth", "basic")
        pre = dc(workspace, "preflight", *base, env=env)
        assert pre.returncode == 0, pre.stdout + pre.stderr
        wrong = dc(workspace, "deploy", *base, "--approve-deploy", "DEPLOY nope TO 127.0.0.1", env=env)
        assert wrong.returncode == 1 and not fake.deployed
        ok = dc(workspace, "deploy", *base, "--approve-deploy", f"DEPLOY {workspace.name} TO 127.0.0.1", env=env)
        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert fake.deployed == {"loan-origination": 1}
        again = dc(workspace, "deploy", *base, "--approve-deploy", f"DEPLOY {workspace.name} TO 127.0.0.1", env=env)
        assert again.returncode == 0 and fake.deployed == {"loan-origination": 2}
        backups = list((workspace / "deploy-backup").rglob("*.bpmn"))
        assert backups and backups[0].read_text(encoding="utf-8") == "<old/>"
        assert any(a and a.startswith("Basic ") for _, _, a in fake.calls)
        assert dc(workspace, "verify", *base, env=env).returncode == 0
        assert dc(workspace, "smoke", *base, env=env).returncode == 1  # needs --confirm-smoke
        sm = dc(workspace, "smoke", *base, "--confirm-smoke", env=env)
        assert sm.returncode == 0 and "COMPLETED" in sm.stdout
        res = (workspace / "migration" / f"{workspace.name}-deployment-result.json").read_text(encoding="utf-8")
        data = json.loads(res)
        assert data["deployed"] is True and data["deploy"]["host"] == "127.0.0.1" and data["verify"]["ok"] is True
        assert "S3CRETPW" not in res and "S3CRETPW" not in ok.stdout + ok.stderr
        # the report shows the deployment
        run_tool("outcome_report.py", "--project", str(workspace), "generate")
        assert "Deployed at" in (workspace / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")
    finally:
        fake.close()


def test_oidc_token_flow_and_timer_gate(workspace):
    convert(workspace)
    fake = FakeCluster()
    try:
        env = {"CAMUNDA_REST_ADDRESS": f"http://127.0.0.1:{fake.port}", "CAMUNDA_OAUTH_URL": f"http://127.0.0.1:{fake.port}/oauth/token",
               "CAMUNDA_CLIENT_ID": "id", "CAMUNDA_CLIENT_SECRET": "CLIENTSECRET1", "CAMUNDA_TOKEN_AUDIENCE": "aud"}
        out = dc(workspace, "preflight", "--flavor", "self-managed", "--auth", "oidc", env=env)
        assert out.returncode == 0, out.stdout + out.stderr
        assert any(a == "Bearer TOKEN-XYZ" for _, _, a in fake.calls)
        assert "CLIENTSECRET1" not in out.stdout + out.stderr
        # a recurring timer start event blocks deployment until approved
        f = workspace / "resources" / "loan-origination.bpmn"
        t = f.read_text(encoding="utf-8")
        import re
        t2 = re.sub(r'(<bpmn\d*:startEvent id="StartEvent_LoanRequested"[^>]*>)', r'\1<bpmn:timerEventDefinition xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:timeCycle>R/PT1H</bpmn:timeCycle></bpmn:timerEventDefinition>', t, count=1)
        assert t2 != t
        f.write_text(t2, encoding="utf-8")
        blocked = dc(workspace, "deploy", "--flavor", "self-managed", "--auth", "oidc", "--approve-deploy", f"DEPLOY {workspace.name} TO 127.0.0.1", env=env)
        assert blocked.returncode == 1 and "timer" in blocked.stderr.lower() and not fake.deployed
    finally:
        fake.close()


def test_listing_parser_follows_the_migrators_real_output_format():
    import data_migrate
    migrated = ("13:27:14.007 [main] INFO x -- Starting migration\n"
                "Migration mappings for [Process Instances]:\nCamunda7-Id Camunda8-Key\nabc-1 2251799813685249\nabc-2 2251799813685250\n"
                "2026-11-10T13:27:15.361+05:30  INFO 9660 --- done\n")
    assert data_migrate.parse_listing(migrated) == {"Process Instance": ["abc-1 2251799813685249", "abc-2 2251799813685250"]}
    skipped = "Previously skipped [Process Instances]:\nid-9\nNo entities of type [Historic Incident] were skipped during previous migration\n"
    assert data_migrate.parse_listing(skipped) == {"Process Instance": ["id-9"], "Historic Incident": []}
    keys_not_stored = "[Historic Variables] keys are not stored as migration metadata, only showing Camunda 7 ids. Migrated [Historic Variables]:\nv1\n"
    assert data_migrate.parse_listing(keys_not_stored) == {"Historic Variable": ["v1"]}


def test_reconcile_with_explicit_counts(workspace, tmp_path):
    prepare(workspace, tmp_path)
    ok = dm(workspace, "reconcile", "--stage", "rehearsal", "--mode", "runtime", "--expected", "5", "--migrated", "5", "--skipped", "0")
    assert ok.returncode == 0 and "MATCH" in ok.stdout


def test_vendor_is_detected_from_the_secrets_file_and_the_official_listener_flag_is_not_passed(workspace):
    convert(workspace, "--migrator-listener")
    (workspace / ".secrets").mkdir(exist_ok=True)
    (workspace / ".secrets" / "data-migration.env").write_text("C7_JDBC_URL=jdbc:postgresql://h/db\n", encoding="utf-8")
    out = dm(workspace, "preflight", "--mode", "runtime", "--history-level", "full")
    assert "vendor postgresql" in out.stdout
    src = (REPO_ROOT / ".claude" / "skills" / "c7-bpmn-conversion" / "scripts" / "convert_models.py").read_text(encoding="utf-8")
    assert 'extra=["--add-data-migration-execution-listener"]' not in src  # the listener belongs only in resources-data-migration/


def test_smoke_survives_a_404_right_after_creation(workspace):
    convert(workspace)
    fake = FakeCluster()
    seen = {"n": 0}
    orig = fake.srv.RequestHandlerClass.do_GET

    def flaky(self):
        if "/process-instances/" in self.path and seen["n"] < 2:
            seen["n"] += 1
            return self._send({}, 404)
        return orig(self)

    fake.srv.RequestHandlerClass.do_GET = flaky
    try:
        env = {"CAMUNDA_REST_ADDRESS": f"http://127.0.0.1:{fake.port}"}
        sm = dc(workspace, "smoke", "--confirm-smoke", "--process", "loan-origination", env=env)
        assert sm.returncode == 0 and "COMPLETED" in sm.stdout and seen["n"] == 2
    finally:
        fake.close()


# ---- found by the real enterprise-style run on a Camunda 8 cluster ----------------------------------------------------
def test_listener_copy_is_rebuilt_from_the_current_resources_so_later_model_fixes_are_not_lost(workspace):
    convert(workspace, "--migrator-listener")
    main = next((workspace / "resources").glob("*.bpmn"))
    marker = "FIXED-AFTER-CONVERSION"
    main.write_text(main.read_text(encoding="utf-8").replace("<bpmn:process ", f'<!-- {marker} --><bpmn:process ', 1), encoding="utf-8")
    copy = workspace / "resources-data-migration" / main.name
    assert marker not in copy.read_text(encoding="utf-8")
    import sys
    sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
    from c7c8 import datamig
    assert main.name in datamig.sync_listener_copies(workspace / "resources", workspace / "resources-data-migration")
    text = copy.read_text(encoding="utf-8")
    assert marker in text and 'type="migrator"' in text
    assert 'type="migrator"' not in main.read_text(encoding="utf-8")


def test_converted_dmn_diagram_uses_the_dmn_namespace_and_preflight_catches_the_bpmn_one(tmp_path):
    ws = tmp_path / "p"
    (ws / "resources").mkdir(parents=True)
    bad = ('<?xml version="1.0" encoding="UTF-8"?><definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" '
           'xmlns:dmndi="https://www.omg.org/spec/DMN/20191111/DMNDI/" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" id="d" name="d" namespace="x">'
           '<decision id="k"><decisionTable id="t"><input id="i"><inputExpression id="e"><text>a</text></inputExpression></input>'
           '<output id="o" name="r"/></decisionTable></decision><dmndi:DMNDI><dmndi:DMNDiagram id="g"/></dmndi:DMNDI></definitions>')
    (ws / "resources" / "k.dmn").write_text(bad, encoding="utf-8")
    done = run_tool("deploy_preflight.py", "--project", str(ws))
    assert done.returncode == 1 and "dmn-di-namespace" in done.stdout
    import sys
    sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
    from c7c8 import dmn_convert
    from c7c8.common import DMNDC13_NS
    assert dmn_convert.DC == DMNDC13_NS and "DD/20100524" not in DMNDC13_NS


def test_code_gate_ignores_job_worker_mentioned_only_in_a_comment(tmp_path):
    import sys
    sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
    import code_gate
    src = tmp_path / "main" / "java" / "x"
    src.mkdir(parents=True)
    (tmp_path / "test" / "java").mkdir(parents=True)
    (tmp_path / "test" / "java" / "T.java").write_text("/** the application's own @JobWorker beans run here */\nclass T {}\n", encoding="utf-8")
    (src / "Bad.java").write_text("class Bad { @JobWorker(type=\"a\") void w() {} }\n", encoding="utf-8")
    found = code_gate.check_jobworker_package(tmp_path, {})
    assert any("Bad.java" in f for f in found) and not any("T.java" in f for f in found)


def test_outcome_report_shows_a_run_that_is_only_in_the_state_file(workspace, tmp_path):
    import json
    convert(workspace, "--migrator-listener")
    st = {"approvals": [], "runs": [{"stage": "rehearsal", "mode": "runtime", "exitCode": 0, "at": "t", "log": "l", "reconciled": True, "approvedBy": "x"}],
          "reconciliations": [{"stage": "rehearsal", "mode": "runtime", "expectedC7": 7, "migrated": 7, "skipped": 0, "verdict": "match"}]}
    (workspace / "migration" / f"{workspace.name}-data-migration-state.json").write_text(json.dumps(st), encoding="utf-8")
    assert run_tool("outcome_report.py", "--project", str(workspace), "generate").returncode == 0
    text = (workspace / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")
    assert "not run" not in text.split("## 7.")[1].split("## 8.")[0] and "match" in text


@pytest.mark.skipif(os.name != "nt", reason="the 260-character limit is a Windows limit")
def test_inventory_snapshot_survives_a_source_path_longer_than_260_characters(tmp_path):
    import sys
    sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
    import c7_inventory
    from c7c8.common import long_path
    deep = long_path(tmp_path) / "src" / ("d" * 60) / ("e" * 60) / ("f" * 60) / ("g" * 60) / "main"
    deep.mkdir(parents=True)
    (deep / "p.bpmn").write_text("<definitions/>", encoding="utf-8")
    assert len(str(deep)) > 260
    out = c7_inventory.snapshot(deep.parents[4], tmp_path / "snap")
    assert any(str(o).endswith("p.bpmn") for o in out)


def test_generated_cpt_test_raises_the_assertion_timeout(tmp_path):
    src = (_SKILLS / "c7-test-to-cpt" / "scripts" / "gen_cpt_tests.py").read_text(encoding="utf-8")
    assert "setAssertionTimeout" in src and "import io.camunda.process.test.api.CamundaAssert;" in src


def test_a_credential_is_never_read_from_the_secrets_file(tmp_path, monkeypatch):
    secrets = tmp_path / "x.env"
    secrets.write_text("C7_DB_PASSWORD=from-file\nCAMUNDA_CLIENT_SECRET=from-file\nC7_DB_USER=sa\n", encoding="utf-8")
    monkeypatch.delenv("C7_DB_PASSWORD", raising=False)
    monkeypatch.delenv("CAMUNDA_CLIENT_SECRET", raising=False)
    monkeypatch.delenv("C7_DB_USER", raising=False)
    values, missing = datamig.resolve_env(["C7_DB_PASSWORD", "CAMUNDA_CLIENT_SECRET", "C7_DB_USER"], secrets)
    assert values == {"C7_DB_USER": "sa"} and missing == ["C7_DB_PASSWORD", "CAMUNDA_CLIENT_SECRET"]
    monkeypatch.setenv("C7_DB_PASSWORD", "from-store")
    assert datamig.resolve_env(["C7_DB_PASSWORD"], secrets)[0] == {"C7_DB_PASSWORD": "from-store"}
