#!/usr/bin/env python3
"""
intake.py -- the up-front questions of a migration run: discover what the C7 folder already answers, ask only the rest.

    python .claude/skills/c7-intake/scripts/intake.py discover --source <path-to-C7-project> [--project projects/<slug>]
    python .claude/skills/c7-intake/scripts/intake.py questions --project projects/<slug> [--group 1..5]   (JSON, at most 4 questions per group)
    python .claude/skills/c7-intake/scripts/intake.py record --project projects/<slug> --set key=value [--set key=value ...]
    python .claude/skills/c7-intake/scripts/intake.py show --project projects/<slug>

`discover` reads files only. It never prints a credential: JDBC URLs are masked, and values of password/secret keys are dropped.
Writes migration/<slug>-intake.json (`discovered` + `answers`). The agent asks the groups of `questions` with its question tool.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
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
from c7c8 import datamig  # noqa: E402
from c7c8.common import BPMN_SUFFIXES, DMN_SUFFIXES, SUPPORTED_TARGETS, Project, _versions_table, configure_stdio, iter_files, now_iso, write_json  # noqa: E402

# The targets offered (newest first) and the first one that can migrate tests (its row records a processTestVersion) come from the version table.
TARGET_CHOICES = list(reversed(SUPPORTED_TARGETS))
CPT_FROM = next((r["id"] for r in _versions_table()["versions"] if (r.get("migration") or {}).get("processTestVersion")), SUPPORTED_TARGETS[-1])

TEXT_CFG = (".yml", ".yaml", ".properties")
DATA_FILES = (".mv.db", ".sql", ".dump", ".bak", ".backup")


def discover(src: Path) -> dict:
    src = Path(src)
    d: dict = {"sourceRoot": src.as_posix(), "buildTool": None, "bpmnFiles": 0, "dmnFiles": 0, "cmmnFiles": 0, "javaFiles": 0,
               "testCandidates": 0, "c7Dependency": False, "jdbcUrlMasked": None, "c7JdbcUrl": None, "dbVendor": None, "historyLevel": None,
               "dataFiles": [], "tenancyHint": False, "springBoot": False, "externalTasks": False}
    for f in iter_files(src):
        n = f.name.lower()
        if n == "pom.xml" or n in ("build.gradle", "build.gradle.kts"):
            d["buildTool"] = d["buildTool"] or ("maven" if n == "pom.xml" else "gradle")
            t = f.read_text(encoding="utf-8", errors="replace")
            d["c7Dependency"] |= "org.camunda.bpm" in t
            d["springBoot"] |= "spring-boot" in t
        elif n.endswith(BPMN_SUFFIXES):
            d["bpmnFiles"] += 1
        elif n.endswith(DMN_SUFFIXES):
            d["dmnFiles"] += 1
        elif n.endswith(".cmmn") or n.endswith(".cmmn11.xml"):
            d["cmmnFiles"] += 1
        elif n.endswith(".java"):
            d["javaFiles"] += 1
            if "src/test" in f.as_posix().replace("\\", "/") and re.search(r"ProcessEngine|@Deployment|BpmnAwareTests|camunda", f.read_text(encoding="utf-8", errors="replace")):
                d["testCandidates"] += 1
            if "ExternalTaskHandler" in f.read_text(encoding="utf-8", errors="replace"):
                d["externalTasks"] = True
        elif n.endswith(TEXT_CFG):
            t = f.read_text(encoding="utf-8", errors="replace")
            m = re.search(r"(?im)^\s*(?:url|jdbc-url|spring\.datasource\.url|jdbc\.url)\s*[:=]\s*(jdbc:\S+)", t) or re.search(r"(jdbc:[a-z0-9]+:[^\s'\"]+)", t)
            if m and not d["c7JdbcUrl"]:
                url = m.group(1).strip("'\"")
                d["c7JdbcUrl"] = datamig.mask_url(url)
                d["jdbcUrlMasked"] = datamig.mask_url(url)
                d["dbVendor"] = datamig.db_vendor(url)
            h = re.search(r"(?i)history-?level\s*[:=]\s*([a-z]+)", t)
            if h and not d["historyLevel"]:
                d["historyLevel"] = h.group(1).lower()
            d["tenancyHint"] |= bool(re.search(r"(?i)tenant", t))
        if any(n.endswith(x) for x in DATA_FILES):
            d["dataFiles"].append(f.relative_to(src).as_posix())
    d["hasDataSource"] = bool(d["jdbcUrlMasked"] or d["dataFiles"])
    return d


GROUPS = {
    1: ("Scope and target", [
        ("target", "Which Camunda 8 version is the target?", TARGET_CHOICES, f"Camunda recommends {SUPPORTED_TARGETS[0]} or later; {CPT_FROM}+ is needed for CPT test migration and business id."),
        ("platform", "Which C8 deployment model?", ["self-managed", "saas"], "SaaS cannot migrate history (no direct C8 database access)."),
        ("scope", "What should be migrated?", ["code+models", "code only", "models only", "assessment only"], "Default code+models when both exist."),
    ]),
    2: ("Code and tests", [
        ("codeApproach", "Code migration approach?", ["ai-first (recommended)", "openrewrite+ai", "assessment only"],
         "OpenRewrite recipes are WIP per Camunda; they help for simple syntactic changes. Needs Java 21-25 and Maven or Gradle."),
        ("testMode", f"How should tests be handled? (target {CPT_FROM}+ only)", ["run tests (recommended)", "migrate tests only"],
         "Run tests = C7 baseline, CPT run twice, freeze. Migrate only = compile, report 'not verified'."),
    ]),
    3: ("Data migration", [
        ("migrateData", "Migrate Camunda 7 data (running instances, history, identity) to Camunda 8?", ["yes, rehearse first (recommended)", "plan only", "no"],
         "Runs only the official Data Migrator, only after explicit approvals, never on production first."),
        ("dataLocation", "No C7 data or database was found in the folder. Where is it? (JDBC target, dump file, export folder or engine REST URL; NO passwords here)", [], "Credentials go into the git-ignored secrets file, never into chat."),
        ("historyRequired", "Must audit/history data stay queryable in C8?", ["yes (Self-Managed + RDBMS only)", "archive the C7 database instead", "not needed"], ""),
        ("inFlightInstances", "Roughly how many running instances exist at cutover, and how long do they live?", [], "Decides finish-on-C7, drain-out or big-bang per process."),
    ]),
    4: ("Deployment", [
        ("deployAfter", "Deploy the converted result to a Camunda 8 cluster of your choice?", ["yes", "no (record 'not deployed')"], "Needs the cluster address and credentials; they are read from env or a git-ignored file."),
        ("clusterFlavor", "Which cluster?", ["saas", "self-managed"], ""),
        ("clusterAuth", "How does the cluster authenticate?", ["oidc client credentials", "basic", "none (local only)"], ""),
    ]),
    5: ("Safety and ownership", [
        ("tenantIds", "Does C7 use multi-tenancy? List tenant ids (they must exist in C8 first).", [], "Null tenant maps to <default>."),
        ("approver", "Who approves data migration and deployment (name for the audit trail)?", [], ""),
        ("secretsAck", "Confirm: credentials go only into env variables or projects/<slug>/.secrets (git-ignored), never into chat, files or reports.", ["confirmed"], ""),
    ]),
}


def skipped(key: str, disc: dict) -> str | None:
    if key == "dataLocation" and disc.get("hasDataSource"):
        return f"found: {disc.get('jdbcUrlMasked') or disc.get('dataFiles')}"
    if key == "scope" and disc.get("bpmnFiles") and not disc.get("javaFiles"):
        return "models only (no Java found)"
    if key == "scope" and disc.get("javaFiles") and not disc.get("bpmnFiles"):
        return "code only (no models found)"
    if key == "codeApproach" and not disc.get("javaFiles"):
        return "no Java code"
    if key == "testMode" and not disc.get("testCandidates"):
        return "no C7 test candidates"
    if key == "tenantIds" and not disc.get("tenancyHint"):
        return "no tenancy hint found; assume single tenant (confirm in the data group)"
    return None


def intake_path(p: Project) -> Path:
    return p.migration / f"{p.slug}-intake.json"


def load(p: Project) -> dict:
    f = intake_path(p)
    return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else {"discovered": {}, "answers": {}}


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("command", choices=["discover", "questions", "record", "show"])
    ap.add_argument("--source")
    ap.add_argument("--project")
    ap.add_argument("--group", type=int)
    ap.add_argument("--set", action="append", default=[])
    a = ap.parse_args()
    if a.command == "discover":
        d = discover(Path(a.source))
        if a.project:
            p = Project(Path(a.project).resolve())
            data = load(p)
            data["discovered"], data["discoveredAt"] = d, now_iso()
            write_json(intake_path(p), data)
        print(json.dumps(d, indent=2))
        return 0
    p = Project(Path(a.project).resolve())
    data = load(p)
    if a.command == "questions":
        out = []
        for gid, (title, qs) in GROUPS.items():
            if a.group and gid != a.group:
                continue
            items = []
            for key, text, opts, note in qs:
                if key in data["answers"]:
                    continue
                why = skipped(key, data["discovered"])
                items.append({"key": key, "question": text, "options": opts, "note": note, **({"skip": why} if why else {})})
            ask = [i for i in items if "skip" not in i]
            out.append({"group": gid, "title": title, "ask": ask, "skippedBecauseDiscovered": [i for i in items if "skip" in i]})
        print(json.dumps(out, indent=2))
        return 0
    if a.command == "record":
        for kv in a.set:
            k, _, v = kv.partition("=")
            if re.search(r"(?i)pass|secret|token|key$", k) or re.search(r"(?i)(password|secret|token)\s*[:=]", v):
                print(f"ERROR: refusing to record '{k}': no credentials in the intake file.", file=sys.stderr)
                return 1
            data["answers"][k] = v
        data["answersAt"] = now_iso()
        write_json(intake_path(p), data)
        print(f"recorded {len(a.set)} answer(s)")
        return 0
    print(json.dumps(data, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
