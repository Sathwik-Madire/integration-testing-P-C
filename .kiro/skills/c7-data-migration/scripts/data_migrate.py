#!/usr/bin/env python3
"""
data_migrate.py -- the safe, human-gated workflow around the OFFICIAL Camunda 7 Data Migrator (never a reimplementation).

    python .claude/skills/c7-data-migration/scripts/data_migrate.py --project projects/<slug> <command> [options]

Commands, in the order of use:
  preflight    Java 21+, migrator home, DB vendors, history level, models carry the `migrator` listener, per-process blockers,
               secrets present (names only). Writes migration/<slug>-data-migration-state.json. Exit 1 on a BLOCKER.
  dry-run      STATIC prediction of what the migrator will skip, from the inventory and the converted models. The official tool has
               NO dry-run flag; the real rehearsal is `run --stage rehearsal` on a COPY of the C7 database and a disposable cluster.
  config       Renders data-migration/application.yml with ${ENV} placeholders and a secrets template (.secrets/data-migration.env).
  approve      Records a human approval for one stage (rehearsal|production) and mode. Needs --confirm "I APPROVE <slug> <stage> <mode>".
  run          Runs the migrator (--runtime|--history|--identity). Refuses without a matching, fresh approval; production also needs
               a successful rehearsal of the same mode. Output is redacted and saved under migration/data-migration-logs/.
  reconcile    Compares expected C7 counts with migrated + skipped counts and records the verdict.
  status       Prints the state. `result` writes migration/<slug>-data-migration-result.json for the outcome report.

Secrets: never written to a file or log. A credential is read from the environment ONLY (the secret store fills it: run through
.claude/skills/orkest-core/scripts/secrets_run.py); projects/<slug>/.secrets/data-migration.env (git-ignored) holds settings that are not credentials. The agent must not ask for them in chat.
Facts: .claude/skills/c7-data-migration/references/migrator-facts.md. Launcher, config override and list flags were verified against the real the pinned migrator release
(provenance.md); a full migration of real data was not run here.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))
from c7c8 import datamig, official  # noqa: E402
from c7c8.common import Project, configure_stdio, now_iso, read_json, sha256_file, tools_home, write_json  # noqa: E402
from c7c8.evidence import redact  # noqa: E402

MODES = ("runtime", "history", "identity")
STAGES = ("rehearsal", "production")
APPROVAL_MAX_AGE_S = 24 * 3600
# Output format of `--list-migrated` / `--list-skipped`, verified in the migrator's PrintUtils.java (tooling repository, 2026-11-10): raw lines
# (logback pattern %msg%n), a section header per entity type, then one line per entity ("<c7Id> <c8Key>" or just "<c7Id>").
SECTION = re.compile(r"^(?:Previously skipped|Migration mappings for) \[(.+?)s\]:$|^\[(.+?)s\] keys are not stored .*Migrated \[(.+?)s\]:$")
EMPTY_SECTION = re.compile(r"^No entities of type \[(.+?)\] were ")
LOG_LINE = re.compile(r"^(\d{2}:\d{2}:\d{2}[.,]|\d{4}-\d{2}-\d{2}T)")
DEFAULT_ENTITY = {"runtime": "Process Instance", "history": "Historic Process Instance", "identity": "Tenant"}


def parse_listing(text: str) -> dict[str, list[str]]:
    """{entity display name: [lines]} from `--<mode> --list-migrated|--list-skipped` output."""
    out: dict[str, list[str]] = {}
    cur = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or LOG_LINE.match(line):
            continue
        m = SECTION.match(line)
        if m:
            cur = next(g for g in m.groups() if g)
            out.setdefault(cur, [])
            continue
        m = EMPTY_SECTION.match(line)
        if m:
            out.setdefault(m.group(1), [])
            cur = None
            continue
        if cur and line != "Camunda7-Id Camunda8-Key":
            out[cur].append(line)
    return out



def state_path(p: Project) -> Path:
    return p.migration / f"{p.slug}-data-migration-state.json"


def load_state(p: Project) -> dict:
    sp = state_path(p)
    return json.loads(sp.read_text(encoding="utf-8")) if sp.is_file() else {"approvals": [], "runs": [], "reconciliations": []}


def save_state(p: Project, st: dict) -> None:
    st["updatedAt"] = now_iso()
    write_json(state_path(p), st)


def intake(p: Project) -> dict:
    f = p.migration / f"{p.slug}-intake.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else {}


def secrets_file(p: Project) -> Path:
    return p.root / ".secrets" / "data-migration.env"


def env_names(mode: str, client_mode: str, auth: str, with_c8_db: bool) -> list[str]:
    names = ["C7_JDBC_URL", "C7_DB_USER", "C7_DB_PASSWORD"]
    names += ["C8_GRPC_ADDRESS", "C8_REST_ADDRESS"] if client_mode == "self-managed" else ["C8_CLUSTER_ID", "C8_CLUSTER_REGION"]
    if auth == "basic":
        names += ["C8_USERNAME", "C8_PASSWORD"]
    elif auth == "oidc":
        names += ["C8_CLIENT_ID", "C8_CLIENT_SECRET"]
    if with_c8_db or mode == "history":
        names += ["C8_JDBC_URL", "C8_DB_USER", "C8_DB_PASSWORD"]
    return names


def migrator_home(arg: str | None, target: str) -> Path | None:
    for c in (arg, os.environ.get("ORKEST_DATA_MIGRATOR_HOME")):
        if c:
            return Path(c)
    guess = tools_home() / "data-migrator" / official.converter_version(target)
    return guess if guess.is_dir() else None


def launcher(home: Path) -> Path | None:
    for n in (("start.bat", "start.sh") if os.name == "nt" else ("start.sh", "start.bat")):
        if (home / n).is_file():
            return home / n
    return None


def _answers(p: Project) -> dict:
    d = intake(p).get("answers", {})
    return {"target": d.get("target"), "platform": d.get("platform"), "historyRequired": d.get("historyRequired"),
            "tenants": d.get("tenantIds"), "authMethod": d.get("clusterAuth", "none")}


# ---- commands ------------------------------------------------------------------------------------------------------
def _jdbc_hint(p: Project, a, disc: dict) -> str | None:
    """Where the vendor comes from (only the vendor is used, never stored): flag, environment, the git-ignored secrets file, then the intake discovery."""
    return a.c7_jdbc_url or os.environ.get("C7_JDBC_URL") or datamig.load_env_file(secrets_file(p)).get("C7_JDBC_URL") or disc.get("c7JdbcUrl")


def cmd_preflight(p: Project, a) -> int:
    inv = read_json(p.inventory, "inventory")
    b = read_json(p.bindings, "bindings")
    target = a.target or b["meta"].get("target")
    disc = intake(p).get("discovered", {})
    rows: list[dict] = []

    def row(check, ok, detail, level="ERROR"):
        rows.append({"check": check, "state": "ok" if ok else ("failed" if level == "ERROR" else "warning"), "detail": detail})

    major = official.java_major()
    row("java", bool(major and major >= 21), f"Java {major or 'not found'} (the migrator needs 21+)")
    home = migrator_home(a.migrator_home, target)
    row("migrator-home", bool(home and launcher(home)), f"{home}" if home else "not found: fetch it with `fetch_converter.py --component data-migrator --confirm-download` or pass --migrator-home")
    vendor = datamig.db_vendor(_jdbc_hint(p, a, disc))
    row("c7-database", vendor in datamig.SUPPORTED_VENDORS if vendor else False,
        f"vendor {vendor}: {datamig.SUPPORTED_VENDORS.get(vendor, 'not in the documented list')}" if vendor else "no C7 JDBC URL known (set C7_JDBC_URL or answer the intake)")
    if a.mode in ("history", "identity") or (a.platform or _answers(p)["platform"]) == "saas":
        plat = a.platform or _answers(p)["platform"]
        row("platform", not (plat == "saas" and a.mode == "history"),
            "history migration needs direct C8 database access: Self-Managed with RDBMS secondary storage only (SaaS: archive the C7 data instead)"
            if plat == "saas" and a.mode == "history" else f"platform {plat or 'unknown'}", "ERROR" if plat == "saas" and a.mode == "history" else "WARNING")
    lvl = a.history_level or disc.get("historyLevel")
    need = "full" if a.mode == "history" else "activity"
    if lvl:
        row("history-level", datamig.HISTORY_LEVEL_RANK.get(lvl.lower(), -1) >= datamig.HISTORY_LEVEL_RANK[need], f"C7 history level {lvl}; {a.mode} migration needs at least {need.upper()}")
    else:
        row("history-level", False, f"C7 history level unknown (needs at least {need.upper()}): ask the user", "WARNING")
    datamig.sync_listener_copies(p.resources, p.root / "resources-data-migration")
    blockers = datamig.model_blockers(p.resources, p.root / "resources-data-migration") + datamig.inventory_blockers(inv, lvl)
    hard =[x for x in blockers if x["severity"] == "BLOCKER"]
    row("model-blockers", not hard, f"{len(hard)} blocker(s), {len(blockers) - len(hard)} other note(s); see dry-run")
    names = env_names(a.mode, a.client_mode, a.auth, a.mode == "history")
    _, missing = datamig.resolve_env(names, secrets_file(p))
    row("secrets", not missing, "all present" if not missing else f"missing (names only): {', '.join(missing)}", "WARNING")
    st = load_state(p)
    st["preflight"] = {"at": now_iso(), "mode": a.mode, "target": target, "rows": rows, "blockers": blockers}
    save_state(p, st)
    for r in rows:
        print(f"{r['state']:8} {r['check']:15} {r['detail']}")
    bad = [r for r in rows if r["state"] == "failed"]
    print("data-migration preflight:", "BLOCKED" if bad else "OK (warnings are decisions for the user)")
    return 1 if bad else 0


def cmd_dry_run(p: Project, a) -> int:
    inv = read_json(p.inventory, "inventory")
    lvl = a.history_level or intake(p).get("discovered", {}).get("historyLevel")
    blockers = datamig.model_blockers(p.resources, p.root / "resources-data-migration") + datamig.inventory_blockers(inv, lvl)
    out = {"at": now_iso(), "kind": "static-prediction", "note": "NOT an official dry-run (none exists). Real validation happens when the migrator "
           "runs; skipped instances are listed and can be retried. Rehearse on a copy.", "blockers": blockers}
    write_json(p.migration / f"{p.slug}-data-migration-dryrun.json", out)
    if not blockers:
        print("dry-run: no statically predictable skip reason (this does not prove every instance migrates)")
    for x in blockers:
        print(f"{x['severity']:8} {x.get('process') or '-':24} {x['reason']}  [{x['docs']}]")
    st = load_state(p)
    st["dryRun"] = {"at": out["at"], "blockers": len(blockers), "hard": len([x for x in blockers if x['severity'] == 'BLOCKER'])}
    save_state(p, st)
    return 0


def cmd_config(p: Project, a) -> int:
    disc = intake(p).get("discovered", {})
    vendor = datamig.db_vendor(_jdbc_hint(p, a, disc)) or "postgresql"
    text = datamig.render_migrator_config(a.mode, with_c8_db=a.mode == "history", tenant_ids=a.tenant_ids, client_mode=a.client_mode,
                                          auth_method=a.auth, c7_driver=datamig.DRIVERS.get(vendor, "org.postgresql.Driver"),
                                          c8_driver=datamig.DRIVERS.get(vendor))
    out = p.root / "data-migration" / "application.yml"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    created = datamig.write_secret_template(secrets_file(p), env_names(a.mode, a.client_mode, a.auth, a.mode == "history"))
    gi = p.root / ".secrets" / ".gitignore"
    gi.parent.mkdir(parents=True, exist_ok=True)
    gi.write_text("*\n!.gitignore\n", encoding="utf-8")
    print(f"wrote {out} (placeholders only)")
    print(f"secrets template {'created' if created else 'already exists'}: {secrets_file(p)} (git-ignored; the person fills it, never paste secrets in chat)")
    print("Reminder (docs): the C8 datasource must be configured BEFORE the first run, or the MIGRATION_MAPPING table is created on the C7 database.")
    return 0


def cmd_approve(p: Project, a) -> int:
    phrase = f"I APPROVE {p.slug} {a.stage} {a.mode}"
    if a.confirm != phrase:
        print(f"ERROR: approval refused. The person must type exactly: {phrase}", file=sys.stderr)
        return 1
    if not (a.backup_confirmed and a.c7_stopped):
        print("ERROR: both --backup-confirmed (a restorable backup of the C7 database exists) and --c7-stopped (no C7 engine writes) are required.", file=sys.stderr)
        return 1
    if a.stage == "production" and not a.by:
        print("ERROR: --by <name of the approving person> is required for production.", file=sys.stderr)
        return 1
    st = load_state(p)
    models = sorted((f.name, sha256_file(f)) for f in p.resources.glob("*.bpmn"))
    st["approvals"].append({"stage": a.stage, "mode": a.mode, "by": a.by or "unnamed", "note": a.note or "", "at": now_iso(), "epoch": time.time(),
                            "modelsSha": [h for _, h in models], "backupConfirmed": True, "c7Stopped": True, "used": False})
    save_state(p, st)
    print(f"approval recorded for {a.stage}/{a.mode} (valid {APPROVAL_MAX_AGE_S // 3600} h, one run, models unchanged)")
    return 0


def _fresh_approval(st: dict, p: Project, stage: str, mode: str):
    names_sorted = sorted((f.name, sha256_file(f)) for f in p.resources.glob("*.bpmn"))
    shas = [h for _, h in names_sorted]
    for ap in reversed(st.get("approvals", [])):
        if ap["stage"] == stage and ap["mode"] == mode and not ap.get("used") and time.time() - ap["epoch"] <= APPROVAL_MAX_AGE_S:
            return ap if ap["modelsSha"] == shas else "models-changed"
    return None


def _run_launcher(home: Path, args: list[str], env: dict, log: Path) -> tuple[int, str]:
    exe = launcher(home)
    cmd = ([str(exe)] if exe.suffix == ".bat" else ["bash", str(exe)]) + args
    done = subprocess.run(cmd, cwd=home, env=env, capture_output=True, text=True, timeout=6 * 3600)
    text = redact(done.stdout + "\n" + done.stderr)
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(f"$ {exe.name} {' '.join(args)}\nexit={done.returncode}\n{text}", encoding="utf-8")
    return done.returncode, text


def cmd_run(p: Project, a) -> int:
    st = load_state(p)
    b = read_json(p.bindings, "bindings")
    target = a.target or b["meta"].get("target")
    if a.stage == "production":
        ok_reh = [r for r in st.get("runs", []) if r["stage"] == "rehearsal" and r["mode"] == a.mode and r["exitCode"] == 0 and r.get("reconciled")]
        if not ok_reh:
            print("ERROR: production is refused until a rehearsal of the same mode ran with exit 0 AND was reconciled (`reconcile --stage rehearsal`).", file=sys.stderr)
            return 1
    ap = _fresh_approval(st, p, a.stage, a.mode)
    if ap is None or ap == "models-changed":
        print("ERROR: no fresh unused approval for this stage and mode" + (" (the converted models changed since it)" if ap else "") +
              f". Ask the person; then run `approve --stage {a.stage} --mode {a.mode} --confirm \"I APPROVE {p.slug} {a.stage} {a.mode}\" --by <name> --backup-confirmed --c7-stopped`.", file=sys.stderr)
        return 1
    home = migrator_home(a.migrator_home, target)
    if not (home and launcher(home)):
        print("ERROR: Data Migrator not found. Fetch it once: python .claude/skills/c7-data-migration/scripts/fetch_converter.py --component data-migrator --target <t> --confirm-download", file=sys.stderr)
        return 1
    cfg = p.root / "data-migration" / "application.yml"
    if not cfg.is_file():
        print("ERROR: run `config` first (data-migration/application.yml).", file=sys.stderr)
        return 1
    names = env_names(a.mode, a.client_mode, a.auth, a.mode == "history")
    values, missing = datamig.resolve_env(names, secrets_file(p))
    if missing:
        print(f"ERROR: missing values (names only): {', '.join(missing)}. The person saves credentials in the secret store (run through .claude/skills/orkest-core/scripts/secrets_run.py) and other settings in {secrets_file(p)}.", file=sys.stderr)
        return 1
    if a.stage == "production" and not a.confirm_target:
        print("ERROR: production needs --confirm-target <host of the C7 database> so the person confirms which system is touched.", file=sys.stderr)
        return 1
    if a.confirm_target and (datamig.host_of(values["C7_JDBC_URL"].replace("jdbc:", "", 1)) or "") != a.confirm_target and a.confirm_target not in values["C7_JDBC_URL"]:
        print("ERROR: --confirm-target does not match the C7 database host in C7_JDBC_URL.", file=sys.stderr)
        return 1
    env = {**os.environ, **values, "SPRING_CONFIG_ADDITIONAL_LOCATION": cfg.resolve().as_posix()}  # verified with the pinned migrator release on Windows (see provenance.md)
    ap["used"] = True
    save_state(p, st)
    flag = {"runtime": "--runtime", "history": "--history", "identity": "--identity"}[a.mode]
    log = p.migration / "data-migration-logs" / f"{a.stage}-{a.mode}-{int(time.time())}.log"
    code, _ = _run_launcher(home, [flag], env, log)
    st = load_state(p)
    st["runs"].append({"stage": a.stage, "mode": a.mode, "exitCode": code, "at": now_iso(), "log": log.relative_to(p.root).as_posix(), "reconciled": False,
                       "approvedBy": ap["by"]})
    save_state(p, st)
    print(f"migrator exited {code}; redacted log: {log}")
    print("Next: reconcile (counts) before any further stage.")
    return 0 if code == 0 else 1


def _count(home: Path, mode: str, flag: str, env: dict, p: Project, label: str, entity: str) -> int:
    # the migrator needs a migration type together with a list flag: `--runtime --list-migrated` (its own usage text)
    code, text = _run_launcher(home, [f"--{mode}", flag], env, p.migration / "data-migration-logs" / f"{label}-{int(time.time())}.log")
    if code != 0:
        return -1
    return len(parse_listing(text).get(entity, []))


def cmd_reconcile(p: Project, a) -> int:
    st = load_state(p)
    migrated, skipped = a.migrated, a.skipped
    if migrated is None or skipped is None:
        target = read_json(p.bindings, "bindings")["meta"].get("target")
        home = migrator_home(a.migrator_home, target)
        names = env_names(a.mode, a.client_mode, a.auth, a.mode == "history")
        values, missing = datamig.resolve_env(names, secrets_file(p))
        if not (home and launcher(home)) or missing:
            print("ERROR: give --migrated N --skipped N, or make the migrator and its variables available so the lists can be read.", file=sys.stderr)
            return 1
        env = {**os.environ, **values, "SPRING_CONFIG_ADDITIONAL_LOCATION": (p.root / "data-migration" / "application.yml").resolve().as_posix()}
        entity = a.entity or DEFAULT_ENTITY[a.mode]
        if migrated is None:
            migrated = _count(home, a.mode, "--list-migrated", env, p, "list-migrated", entity)
        if skipped is None:
            skipped = _count(home, a.mode, "--list-skipped", env, p, "list-skipped", entity)
        if migrated < 0 or skipped < 0:
            print("ERROR: the migrator could not list; see the log.", file=sys.stderr)
            return 1
    expected = a.expected
    verdict = "unverified" if expected is None else ("match" if migrated + skipped == expected else "mismatch")
    rec = {"stage": a.stage, "mode": a.mode, "expectedC7": expected, "migrated": migrated, "skipped": skipped, "verdict": verdict, "at": now_iso(),
           "note": "counts from --list-* output (format verified in the migrator source) or given explicitly; entity: " + (a.entity or DEFAULT_ENTITY[a.mode])}
    st["reconciliations"].append(rec)
    for r in reversed(st.get("runs", [])):
        if r["stage"] == a.stage and r["mode"] == a.mode:
            r["reconciled"] = verdict == "match"
            break
    save_state(p, st)
    print(f"reconcile {a.stage}/{a.mode}: expected {expected}, migrated {migrated}, skipped {skipped} -> {verdict.upper()}")
    if skipped:
        print("Skipped instances need an owner and an action (fix the cause, `--retry-skipped`, or accept); never ignore them.")
    return 0 if verdict == "match" else 1


def cmd_status(p: Project, a) -> int:
    st = load_state(p)
    print(json.dumps({k: v for k, v in st.items() if k != "approvals"} | {"approvals": [{k: v for k, v in x.items() if k not in ("epoch", "modelsSha")} for x in st.get("approvals", [])]}, indent=2))
    return 0


def cmd_result(p: Project, a) -> int:
    st = load_state(p)
    runs = st.get("runs", [])
    res = {"generatedAt": now_iso(), "preflight": st.get("preflight"), "dryRun": st.get("dryRun"), "runs": runs,
           "reconciliations": st.get("reconciliations", []), "approvals": len(st.get("approvals", []))}
    write_json(p.migration / f"{p.slug}-data-migration-result.json", res)
    print(f"wrote migration/{p.slug}-data-migration-result.json ({len(runs)} run(s))")
    return 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["preflight", "dry-run", "config", "approve", "run", "reconcile", "status", "result"])
    ap.add_argument("--mode", choices=MODES, default="runtime")
    ap.add_argument("--stage", choices=STAGES, default="rehearsal")
    ap.add_argument("--target")
    ap.add_argument("--platform", choices=["saas", "self-managed"])
    ap.add_argument("--client-mode", choices=["self-managed", "saas"], default="self-managed")
    ap.add_argument("--auth", choices=["none", "basic", "oidc"], default="none")
    ap.add_argument("--migrator-home")
    ap.add_argument("--c7-jdbc-url", help="only to detect the vendor; never stored")
    ap.add_argument("--history-level", choices=["none", "activity", "audit", "full"])
    ap.add_argument("--tenant-ids")
    ap.add_argument("--confirm")
    ap.add_argument("--by")
    ap.add_argument("--note")
    ap.add_argument("--backup-confirmed", action="store_true")
    ap.add_argument("--c7-stopped", action="store_true")
    ap.add_argument("--confirm-target")
    ap.add_argument("--expected", type=int, help="number of C7 process instances in scope (from the C7 engine or the person)")
    ap.add_argument("--migrated", type=int)
    ap.add_argument("--skipped", type=int)
    ap.add_argument("--entity", help="entity display name counted from the --list-* output (default per mode: Process Instance, Historic Process Instance, Tenant)")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    return {"preflight": cmd_preflight, "dry-run": cmd_dry_run, "config": cmd_config, "approve": cmd_approve, "run": cmd_run,
            "reconcile": cmd_reconcile, "status": cmd_status, "result": cmd_result}[a.command](p, a)


if __name__ == "__main__":
    sys.exit(main())
