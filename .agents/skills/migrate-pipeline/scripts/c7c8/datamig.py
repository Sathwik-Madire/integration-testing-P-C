"""Helpers shared by the data-migration and deployment tools.

Facts come from docs.camunda.io (migration-tooling/data-migrator: runtime, history, limitations, database, variables),
read from the camunda-docs repository on 2026-11-10 (`.claude/skills/c7-data-migration/references/provenance.md`).
No secret is ever written by this module: connection values are `${ENV_VAR}` placeholders resolved at run time.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from lxml import etree
from .common import parse_safe

from .common import NS, local_name, q

Z = NS["zeebe"]
MIGRATOR_JOB_TYPE = "migrator"

# data-migrator/database (docs 8.10 source): same vendor on both sides, READ COMMITTED.
SUPPORTED_VENDORS = {
    "postgresql": "PostgreSQL 15 to 18", "oracle": "Oracle 19c, 23ai", "sqlserver": "SQL Server 2022",
    "mariadb": "MariaDB 11.8", "mysql": "MySQL (listed in the README only)", "h2": "H2 (development only)",
}

HISTORY_LEVEL_RANK = {"none": 0, "activity": 1, "audit": 2, "full": 3}


# ---- models --------------------------------------------------------------------------------------------------------
def _is_none_start(el) -> bool:
    return not [c for c in el if isinstance(c.tag, str) and local_name(c.tag).endswith("EventDefinition")]


def process_start_events(proc) -> list:
    return [c for c in proc if isinstance(c.tag, str) and local_name(c.tag) == "startEvent"]


def ensure_migrator_listener(tree, job_type: str = MIGRATOR_JOB_TYPE) -> dict:
    """Idempotently add `<zeebe:executionListener eventType="end" type="migrator"/>` to the process-level None Start Event
    of every executable process (the runtime migrator's prerequisite). A process with no None Start Event (message,
    signal or timer start only) is reported, never changed: the docs prescribe a temporary None Start Event as a human step."""
    result = {"added": [], "already": [], "no_none_start": []}
    for proc in tree.getroot().iter(q("bpmn", "process")):
        if proc.get("isExecutable", "true") != "true":
            continue
        starts = [s for s in process_start_events(proc) if _is_none_start(s)]
        if not starts:
            result["no_none_start"].append(proc.get("id"))
            continue
        start = starts[0]
        ext = start.find(q("bpmn", "extensionElements"))
        if ext is None:
            ext = etree.Element(q("bpmn", "extensionElements"))
            doc = start.find(q("bpmn", "documentation"))
            start.insert(1 if doc is not None else 0, ext)
        lists = ext.find(f"{{{Z}}}executionListeners")
        if lists is None:
            lists = etree.SubElement(ext, f"{{{Z}}}executionListeners")
        if any(l.get("type") == job_type and l.get("eventType") == "end" for l in lists):
            result["already"].append(proc.get("id"))
            continue
        lst = etree.SubElement(lists, f"{{{Z}}}executionListener")
        lst.set("eventType", "end")
        lst.set("type", job_type)
        result["added"].append(proc.get("id"))
    return result


def sync_listener_copies(resources: Path, listener_dir: Path) -> list[str]:
    """Rebuild every migration-window copy from the CURRENT resources/ file, so a later model fix (correlation key, mapping,
    multi-instance) is never missing from the copy that is deployed for the migration window. Returns the files written."""
    listener_dir = Path(listener_dir)
    written: list[str] = []
    if not listener_dir.is_dir():
        return written
    for path in sorted(Path(resources).glob("*.bpmn")):
        if not (listener_dir / path.name).is_file():
            continue  # only refresh copies that convert_models --migrator-listener created
        tree = parse_safe(path)
        ensure_migrator_listener(tree)
        tree.write(str(listener_dir / path.name), xml_declaration=True, encoding="UTF-8")
        written.append(path.name)
    return written


def model_blockers(resources: Path, listener_dir: Path | None = None) -> list[dict]:
    """Per process, what the docs say makes the runtime migrator skip an instance, read from the converted models."""
    out: list[dict] = []
    for path in sorted(Path(resources).glob("*.bpmn")):
        try:
            tree = parse_safe(path)
        except (OSError, etree.XMLSyntaxError):
            continue
        for proc in tree.getroot().iter(q("bpmn", "process")):
            if proc.get("isExecutable", "true") != "true":
                continue  # a non-executable process (a documentation pool) has no instances to migrate
            pid = proc.get("id")
            starts = process_start_events(proc)
            none_starts = [s for s in starts if _is_none_start(s)]
            if not none_starts:
                out.append({"process": pid, "reason": "no process-level None Start Event (message, signal or timer start only)",
                            "docs": "runtime: unsupported; add a temporary None Start Event, migrate, then revert", "severity": "BLOCKER"})
            else:
                # the listener lives only in the migration-window copy (resources-data-migration/): in resources/ it would block every new instance
                variant = Path(listener_dir) / path.name if listener_dir else None
                has = False
                if variant and variant.is_file():
                    vroot = parse_safe(variant).getroot()
                    has = any(l.get("type") == MIGRATOR_JOB_TYPE for l in vroot.iter(f"{{{Z}}}executionListener"))
                if not has:
                    out.append({"process": pid, "reason": "no migration-window copy with the `migrator` execution listener",
                                "docs": "skip reason: missing migrator listener; run convert_models.py --migrator-listener (writes resources-data-migration/)",
                                "severity": "BLOCKER"})
            for mi in proc.iter(q("bpmn", "multiInstanceLoopCharacteristics")):
                out.append({"process": pid, "reason": f"multi-instance activity {mi.getparent().get('id')}",
                            "docs": "skip reason: instances with an ACTIVE multi-instance activity are skipped", "severity": "WARNING"})
            for gw in proc.iter(q("bpmn", "parallelGateway")):
                if len([c for c in gw if isinstance(c.tag, str) and local_name(c.tag) == "incoming"]) > 1:
                    out.append({"process": pid, "reason": f"joining parallel gateway {gw.get('id')}",
                                "docs": "limitation: instances waiting at an active joining parallel gateway are skipped", "severity": "WARNING"})
            for ev in proc.iter(q("bpmn", "subProcess")):
                if ev.get("triggeredByEvent") != "true" and ev.find(q("bpmn", "startEvent")) is not None:
                    out.append({"process": pid, "reason": f"embedded subprocess {ev.get('id')}",
                                "docs": "limitation: variables in embedded sub-process scopes are not migrated", "severity": "INFO"})
    return out


def inventory_blockers(inv: dict, history_level: str | None) -> list[dict]:
    """Facts from the C7 inventory that matter for data migration."""
    out: list[dict] = []
    for f in inv.get("findings", []):
        if f.get("category") == "java-serialized-variable":
            out.append({"process": f.get("processId"), "reason": f"Java-serialized variable: {f.get('message', '')[:120]}",
                        "docs": "variables: byte[], File and Java-serialized values make the instance skipped", "severity": "BLOCKER"})
    for n in inv.get("nodes", []):
        if n.get("type") == "cmmn":
            out.append({"process": None, "reason": f"CMMN file {n.get('file')}", "docs": "CMMN data is never migrated", "severity": "BLOCKER"})
    if history_level and history_level.lower() == "none":
        out.append({"process": None, "reason": "C7 history level NONE", "docs": "runtime migration needs at least ACTIVITY", "severity": "BLOCKER"})
    return out


# ---- database / config ---------------------------------------------------------------------------------------------
def db_vendor(jdbc_url: str | None) -> str | None:
    m = re.match(r"jdbc:([a-z0-9]+):", (jdbc_url or "").strip(), re.I)
    if not m:
        return None
    v = m.group(1).lower()
    return {"postgres": "postgresql", "sqlserver": "sqlserver", "microsoft": "sqlserver"}.get(v, v)


def mask_url(url: str | None) -> str | None:
    """Host and database name stay, credentials and query values go."""
    if not url:
        return url
    url = re.sub(r"//[^/@\s]+:[^/@\s]*@", "//<redacted>@", url)
    url = re.sub(r"(?i)([?;&](?:password|pwd|secret|token)=)[^;&\s]*", r"\1<redacted>", url)
    return url


def render_migrator_config(mode: str, *, with_c8_db: bool, tenant_ids: str | None, client_mode: str, auth_method: str,
                           c7_driver: str, c8_driver: str | None, table_prefix: str | None = None) -> str:
    """application.yml for the Data Migrator. Every secret or address is a ${ENV} placeholder; nothing sensitive is written."""
    lines = [
        "# Generated by .claude/skills/c7-data-migration/scripts/data_migrate.py config. No secret in this file: values are ${ENV_VAR} placeholders.",
        "camunda:",
        "  client:",
        f"    mode: {client_mode}",
        "    request-timeout-offset: PT10S",
    ]
    if client_mode == "self-managed":
        lines += ["    grpc-address: ${C8_GRPC_ADDRESS}", "    rest-address: ${C8_REST_ADDRESS}"]
    else:
        lines += ["    cluster-id: ${C8_CLUSTER_ID}", "    region: ${C8_CLUSTER_REGION}"]
    lines += ["    auth:", f"      method: {auth_method}"]
    if auth_method == "basic":
        lines += ["      username: ${C8_USERNAME}", "      password: ${C8_PASSWORD}"]
    elif auth_method == "oidc":
        lines += ["      client-id: ${C8_CLIENT_ID}", "      client-secret: ${C8_CLIENT_SECRET}"]
    lines += ["  migrator:", "    auto-ddl: true", "    page-size: 100", "    save-skip-reason: true"]
    if table_prefix:
        lines.append(f"    table-prefix: {table_prefix}")
    if tenant_ids:
        lines.append(f"    tenant-ids: {tenant_ids}")
    if mode == "history" or with_c8_db:
        # the docs warn: configure the C8 datasource BEFORE the first run, or the mapping table is created on the C7 database
        lines += ["    data-source: C8"]
    lines += [
        "    c7:", "      data-source:", "        auto-ddl: false", "        jdbc-url: ${C7_JDBC_URL}",
        "        username: ${C7_DB_USER}", "        password: ${C7_DB_PASSWORD}", f"        driver-class-name: {c7_driver}",
    ]
    if with_c8_db or mode == "history":
        lines += ["    c8:", "      data-source:", "        auto-ddl: false", "        jdbc-url: ${C8_JDBC_URL}",
                  "        username: ${C8_DB_USER}", "        password: ${C8_DB_PASSWORD}", f"        driver-class-name: {c8_driver or c7_driver}"]
    lines += ["logging:", "  level:", "    root: WARN", "    io.camunda.migration.data: INFO"]
    return "\n".join(lines) + "\n"


DRIVERS = {"postgresql": "org.postgresql.Driver", "oracle": "oracle.jdbc.OracleDriver",
           "sqlserver": "com.microsoft.sqlserver.jdbc.SQLServerDriver", "mariadb": "org.mariadb.jdbc.Driver",
           "mysql": "com.mysql.cj.jdbc.Driver", "h2": "org.h2.Driver"}


# ---- secrets -------------------------------------------------------------------------------------------------------
def load_env_file(path: Path) -> dict[str, str]:
    """KEY=VALUE lines of a git-ignored secrets file. Returns {} when the file is absent."""
    values: dict[str, str] = {}
    p = Path(path)
    if not p.is_file():
        return values
    for raw in p.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip().strip("'\"")
        if v:
            values[k.strip()] = v
    return values


# The same words as isCredentialName in apps/studio/server/src/lean-env.ts: a credential is never read from a file.
CREDENTIAL_NAME = re.compile(r"(^|_)(KEY|KEYS|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|AUTH|BAO|VAULT|PRIVKEY|APIKEY)(_|$)", re.IGNORECASE)


def is_credential_name(name: str) -> bool:
    return CREDENTIAL_NAME.search(name) is not None


def resolve_env(names: list[str], secrets_file: Path | None) -> tuple[dict[str, str], list[str]]:
    """(values, missing): the process environment wins. A credential comes ONLY from the environment (the secret store fills it: run the tool through
    .claude/skills/orkest-core/scripts/secrets_run.py); the git-ignored file is read for settings that are not credentials."""
    file_values = load_env_file(secrets_file) if secrets_file else {}
    values, missing = {}, []
    for n in names:
        v = os.environ.get(n) or (None if is_credential_name(n) else file_values.get(n))
        if v:
            values[n] = v
        else:
            missing.append(n)
    return values, missing


def write_secret_template(path: Path, names: list[str]) -> bool:
    """Create an empty KEY= template (never overwrites; names only, no credential is ever written). Returns True when created."""
    p = Path(path)
    if p.exists():
        return False
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("# Fill in the settings that are not credentials. Credentials are NOT read from this file: save them in the Orkest AI secret store and run the tool through .claude/skills/orkest-core/scripts/secrets_run.py.\n"
                 + "".join(f"{n}=\n" for n in names), encoding="utf-8")
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass
    return True


def host_of(url: str | None) -> str | None:
    return urlsplit(url or "").hostname
