#!/usr/bin/env python3
"""
secrets_plan.py -- which secrets and settings a migration needs, WHERE the person keeps them, and a check that none leaked.

    python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> plan      [--json]
    python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> status    [--json]
    python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> reference --name NAME --source env|file|manager|later [--ref REF]
    python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> manifest
    python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> scan      [--json]

The person answers one question per name: where does the value live? An environment variable (its NAME), a file outside the project
(.env style), a secret manager (a path or id), or later. Studio asks it in a box and records the answer (names, paths and ids only);
in a terminal run use `reference`. A VALUE is never accepted, recorded, printed or written: the model sees names, not values.

plan       works out the names from the intake answers (data migration, deployment, cluster auth) and from connector decisions, and writes
           migration/<slug>-secrets-plan.json. Names only. Settings (URLs, ids, regions) are listed beside secrets: they get the same question.
status     for each name: how it is referenced and whether it is present (environment variable set, file found and holding the key).
           Exit 0 = every required name has a reference; exit 3 = AWAITING-REFERENCES (the person has not answered); never prints a value.
reference  records one answer. Refuses anything that looks like a value, a file inside the project, and unknown names.
manifest   writes docs/<slug>-secrets-manifest.md: each name, what uses it and where it must be provisioned. Also makes sure .secrets/ and
           *.env are git-ignored for the project.
scan       looks for secret-like literals in the converted output (app, resources, docs, data-migration) and prints file:line and the rule,
           never the text. Exit 1 on any hit; the C7 snapshot is reported separately because it is the person's original and read-only.

Exit codes: 0 ok, 1 error or leak found, 3 awaiting the person. Deterministic; no network call.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402

sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
from c7c8 import datamig  # noqa: E402
from c7c8.common import Project, configure_stdio, now_iso, read_json, write_json  # noqa: E402
import data_migrate as dm  # noqa: E402
import deploy_cluster as dc  # noqa: E402

SOURCES = ("env", "file", "manager", "later")
ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$")
MANAGER_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_./:@-]{2,199}$")
SECRET_WORDS = re.compile(r"(PASSWORD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY)$")

PURPOSE = {
    "C7_JDBC_URL": "address of the Camunda 7 database (read by the Data Migrator)",
    "C7_DB_USER": "user of the Camunda 7 database",
    "C7_DB_PASSWORD": "password of the Camunda 7 database",
    "C8_GRPC_ADDRESS": "gRPC address of the Camunda 8 cluster",
    "C8_REST_ADDRESS": "REST address of the Camunda 8 cluster",
    "C8_CLUSTER_ID": "SaaS cluster id", "C8_CLUSTER_REGION": "SaaS cluster region",
    "C8_USERNAME": "Camunda 8 user (basic auth)", "C8_PASSWORD": "Camunda 8 password (basic auth)",
    "C8_CLIENT_ID": "Camunda 8 client id", "C8_CLIENT_SECRET": "Camunda 8 client secret",
    "C8_JDBC_URL": "address of the Camunda 8 history database", "C8_DB_USER": "user of the Camunda 8 history database",
    "C8_DB_PASSWORD": "password of the Camunda 8 history database",
    "CAMUNDA_CLUSTER_ID": "SaaS cluster id", "CAMUNDA_CLUSTER_REGION": "SaaS cluster region",
    "CAMUNDA_CLIENT_ID": "client id for deployment and the workers", "CAMUNDA_CLIENT_SECRET": "client secret for deployment and the workers",
    "CAMUNDA_REST_ADDRESS": "REST address of the cluster to deploy to",
    "CAMUNDA_BASIC_AUTH_USERNAME": "cluster user (basic auth)", "CAMUNDA_BASIC_AUTH_PASSWORD": "cluster password (basic auth)",
    "CAMUNDA_OAUTH_URL": "token address of the identity provider", "CAMUNDA_TOKEN_AUDIENCE": "token audience of the cluster",
}


def _answers(p: Project) -> dict:
    path = p.migration / f"{p.slug}-intake.json"
    try:
        return json.loads(path.read_text(encoding="utf-8")).get("answers", {})
    except (OSError, ValueError):
        return {}


def _first_word(value: object) -> str:
    return str(value or "").lower().strip()


def _kind(name: str) -> str:
    return "secret" if SECRET_WORDS.search(name) else "setting"


def build_plan(p: Project) -> dict:
    a = _answers(p)
    rows: dict[str, dict] = {}

    def add(name: str, used_by: str, purpose: str | None = None, required: bool = True) -> None:
        r = rows.setdefault(name, {"name": name, "kind": _kind(name), "purpose": purpose or PURPOSE.get(name, "needed by " + used_by), "usedBy": [], "required": required})
        if used_by not in r["usedBy"]:
            r["usedBy"].append(used_by)
        r["required"] = r["required"] or required

    flavor = _first_word(a.get("clusterFlavor") or a.get("platform")) or "self-managed"
    auth = {"oidc client credentials": "oidc", "basic": "basic"}.get(_first_word(a.get("clusterAuth")), "none")
    if _first_word(a.get("migrateData")).startswith(("yes", "plan")):
        with_c8_db = _first_word(a.get("historyRequired")).startswith("yes")
        for n in dm.env_names("runtime", flavor, auth, with_c8_db):
            add(n, "data migration")
    if _first_word(a.get("deployAfter")) == "yes":
        for n in dc.needed(flavor, auth):
            add(n, "deployment and the migrated workers")
    # A connector reads its own secrets as {{secrets.NAME}}. The names come from the template's fields, so they are proposed, not known.
    try:
        decisions = read_json(p.bindings, "bindings").get("delegateDecisions", [])
    except SystemExit:
        decisions = []
    for d in decisions:
        if d.get("decision") in ("connector", "custom"):
            simple = re.sub(r"[^A-Za-z0-9]+", "_", str(d.get("c7Class", "")).rsplit(".", 1)[-1]).upper().strip("_")
            add(f"{simple}_CREDENTIAL", f"the connector for {d.get('c7Class')}", "proposed name: the secret this connector's template asks for (read as {{secrets.%s_CREDENTIAL}}); rename it to match the template" % simple, required=False)
    return {"schemaVersion": 1, "generatedAt": now_iso(), "slug": p.slug, "secrets": sorted(rows.values(), key=lambda r: (r["kind"] != "secret", r["name"]))}


def _plan(p: Project) -> dict | None:
    path = p.migration / f"{p.slug}-secrets-plan.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _refs_path(p: Project) -> Path:
    return p.migration / f"{p.slug}-secrets-references.json"


def _refs(p: Project) -> dict:
    try:
        data = json.loads(_refs_path(p).read_text(encoding="utf-8"))
        return data.get("references", {}) if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def check_reference(p: Project, name: str, source: str, ref: str | None, known: set[str]) -> str | None:
    """None when the answer is acceptable, else the reason in words. Pure: no value is ever read."""
    if name not in known:
        return f"{name} is not a name this migration needs (run `plan`)."
    if source not in SOURCES:
        return "source must be env, file, manager or later."
    if source == "later":
        return None
    if not ref:
        return "say where it lives: an environment variable name, a file path or a secret-manager path."
    if source == "env" and not ENV_NAME.match(ref):
        return "that is not an environment variable NAME (capital letters, digits and underscores). Studio never stores a value."
    if source == "manager" and not MANAGER_REF.match(ref):
        return "a secret-manager reference is a path or id without spaces. Studio never stores a value."
    if source == "file":
        path = Path(ref)
        if not path.is_absolute():
            return "use the full path of the file."
        try:
            inside = path.resolve().is_relative_to(p.root.resolve()) or path.resolve().is_relative_to(Path(__file__).resolve().parents[4])
        except OSError:
            inside = False
        if inside:
            return "keep the file outside the project and the repository, so it can never be committed."
    return None


def cmd_reference(p: Project, name: str, source: str, ref: str | None) -> int:
    plan = _plan(p) or build_plan(p)
    why = check_reference(p, name, source, ref, {s["name"] for s in plan["secrets"]})
    if why:
        print(f"ERROR: {why}", file=sys.stderr)
        return 1
    refs = _refs(p)
    refs[name] = {"source": source, **({"ref": ref} if source != "later" else {}), "at": now_iso()}
    write_json(_refs_path(p), {"schemaVersion": 1, "references": refs})
    print(f"Recorded: {name} -> {source}{'' if source == 'later' else ' ' + str(ref)}")
    return 0


def presence(p: Project, name: str, r: dict | None) -> str:
    """'set' | 'missing' | 'not-checked' | 'unreferenced' | 'later'. Reads names, never values."""
    if not r:
        return "unreferenced"
    src = r.get("source")
    if src == "later":
        return "later"
    if src == "env":
        return "set" if os.environ.get(str(r.get("ref"))) else "missing"
    if src == "file":
        file = Path(str(r.get("ref")))
        if not file.is_file():
            return "missing"
        return "set" if name in datamig.load_env_file(file) or str(r.get("ref")).endswith((".json", ".pem", ".key")) else "missing"
    return "not-checked"


def cmd_status(p: Project, as_json: bool) -> int:
    plan = _plan(p) or build_plan(p)
    refs = _refs(p)
    rows = [{**s, "reference": refs.get(s["name"]), "presence": presence(p, s["name"], refs.get(s["name"]))} for s in plan["secrets"]]
    waiting = [r for r in rows if r["required"] and r["presence"] in ("unreferenced",)]
    if as_json:
        print(json.dumps({"secrets": rows, "awaiting": [r["name"] for r in waiting]}, indent=2))
    else:
        for r in rows:
            where = f"{r['reference']['source']} {r['reference'].get('ref', '')}".strip() if r["reference"] else "-"
            print(f"{r['name']:<34} {r['kind']:<8} {r['presence']:<12} {where}")
    if waiting:
        print(f"AWAITING-REFERENCES: {len(waiting)} required names have no answer yet: {', '.join(r['name'] for r in waiting)}", file=sys.stderr)
        return 3
    return 0


GITIGNORE_LINES = [".secrets/", "*.env", ".env*", "!.env.example"]


def cmd_manifest(p: Project) -> int:
    plan = _plan(p) or build_plan(p)
    refs = _refs(p)
    lines = [f"# Secrets manifest: {p.slug}", "", "Names and where they live. **No value is written here, in any report, or in any log.**", "",
             "| Name | Kind | Used by | Where it lives | Purpose |", "|---|---|---|---|---|"]
    for s in plan["secrets"]:
        r = refs.get(s["name"])
        where = "not answered yet" if not r else "later" if r["source"] == "later" else f"{ {'env': 'environment variable', 'file': 'file', 'manager': 'secret manager'}[r['source']] } `{r.get('ref')}`"
        lines.append(f"| `{s['name']}` | {s['kind']} | {', '.join(s['usedBy'])} | {where} | {s['purpose']} |")
    lines += ["", "Provision each name before the step that uses it. For production use a secret manager and short-lived, least-privilege client credentials. Rotate any credential that was ever pasted into a chat."]
    out = p.root / pp.DOCS_DIR / f"{p.slug}-secrets-manifest.md"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    gi = p.root / ".gitignore"
    have = gi.read_text(encoding="utf-8").splitlines() if gi.is_file() else []
    add = [x for x in GITIGNORE_LINES if x not in have]
    if add:
        gi.write_text("\n".join([*have, *add]) + "\n", encoding="utf-8")
    sec = p.root / ".secrets"
    sec.mkdir(exist_ok=True)
    (sec / ".gitignore").write_text("*\n!.gitignore\n", encoding="utf-8")
    print(f"Wrote {out.relative_to(p.root)}; .gitignore covers {', '.join(GITIGNORE_LINES)}")
    return 0


# ---------------------------------------------------------------- leak scan (static check S15)
PLACEHOLDER = re.compile(r"^(\$\{.*\}|\{\{\s*secrets\..*\}\}|<redacted>|<.*>|\*+|x{3,}|changeme|your[-_ ].*|example.*|null|none|true|false|\d{1,4})$", re.I)
RULES = [
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("aws-access-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("bearer-token", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/-]{20,}")),
    ("password-in-url", re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s:/@'\"]+:([^\s@/'\"]{3,})@")),
    ("literal-credential", re.compile(r"(?i)\b[\w.-]*(?:password|passwd|secret|token|api[-_]?key|client[-_]?secret)[\w.-]*\s*[:=]\s*[\"']?([^\s\"'#,;]{4,})")),
]
SCAN_DIRS = ("app", pp.RESOURCES_DIR, pp.DOCS_DIR, "data-migration", "migration", "resources-data-migration")
SCAN_FILES = ("MIGRATION_REPORT.md", "MIGRATION_OUTCOME_REPORT.md")
SKIP_PARTS = {"target", "node_modules", ".git", ".secrets", "__pycache__", "validation"}
TEXT_EXT = {".java", ".yml", ".yaml", ".properties", ".xml", ".bpmn", ".dmn", ".form", ".json", ".md", ".txt", ".env", ".gradle", ".sh", ".ps1", ".kt"}


def _files(root: Path, base: str) -> list[Path]:
    start = root / base
    if start.is_file():
        return [start]
    if not start.is_dir():
        return []
    return [f for f in start.rglob("*") if f.is_file() and f.suffix.lower() in TEXT_EXT and not (set(f.relative_to(root).parts) & SKIP_PARTS) and f.stat().st_size < 2_000_000]


def scan(p: Project, bases: tuple[str, ...]) -> list[dict]:
    hits = []
    for base in bases:
        for f in _files(p.root, base):
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for n, raw in enumerate(text.splitlines(), 1):
                for rule, rx in RULES:
                    m = rx.search(raw)
                    if not m:
                        continue
                    value = (m.group(1) if m.groups() else m.group(0)).strip()
                    if rule in ("literal-credential", "password-in-url") and PLACEHOLDER.match(value):
                        continue
                    hits.append({"file": f.relative_to(p.root).as_posix(), "line": n, "rule": rule})
                    break
    return hits


def cmd_scan(p: Project, as_json: bool) -> int:
    out = scan(p, SCAN_DIRS + SCAN_FILES)
    original = scan(p, ("c7-source",))
    if as_json:
        print(json.dumps({"leaks": out, "inOriginalSnapshot": original}, indent=2))
    else:
        for h in out:
            print(f"LEAK {h['file']}:{h['line']} ({h['rule']})")
        if original:
            print(f"Note: {len(original)} secret-like lines sit in the read-only C7 snapshot (c7-source). They are the original's, not this migration's; do not copy them.")
        print("No secret-like literal in the converted output." if not out else f"{len(out)} secret-like literals found: move each into an environment variable or secret manager.")
    return 1 if out else 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1], epilog="Exit codes: 0 ok, 1 error or leak, 3 awaiting the person.")
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["plan", "status", "reference", "manifest", "scan"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--name")
    ap.add_argument("--source", choices=SOURCES)
    ap.add_argument("--ref")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    if a.command == "plan":
        plan = build_plan(p)
        write_json(p.migration / f"{p.slug}-secrets-plan.json", plan)
        if a.json:
            print(json.dumps(plan, indent=2))
        else:
            print(f"{len(plan['secrets'])} names planned ({sum(1 for s in plan['secrets'] if s['kind'] == 'secret')} secrets, {sum(1 for s in plan['secrets'] if s['kind'] == 'setting')} settings).")
            for s in plan["secrets"]:
                print(f"  {s['name']} ({s['kind']}): {s['purpose']}")
        return 0
    if a.command == "reference":
        if not a.name or not a.source:
            print("ERROR: reference needs --name and --source.", file=sys.stderr)
            return 1
        return cmd_reference(p, a.name, a.source, a.ref)
    return {"status": lambda: cmd_status(p, a.json), "manifest": lambda: cmd_manifest(p), "scan": lambda: cmd_scan(p, a.json)}[a.command]()


if __name__ == "__main__":
    sys.exit(main())
