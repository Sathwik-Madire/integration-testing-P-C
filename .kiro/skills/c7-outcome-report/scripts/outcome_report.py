#!/usr/bin/env python3
"""
outcome_report.py -- MIGRATION_OUTCOME_REPORT.md: the story for the human developer (what was converted, what was not, what to review).

    python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> generate
    python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> check        (exit 1: missing, or older than its inputs)
    python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> pdf          (MIGRATION_OUTCOME_REPORT.html and .pdf)

`pdf` renders the Markdown report to HTML with a small built-in converter and prints it to PDF with an installed Edge, Chrome or Chromium
(ORKEST_BROWSER overrides the path). No Python package is needed. Without a browser it keeps the HTML and says so.

Deterministic: every line comes from a file the pipeline wrote (inventory, bindings, gate and evidence files, data-migration, deployment,
intake, safeguards, change summary). No AI text. It is written IN ADDITION to MIGRATION_REPORT.md, which is never touched.
Never overstates: automation coverage is not correctness, and anything not measured is listed under "Cannot be verified".
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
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
from c7c8 import evidence  # noqa: E402
from c7c8.common import SUPPORTED_TARGETS, Project, configure_stdio, now_iso, since, target_tuple, write_json  # noqa: E402

# category -> (priority, why a person must look, risk if skipped). P1 = behaviour or data can be wrong silently.
REVIEW = {
    "transaction-boundary": ("P1", "C7 delegate and engine shared one transaction; C8 jobs commit separately and are delivered at least once", "duplicate side effects or lost rollback"),
    "message-correlation": ("P1", "the correlation key cannot be derived from the models", "messages never reach the process instance"),
    "business-key": ("P1", "C7 business key has no direct FEEL equivalent", "wrong instance lookup, broken call-activity inheritance"),
    "initiator": ("P2", "callers must now pass the starter as a variable", "authorship data missing"),
    "engine-api": ("P1", "History/Management/Identity services have no 1:1 C8 call", "feature silently dropped"),
    "eventual-consistency": ("P2", "C8 search is eventually consistent; reads right after writes can lag", "flaky reads, stale UI"),
    "java-serialized-variable": ("P1", "C8 stores JSON only", "serialization errors at runtime; instances skipped by the data migrator"),
    "juel-method-call": ("P1", "bean/method calls have no FEEL equivalent", "wrong values at runtime"),
    "juel-execution-access": ("P1", "`execution` access is not available in FEEL", "wrong values at runtime"),
    "script-to-worker": ("P1", "script text kept as a header; a worker must reproduce it", "script never executes"),
    "execution-listener": ("P2", "listeners are jobs now: they block the element and cannot throw BPMN errors", "behaviour change"),
    "execution-listener-unsupported": ("P1", "this listener kind has no C8 equivalent", "logic lost"),
    "task-listener": ("P2", "task listeners cannot return variables; validation only", "behaviour change"),
    "job-type-collision": ("P2", "one job type serves several elements; a dispatcher must switch on a header", "wrong branch executed"),
    "dmn-hit-policy": ("P1", "PRIORITY and OUTPUT ORDER do not exist in C8", "different decision results"),
    "dmn-expression-language": ("P1", "non-FEEL decision entries must be rewritten", "wrong decisions"),
    "decision-result-mapping": ("P2", "the shape of the decision result changed", "gateway conditions read the wrong value"),
    "form-generated": ("P2", "generated forms are a first draft", "missing validation or fields"),
    "form-embedded": ("P1", "embedded HTML forms cannot be converted", "user tasks without a usable form"),
    "form-expression": ("P2", "expression form keys need a per-value decision", "broken task forms"),
    "call-activity-unsupported": ("P2", "local/variableMapping classes are not supported", "variables not passed"),
    "error-code-variable": ("P2", "error variables must be set by the worker", "downstream elements miss data"),
    "conditional-flow": ("P3", "a gateway was inserted", "layout/readability only"),
    "converter-builtin": ("P1", "the builtin converter was used, never compared with the official one", "silent conversion differences"),
    "unsupported-element": ("P1", "construct with no C8 equivalent (redesign)", "process cannot run"),
    "cmmn": ("P1", "CMMN is not supported", "case logic lost"),
    "incident-handler": ("P2", "no 1:1 equivalent", "incident notification lost"),
    "engine-plugin": ("P2", "engine plugins do not exist in C8", "plugin behaviour lost"),
    "data-migration-start-event": ("P1", "no None Start Event for the runtime migrator", "instances of this process cannot be migrated"),
}
DEFAULT_REVIEW = ("P3", "converted automatically; confirm", "minor")
RESEARCH = [
    ["Official migration tooling", "Diagram Converter, code conversion recipes, Data Migrator and the camunda-migration plugin exist, with versions and support matrix", "docs.camunda.io guides/migrating-from-camunda-7/migration-tooling; github.com/camunda/camunda-7-to-8-migration-tooling (releases, read 2026-11-10)"],
    ["Data Migrator", "modes (runtime, history, identity), skip reasons, unsupported variable types, SaaS limits, listener lifecycle, real launcher and list output tested", "docs data-migrator pages (runtime, history, identity, limitations, database, variables); migrator source and release run locally"],
    ["Identity migration", "tenants and GRANT authorizations migrate; the docs contradict themselves about users and groups (UNVERIFIED: rehearse)", "docs data-migrator/identity and limitations"],
    ["Deployment API", "POST /v2/deployments, definition search, raw XML endpoint, process instances, topology; SaaS URL pattern and OAuth audience", "Orchestration Cluster REST API docs and OpenAPI spec (" + max(SUPPORTED_TARGETS, key=target_tuple) + "); tested only against a fake server"],
    ["Code conversion", "OpenRewrite recipe names and the documented pom plugin procedure; recipes need Enterprise Maven access; recipes are under development", "docs code-conversion page; recipes repository"],
    ["Feature versions", f"execution listeners {since('executionListener')}, task listeners {since('taskListener')}, business id {since('businessId')}, conditional events {since('conditionalEvent')}, CPT GA since {since('processTestGa')} (test migration needs {since('processTestMigration')}+ is the official plugin's policy)", "Camunda release notes and docs"],
    ["Official skill comparison", "the camunda-migration plugin's interview, validation gate, test safeguards, timer preflight and final summary were compared with this pipeline", "agentic-migration-skills in the tooling repository"],
]


def jload(path: Path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def jsonl(path: Path) -> list[dict]:
    try:
        return [json.loads(x) for x in Path(path).read_text(encoding="utf-8").splitlines() if x.strip()]
    except (OSError, ValueError):
        return []


def md_table(headers: list[str], rows: list[list]) -> str:
    if not rows:
        return "None.\n"
    esc = lambda v: str(v).replace("|", "\\|").replace("\n", " ")  # noqa: E731
    return "| " + " | ".join(headers) + " |\n|" + "---|" * len(headers) + "\n" + "".join("| " + " | ".join(esc(c) for c in r) + " |\n" for r in rows)


def input_files(p: Project) -> list[Path]:
    m = p.migration
    names = ["c7-inventory", "migration-bindings", "quality-gate", "runtime-evidence", "data-migration-result", "data-migration-state",
             "deployment-result", "deploy-preflight", "intake", "test-safeguards", "change-summary", "data-migration-dryrun", "remediation-plan",
             "verification", "delegate-analysis", "secrets-plan", "secrets-references"]
    files = [m / f"{p.slug}-{n}.json" for n in names] + [m / f"{p.slug}-parity-report.jsonl", m / "converter" / "findings.json"]
    files += sorted((p.root / ".camunda-migration" / "validation").glob("*.json"))
    return [f for f in files if f.is_file()]


def inputs_hash(p: Project) -> str:
    h = hashlib.sha256()
    for f in input_files(p):
        h.update(f.name.encode() + f.read_bytes())
    return h.hexdigest()


def build(p: Project) -> tuple[str, dict]:
    m = p.migration
    inv = jload(p.inventory, {}) or {}
    b = jload(p.bindings, {}) or {}
    conv = (jload(m / "converter" / "findings.json", {}) or {}).get("findings", [])
    qg, rt = jload(m / f"{p.slug}-quality-gate.json", {}), jload(m / f"{p.slug}-runtime-evidence.json", {})
    parity = jsonl(m / f"{p.slug}-parity-report.jsonl")
    intake = jload(m / f"{p.slug}-intake.json", {}) or {}
    ans, disc = intake.get("answers", {}), intake.get("discovered", {})
    dres = jload(m / f"{p.slug}-data-migration-result.json", None)
    dstate = jload(m / f"{p.slug}-data-migration-state.json", None)
    if not (dres and dres.get("runs")) and dstate and dstate.get("runs"):
        dres = dstate  # the state file is the source of truth: the report must not say "not run" just because `result` was never typed
    dry = jload(m / f"{p.slug}-data-migration-dryrun.json", None)
    dep = jload(m / f"{p.slug}-deployment-result.json", None)
    pre = jload(m / f"{p.slug}-deploy-preflight.json", None)
    saf = jload(m / f"{p.slug}-test-safeguards.json", None)
    chg = jload(m / f"{p.slug}-change-summary.json", None)
    gate = evidence.gate(p)
    target = b.get("meta", {}).get("target", "?")

    res = {(r.get("findingId")): r for r in b.get("findingResolutions", [])}
    findings = [f for f in inv.get("findings", []) if f.get("category") in REVIEW or f.get("severity") in ("TASK", "BLOCKER", "WARNING")] + \
               [f for f in conv if f.get("severity") in ("TASK", "BLOCKER", "WARNING") or f.get("category") in REVIEW]
    seen_ids, uniq = set(), []
    for f in findings:
        k = (f.get("id"), f.get("category"), f.get("elementId") or f.get("nodeId"), f.get("message"))
        if k not in seen_ids:
            seen_ids.add(k)
            uniq.append(f)
    def verdict(f):
        r = res.get(f.get("id"))
        return r.get("verdict") if r else None

    # ---- units --------------------------------------------------------------------------------------------------
    full, partial, notconv = [], [], []
    for e in b.get("elementMappings", []):
        if e.get("c7Type") in ("sequenceFlow", "association", "textAnnotation", "dataObjectReference", "dataStoreReference", "group"):
            continue  # not behaviour: counting flows would inflate the completeness indicator
        item = [f"element {e.get('processId')}/{e.get('elementId')}", e.get("c7Type"), e.get("c8Type") or "-", e.get("notes") or ""]
        st = e.get("status")
        (full if st == "converted" else notconv if st in ("removed", "blocked", "pending") else partial).append(item + [st])
    for j in b.get("jobTypeBindings", []):
        if j.get("jobType") == "migrator":
            continue  # served by the Data Migrator itself, never by a worker
        item = [f"job type {j.get('jobType')}", j.get("c7Implementation"), f"{j.get('workerClass') or '-'}", ""]
        st = j.get("status")
        if st == "implemented":
            full.append(item + ["implemented (review idempotency)"])
        elif st == "connector":
            partial.append(item + ["connector (review against the C7 call)"])
        else:
            notconv.append(item + [f"{st}: business logic NOT migrated" if st == "stub" else "planned: no worker written yet"])
    for c in b.get("classBindings", []):
        item = [f"class {c.get('c7Class')}", ",".join(c.get("roles", [])), c.get("target") or "-", c.get("reason") or ""]
        d = c.get("disposition")
        (partial if d == "ported" else notconv).append(item + [d + (" (review the port)" if d == "ported" else "")])
    for fb in b.get("formBindings", []):
        item = [f"form {fb.get('owner')}", fb.get("surface"), fb.get("formId") or fb.get("externalReference") or "-", ""]
        ok = fb.get("accepted") and fb.get("decision") not in ("pending", None)
        (partial if ok and fb.get("decision") in ("generated", "rebuilt") else full if ok else notconv).append(item + [f"{fb.get('decision')}, accepted={fb.get('accepted')}"])
    for d in b.get("decisionBindings", []):
        item = [f"decision {d.get('decisionId')}", "dmn", d.get("file") or "-", ""]
        (full if d.get("status") == "converted" else partial if d.get("status") in ("converted-review", "manual") else notconv).append(item + [d.get("status")])
    units = len(full) + len(partial) + len(notconv)
    cov = f"{100 * len(full) // units}%" if units else "n/a"

    # ---- state words --------------------------------------------------------------------------------------------
    not_ok = [r for r in gate["rows"] if r["state"] != "ok"]
    stubs = [j["jobType"] for j in b.get("jobTypeBindings", []) if j.get("status") == "stub" and j.get("jobType") != "migrator"]
    open_items = [o for o in b.get("openItems", []) if o.get("status") in ("open", "blocked")]
    conv_used = (b.get("converter") or {}).get("used", "unknown")
    tests_ran = next((r for r in gate["rows"] if r["check"] == "cpt"), {}).get("state") == "ok"
    twice = (saf or {}).get("twoRuns") == "identical"
    if gate["status"] == "READY" and conv_used == "official-converter" and tests_ran and twice and not open_items and not stubs:
        conf = "MEDIUM-HIGH (all recorded checks passed, official converter, tests run twice identically; still a reviewed starting point)"
    elif gate["status"] == "READY":
        conf = "MEDIUM (evidence gate READY, but test repeat-run/official-converter conditions not all met)"
    else:
        conf = "LOW (the evidence gate is NOT READY)"
    verdict_line = "READY FOR HUMAN REVIEW" if gate["status"] == "READY" else "INCOMPLETE - not ready"

    out: list[str] = []
    w = out.append
    w(f"# Migration outcome report: {inv.get('meta', {}).get('projectName') or p.slug}\n")
    w(f"Generated {now_iso()} by `.claude/skills/c7-outcome-report/scripts/outcome_report.py` from files in `projects/{p.slug}/migration/`. Camunda 7 to Camunda {target}. "
      "This report is in addition to `MIGRATION_REPORT.md`. It is an accelerator result: **automation coverage is not correctness.**\n")
    w("## 1. Executive summary\n")
    w(md_table(["Item", "Value"], [
        ["Verdict", verdict_line],
        ["Overall confidence", conf],
        ["Completeness indicator", f"{cov} of {units} migration units converted without a human decision ({len(full)} full, {len(partial)} partial, {len(notconv)} not converted)"],
        ["Evidence gate (readiness)", f"{gate['status']}" + (f"; not ok: {', '.join(r['check'] + ':' + r['state'] for r in not_ok)}" if not_ok else "")],
        ["Converter used", f"{conv_used}" + (" (FELL BACK from auto: official converter was unavailable)" if (b.get('converter') or {}).get('fellBackFromAuto') else "")],
        ["Stub workers (no business logic)", len(stubs)], ["Open items", len(open_items)],
        ["Data migration", "see section 7"], ["Deployment", "see section 8"]]))
    w("\n## 2. Fully converted\n")
    w("Converted by the tools and covered by the checks that ran. Idempotency and behaviour still need your confirmation where noted.\n")
    w(md_table(["Unit", "C7", "C8 / target", "Notes", "State"], full))
    w("\n## 3. Partially converted\n")
    w("Converted, but a decision, a review or manual work remains.\n")
    w(md_table(["Unit", "C7", "C8 / target", "Notes", "State"], partial))
    w("\n## 4. Not converted\n")
    w("Removed, blocked, stubbed or without a disposition. The reason is the state column.\n")
    w(md_table(["Unit", "C7", "C8 / target", "Notes", "Reason / state"], notconv))
    w("\n## 5. Requires human review (prioritized)\n")
    groups: dict[str, list] = {}
    for f in uniq:
        cat = f.get("category")
        pr, why, risk = REVIEW.get(cat, DEFAULT_REVIEW)
        if f.get("severity") in ("INFO",) and cat not in REVIEW:
            continue
        v = verdict(f)
        groups.setdefault(cat, []).append((pr, why, risk, v, f))
    rows = []
    for cat, items in groups.items():
        pr, why, risk = items[0][0], items[0][1], items[0][2]
        state = Counter((i[3] or "no verdict") for i in items)
        rows.append([pr, cat, len(items), ", ".join(f"{k}: {v}" for k, v in sorted(state.items())), why, risk])
    rows.sort(key=lambda r: (r[0], -r[2]))
    w(md_table(["Priority", "Category", "Count", "Recorded verdicts", "Why it needs review", "Risk if skipped"], rows))
    w("\nP1 = behaviour or data can be wrong without any error; P2 = behaviour change to confirm; P3 = cosmetic or low risk. "
      "A verdict `fixed` or `accepted-risk` is a decision someone recorded, not proof it is right.\n")
    w("### Open items\n")
    w(md_table(["Id", "Where", "Question", "Status"], [[o.get("id"), o.get("callSite"), o.get("question"), o.get("status")] for o in open_items]))
    w("\n## 6. Recommended actions (in order)\n")
    acts = []
    if (b.get("converter") or {}).get("used") == "builtin-converter":
        acts.append("Fetch the official converter (`python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target <t> --confirm-download`) and re-run Stage 2; compare findings.")
    if open_items:
        acts.append(f"Resolve the {len(open_items)} open item(s) listed above; each needs a business decision.")
    if stubs:
        acts.append(f"Implement the business logic of {len(stubs)} stub worker(s): {', '.join(stubs)}.")
    if any(r[0] == "P1" for r in rows):
        acts.append("Review every P1 category in section 5 with the owner of that process before any deployment.")
    if (saf or {}).get("twoRuns") != "identical":
        acts.append("Run the CPT suite twice and record both runs (`cpt_safeguards.py record-run`, `compare-runs`); then freeze the tests.")
    if not_ok:
        acts.append("Make the evidence gate READY: " + ", ".join(r["check"] for r in not_ok) + " (`python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project projects/%s`)." % p.slug)
    hard = [x for x in (dry or {}).get("blockers", []) if x.get("severity") == "BLOCKER"]
    if (ans.get("migrateData") or "").startswith("yes") and hard:
        acts.append(f"Resolve the {len(hard)} data-migration blocker(s) in section 7 (a None Start Event, the migration-window models, unsupported variables) before any rehearsal.")
    if (ans.get("migrateData") or "").startswith("yes") and disc and not disc.get("hasDataSource") and not ans.get("dataLocation"):
        acts.append("Provide the C7 data location (database, dump, export or engine REST URL); credentials only via the git-ignored secrets file.")
    acts.append("Review every ported class and worker for transaction and idempotency behaviour (at-least-once delivery).")
    acts.append("Decide cutover per process (finish-on-C7, drain-out, big-bang, archive) with the data-migration plan; rehearse on a copy.")
    acts.append("Add the migrated project's CI gate (packaging, config binding, BPMN lint, process tests) before merging.")
    w("".join(f"{i}. {a}\n" for i, a in enumerate(acts, 1)))
    w("\n## 7. Data migration status\n")
    asked = ans.get("migrateData")
    if dres and dres.get("runs"):
        w(md_table(["Stage", "Mode", "Exit", "Reconciled", "Approved by", "Log"],
                   [[r["stage"], r["mode"], r["exitCode"], r.get("reconciled"), r.get("approvedBy"), r.get("log")] for r in dres["runs"]]))
        w("\n" + md_table(["Stage", "Mode", "Expected C7", "Migrated", "Skipped", "Verdict"],
                          [[r["stage"], r["mode"], r.get("expectedC7"), r["migrated"], r["skipped"], r["verdict"]] for r in dres.get("reconciliations", [])]))
        failed_runs = [r for r in dres["runs"] if r.get("exitCode") != 0]
        if failed_runs:
            w("\n**The migrator exited with an error in %d run(s).** Nothing from those runs counts as migrated. Read the redacted log named above, fix the cause (database content, configuration, cluster access) and rehearse again before any production run.\n" % len(failed_runs))
        w("\nSkipped instances need an owner and an action. Counts come from the migrator's own `--list-*` output (or were given explicitly).\n")
    elif dstate and dstate.get("preflight"):
        w(f"Prepared, **not run**. Preflight at {dstate['preflight']['at']}; static prediction: {(dstate.get('dryRun') or {}).get('blockers', 'not run')} predicted skip reason(s).\n")
    elif asked and asked.startswith("no"):
        w("Not requested (the user chose not to migrate data). Running instances, history and identity data stay in Camunda 7.\n")
    elif disc and not disc.get("hasDataSource") and not ans.get("dataLocation"):
        w("**No C7 data found to migrate.** No database configuration or dump was found in the project. Provide the data location (DB connection, dump or "
          "engine REST URL; credentials only via the git-ignored secrets file) to start; until then no data was migrated.\n")
    else:
        w("No data migration was performed. Running instances, history and identity are NOT migrated by the model/code stages.\n")
    if dry and dry.get("blockers"):
        w("\nStatic prediction of skipped instances (the official migrator has no dry-run):\n")
        w(md_table(["Severity", "Process", "Reason", "Docs"], [[x["severity"], x.get("process") or "-", x["reason"], x["docs"]] for x in dry["blockers"]]))
    w("\n## 8. Deployment status\n")
    if dep and dep.get("deploy", {}).get("ok"):
        d = dep["deploy"]
        w(f"Deployed at {d['at']} to `{d['host']}` ({d.get('flavor')}); deployment key {d.get('deploymentKey')}; {len(d.get('resources', []))} resource(s). "
          f"Verify: {(dep.get('verify') or {}).get('ok', 'not run')}. Smoke: {(dep.get('smoke') or {}).get('state', 'not run')}. "
          f"Backups of previous definitions: {len(d.get('backup', []))}. Workers are deployed separately (the migrated app).\n")
    elif dep and dep.get("deploy"):
        w(f"Deployment FAILED at {dep['deploy']['at']}: {dep['deploy'].get('error')}\n")
    else:
        w("**Not deployed.** " + ("The user chose not to deploy." if (ans.get("deployAfter") or "").startswith("no") else "No deployment was requested or recorded.") + " ")
        if pre:
            w(f"Offline deployment preflight: {pre['status']} ({len(pre['rows'])} note(s); timer approval needed: {pre['timerApprovalNeeded']}).")
        w("\n")
    w("\n## 9. Verification evidence\n")
    w(md_table(["Check", "State", "Detail"], [[r["check"], r["state"], r["detail"]] for r in gate["rows"]]))
    w(f"\nModel quality gate: {('passed' if qg.get('passed') else 'failed') if qg else 'not run'}"
      f"{(' (%s error(s), %s warning(s))' % (qg.get('errors'), qg.get('warnings'))) if qg else ''}. "
      f"Parity: {sum(1 for r in parity if r.get('level') == 'ERROR')} error(s) in {len(parity)} row(s). "
      f"Runtime smoke: {sum(1 for r in (rt or {}).get('results', []) if r.get('status') == 'passed')}/{len((rt or {}).get('results', []))} scenarios passed.\n")
    w("\n### Test safeguards\n")
    w(md_table(["Safeguard", "State"], [[k, v] for k, v in (saf or {"all": "not run (cpt_safeguards.py status)"}).items() if k != "generatedAt"]))
    w("\n### Static and dynamic testing\n")
    ver = jload(m / f"{p.slug}-verification.json", None)
    if not ver:
        w("Not run (`python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/%s run --report`). It reviews the converted files and works out the test cases of each converted BPMN.\n" % p.slug)
    else:
        ss, dd = ver["static"]["summary"], ver["dynamic"]["summary"]
        w(f"Static review: {ss['pass']} passed, {ss['warn']} to review, {ss['fail']} failed, {ss['not-run']} not run. "
          f"Dynamic cases (worked out per converted BPMN): {dd['total']}: {dd['passed']} passed, {dd['failed']} failed, {dd['notRun']} covered but not run, {dd['gaps']} paths without a scenario, {dd['proposed']} proposed.\n\n")
        w(md_table(["Process", "Flows covered", "End events reached", "Passed", "Failed", "No scenario", "Proposed"],
                   [[pr["name"], f"{pr['coverage']['flowsCovered']}/{pr['coverage']['flowsTotal']}", f"{pr['coverage']['endsCovered']}/{pr['coverage']['endsTotal']}", pr["summary"]["passed"], pr["summary"]["failed"], pr["summary"]["gaps"], pr["summary"]["proposed"]] for pr in ver["dynamic"]["processes"]]))
        bad = [c for c in ver["static"]["checks"] if c["status"] in ("fail", "warn")]
        if bad:
            w("\n" + md_table(["Static check", "Result", "What was found"], [[f"{c['id']} {c['name']}", c["status"], c["detail"]] for c in bad]))
        w("\nGenerated tests prove consistency with the models and the recorded behaviour, not business correctness. Full lists: `docs/%s-verification-report-vN.md`.\n" % p.slug)
    w("\n### Delegate decisions\n")
    decisions = (jload(p.bindings, {}) or {}).get("delegateDecisions", [])
    if not decisions:
        w("No delegate decision recorded (`python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/%s analyze`).\n" % p.slug)
    else:
        w(md_table(["Camunda 7 class", "Class", "Decision", "Decided by", "Note"],
                   [[r["c7Class"], r.get("class", ""), r["decision"] + (f" ({r['templateId']})" if r.get("templateId") else ""), r.get("decidedBy", ""), "Interim bridge: counted as partial" if r["decision"] == "adapter" else (r.get("note") or "")] for r in decisions]))
    w("\n## 10. Change summary\n")
    if chg:
        w(md_table(["Asset type", "Files changed", "Additions", "Deletions", "Total"],
                   [[k, r["files"], r["additions"], r["deletions"], r["total"]] for k, r in chg["rows"].items()] +
                   [["**Total**", chg["total"]["files"], chg["total"]["additions"], chg["total"]["deletions"], chg["total"]["total"]]]))
    else:
        w("Not computed (`python .claude/skills/c7-outcome-report/scripts/change_summary.py --project projects/%s`).\n" % p.slug)
    w("\n## 11. Cannot be verified by this tooling\n")
    for line in ("Business correctness of ported logic: checks cover only the scenarios provided.", "Behaviour under production load, timing and concurrency.",
                 "Security mapping (authorizations, tenants, identity) unless a data migration was approved and reconciled.",
                 "Any claim about versions marked `verified: false` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`.",
                 "Evidence files are unsigned: they guard against accidents, not tampering."):
        w(f"- {line}\n")
    plan = jload(m / f"{p.slug}-remediation-plan.json", None)
    w("\n## 12. Remediation plan (what it takes to finish, and what happened)\n")
    if not plan:
        w("No remediation plan was generated. Run `python .claude/skills/c7-remediation/scripts/remediation.py --project projects/%s generate` to turn sections 3 to 5 into steps you can edit, approve and have the agent follow.\n" % p.slug)
    else:
        ps = plan["steps"]
        cnt = Counter(s["status"] for s in ps)
        ap_ = plan["meta"].get("approved")
        w(f"Plan {'approved by ' + ap_['by'] + ' at ' + ap_['at'] if ap_ else 'NOT approved'}; " + ", ".join(f"{k}: {v}" for k, v in sorted(cnt.items())) + ".\n")
        if plan["meta"].get("before"):
            bf, af = plan["meta"]["before"], plan["meta"].get("after")
            rows_ = [["Fully converted", bf["full"], af["full"] if af else "-"], ["Partially converted", bf["partial"], af["partial"] if af else "-"],
                     ["Not converted", bf["notConverted"], af["notConverted"] if af else "-"], ["Evidence gate", bf["gate"], af["gate"] if af else "-"]]
            w(md_table(["Measure", "Before the plan", "After the plan"], rows_))
            if not af:
                w("\nThe plan is not finished: the after column fills in when every step is done, accepted or retired (`remediation.py finish`).\n")
        w("\n" + md_table(["Step", "Priority", "Owner", "Status", "What", "Evidence"],
                           [[s["id"], s["priority"], s["owner"], s["status"], s["title"], (s.get("evidence") or {}).get("at", "") or ("; ".join(n.get("reason", "") for n in s.get("notes", []) if isinstance(n, dict)))] for s in ps]))
        acc = [s for s in ps if s["status"] in ("accepted", "retired")]
        if acc:
            w("\n**Accepted or retired by a person instead of being fixed** (recorded decisions, not proof they are right):\n")
            w(md_table(["Step", "By", "Words"], [[s["id"], n.get("by"), n.get("reason")] for s in acc for n in s.get("notes", []) if isinstance(n, dict)]))
    w("\n## 13. Research and sources behind this migration\n")
    w("The skills and tools are based on these sources (read 2026-11-10). Nothing here is a guarantee for your project; a row marked UNVERIFIED was not confirmed.\n")
    w(md_table(["Topic", "What was checked", "Source"], RESEARCH))
    w("\nFull dated record: `.claude/skills/c7-data-migration/references/provenance.md`, `docs/migration-deployment.md`, `GAP_ANALYSIS.md`.\n")
    summary = {"verdict": verdict_line, "confidence": conf, "units": units, "full": len(full), "partial": len(partial), "notConverted": len(notconv),
               "gate": gate["status"], "openItems": len(open_items), "stubs": len(stubs), "inputsSha256": inputs_hash(p), "generatedAt": now_iso()}
    return "".join(out), summary


# ---- PDF ------------------------------------------------------------------------------------------------------------------
def _inline(t: str) -> str:
    import html
    t = html.escape(t)
    t = re.sub(r"`([^`]+)`", r"<code>\1</code>", t)
    return re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", t)


def md_to_html(md: str, title: str) -> str:
    """Converts the subset of Markdown this report uses: headings, tables, ordered and bullet lists, bold, code, paragraphs."""
    out, lines, i = [], md.split("\n"), 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[-| ]+\|$", lines[i + 1]):
            head = [c.strip() for c in re.split(r"(?<!\\)\|", ln.strip().strip("|"))]
            i += 2
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                rows.append([c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", lines[i].strip().strip("|"))])
                i += 1
            out.append("<table><thead><tr>" + "".join(f"<th>{_inline(h)}</th>" for h in head) + "</tr></thead><tbody>" +
                       "".join("<tr>" + "".join(f"<td>{_inline(c)}</td>" for c in r) + "</tr>" for r in rows) + "</tbody></table>")
            continue
        m = re.match(r"^(#{1,3}) (.*)", ln)
        if m:
            out.append(f"<h{len(m.group(1))}>{_inline(m.group(2))}</h{len(m.group(1))}>")
        elif re.match(r"^\d+\. ", ln):
            items = []
            while i < len(lines) and re.match(r"^\d+\. ", lines[i]):
                items.append(re.sub(r"^\d+\. ", "", lines[i]))
                i += 1
            out.append("<ol>" + "".join(f"<li>{_inline(x)}</li>" for x in items) + "</ol>")
            continue
        elif ln.startswith("- "):
            items = []
            while i < len(lines) and lines[i].startswith("- "):
                items.append(lines[i][2:])
                i += 1
            out.append("<ul>" + "".join(f"<li>{_inline(x)}</li>" for x in items) + "</ul>")
            continue
        elif ln.strip():
            out.append(f"<p>{_inline(ln)}</p>")
        i += 1
    css = ("body{font-family:Segoe UI,Arial,sans-serif;font-size:10pt;color:#1a1a1a;margin:0}h1{font-size:20pt;border-bottom:2px solid #333;padding-bottom:4px}"
           "h2{font-size:14pt;margin-top:18px;border-bottom:1px solid #999;padding-bottom:2px;page-break-after:avoid}h3{font-size:11pt}"
           "table{border-collapse:collapse;width:100%;margin:6px 0 10px;font-size:8.5pt}th,td{border:1px solid #bbb;padding:3px 5px;vertical-align:top;text-align:left;word-break:break-word}"
           "th{background:#eef1f5}tr{page-break-inside:avoid}code{font-family:Consolas,monospace;font-size:8.5pt;background:#f2f2f2;padding:0 2px}"
           "@page{size:A4;margin:14mm}")
    import html
    return f"<!doctype html><html><head><meta charset='utf-8'><title>{html.escape(title)}</title><style>{css}</style></head><body>{''.join(out)}</body></html>"


def find_browser() -> str | None:
    import os
    import shutil
    cands = [os.environ.get("ORKEST_BROWSER", "")]
    cands += [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
              "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    cands += [shutil.which(n) or "" for n in ("msedge", "google-chrome", "chromium", "chromium-browser", "chrome")]
    return next((c for c in cands if c and Path(c).is_file()), None)


def make_pdf(p: Project, md_path: Path) -> int:
    import subprocess
    import tempfile
    html_path = p.root / "MIGRATION_OUTCOME_REPORT.html"
    html_path.write_text(md_to_html(md_path.read_text(encoding="utf-8"), f"Migration outcome report {p.slug}"), encoding="utf-8")
    pdf_path = p.root / "MIGRATION_OUTCOME_REPORT.pdf"
    browser = find_browser()
    if not browser:
        print(f"wrote {html_path}. No Edge, Chrome or Chromium found: open the HTML and print it to PDF, or set ORKEST_BROWSER to a browser executable.")
        return 1
    with tempfile.TemporaryDirectory() as prof:  # a throwaway browser profile: nothing of the user's browser is touched
        cmd = [browser, "--headless=new", "--disable-gpu", "--no-sandbox", f"--user-data-dir={prof}", "--no-pdf-header-footer",
               f"--print-to-pdf={pdf_path}", html_path.resolve().as_uri()]
        try:
            subprocess.run(cmd, capture_output=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired) as e:
            print(f"wrote {html_path}; the browser could not print: {e}")
            return 1
    if not pdf_path.is_file() or pdf_path.stat().st_size < 1000:
        print(f"wrote {html_path}; the browser produced no PDF: print the HTML to PDF by hand.")
        return 1
    print(f"wrote {html_path}\nwrote {pdf_path} ({pdf_path.stat().st_size // 1024} KB)")
    return 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["generate", "check", "pdf"])
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    target = p.root / "MIGRATION_OUTCOME_REPORT.md"
    meta = p.migration / f"{p.slug}-outcome-report.json"
    if a.command == "check":
        m = jload(meta)
        if not target.is_file() or not m:
            print("MISSING: MIGRATION_OUTCOME_REPORT.md (run generate).")
            return 1
        if m.get("inputsSha256") != inputs_hash(p):
            print("STALE: pipeline files changed after the report was generated (run generate).")
            return 1
        print(f"OK: {m['verdict']}; {m['full']} full / {m['partial']} partial / {m['notConverted']} not converted")
        return 0
    if a.command == "pdf":
        if not target.is_file():
            print("MISSING: run generate first.")
            return 1
        return make_pdf(p, target)
    text, summary = build(p)
    target.write_text(text, encoding="utf-8")
    write_json(meta, summary)
    print(f"wrote {target}\n{summary['verdict']}; confidence {summary['confidence']}\n"
          f"{summary['full']} full / {summary['partial']} partial / {summary['notConverted']} not converted; open items {summary['openItems']}; stubs {summary['stubs']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
