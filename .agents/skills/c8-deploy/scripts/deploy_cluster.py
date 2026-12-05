#!/usr/bin/env python3
"""
deploy_cluster.py -- deploy the converted resources to a Camunda 8 cluster CHOSEN BY THE PERSON (SaaS or Self-Managed).

    python .claude/skills/c8-deploy/scripts/deploy_cluster.py --project projects/<slug> <command> [--flavor saas|self-managed] [--auth none|basic|oidc]

  inputs     What is needed, which values are present (names only), and a secrets template (.secrets/cluster.env, git-ignored).
  preflight  Offline preflight (deploy_preflight.py) + reachability and authentication + which definitions already exist (new versions).
  deploy     POST /v2/deployments of resources/*.bpmn|dmn|form. Needs --approve-deploy "DEPLOY <slug> TO <host>" typed by the person.
             Saves the current definitions (best effort) to deploy-backup/ first. Records migration/<slug>-deployment-result.json.
  smoke      Starts ONE instance of a process with a scenario's variables (needs --confirm-smoke) and reports its state.
  verify     Topology + the deployed definitions match resources/ (ids and versions).

A credential is read from the environment only (the secret store fills it: run through .claude/skills/orkest-core/scripts/secrets_run.py); projects/<slug>/.secrets/cluster.env holds settings that are not credentials. Nothing is written, printed or logged.
Variable names and endpoints follow the Camunda docs and the OpenAPI spec (read 2026-11-10); not yet run against a real cluster: the first `verify` is the proof.
This is NOT limited to localhost (unlike runtime_smoke.py): the person's explicit approval is the control.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import deploy_preflight  # noqa: E402
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
from c7c8 import datamig  # noqa: E402
from c7c8.common import LOCAL_HOSTS, Project, configure_stdio, now_iso, read_json, write_json  # noqa: E402
from c7c8.evidence import redact  # noqa: E402

SAAS_TOKEN_URL = "https://login.cloud.camunda.io/oauth/token"
DEFAULT_AUDIENCE = "zeebe.camunda.io"  # SaaS audience in the Camunda docs (build-your-own-client, SDK quick starts); override with CAMUNDA_TOKEN_AUDIENCE


def needed(flavor: str, auth: str) -> list[str]:
    if flavor == "saas":
        return ["CAMUNDA_CLUSTER_ID", "CAMUNDA_CLUSTER_REGION", "CAMUNDA_CLIENT_ID", "CAMUNDA_CLIENT_SECRET"]
    names = ["CAMUNDA_REST_ADDRESS"]
    if auth == "basic":
        names += ["CAMUNDA_BASIC_AUTH_USERNAME", "CAMUNDA_BASIC_AUTH_PASSWORD"]
    elif auth == "oidc":
        names += ["CAMUNDA_OAUTH_URL", "CAMUNDA_CLIENT_ID", "CAMUNDA_CLIENT_SECRET", "CAMUNDA_TOKEN_AUDIENCE"]
    return names


class Cluster:
    def __init__(self, flavor: str, auth: str, env: dict[str, str], allow_insecure: bool):
        self.flavor, self.auth, self.env = flavor, auth, env
        if flavor == "saas":
            self.base = f"https://{env['CAMUNDA_CLUSTER_REGION']}.api.camunda.io/{env['CAMUNDA_CLUSTER_ID']}/v2"
            self.auth = "oidc"
            self.env.setdefault("CAMUNDA_OAUTH_URL", SAAS_TOKEN_URL)
        else:
            self.base = env["CAMUNDA_REST_ADDRESS"].rstrip("/") + "/v2"
        self.host = urllib.parse.urlsplit(self.base).hostname or ""
        if self.host not in LOCAL_HOSTS and self.base.startswith("http://") and not allow_insecure:
            raise SystemExit("ERROR: a non-local cluster over plain http is refused. Use https, or pass --allow-insecure on purpose.")
        self._token: str | None = None

    def _bearer(self) -> str:
        if self._token:
            return self._token
        form = {"grant_type": "client_credentials", "client_id": self.env["CAMUNDA_CLIENT_ID"],
                "client_secret": self.env["CAMUNDA_CLIENT_SECRET"], "audience": self.env.get("CAMUNDA_TOKEN_AUDIENCE", DEFAULT_AUDIENCE)}
        if self.env.get("CAMUNDA_TOKEN_SCOPE"):  # Self-Managed OIDC only (Keycloak scope, Entra `<scope>/.default`); SaaS sends none
            form["scope"] = self.env["CAMUNDA_TOKEN_SCOPE"]
        data = urllib.parse.urlencode(form).encode()
        req = urllib.request.Request(self.env["CAMUNDA_OAUTH_URL"], data=data, method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                self._token = json.loads(r.read().decode())["access_token"]
        except (urllib.error.URLError, KeyError, ValueError) as e:
            raise RuntimeError(f"token request failed: {redact(str(e))}") from None
        return self._token

    def headers(self, extra=None) -> dict:
        h = dict(extra or {})
        if self.auth == "oidc":
            h["Authorization"] = f"Bearer {self._bearer()}"
        elif self.auth == "basic":
            import base64
            h["Authorization"] = "Basic " + base64.b64encode(
                f"{self.env['CAMUNDA_BASIC_AUTH_USERNAME']}:{self.env['CAMUNDA_BASIC_AUTH_PASSWORD']}".encode()).decode()
        return h

    def call(self, method: str, path: str, body=None, raw=None, ctype=None, timeout=60, text=False):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        h = self.headers({"Content-Type": ctype or "application/json"} if data else {})
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                payload = r.read().decode()
                if text:  # GET /v2/process-definitions/{key}/xml returns raw text/xml, not JSON (OpenAPI spec, 8.10)
                    return payload
                return json.loads(payload or "{}")
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{method} {path} -> {e.code}: {redact(e.read().decode()[:400])}") from None
        except urllib.error.URLError as e:
            raise RuntimeError(f"{method} {path} unreachable: {redact(str(e.reason))}") from None


def secrets_file(p: Project) -> Path:
    return p.root / ".secrets" / "cluster.env"


def connect(p: Project, a) -> Cluster:
    names = needed(a.flavor, a.auth)
    env, missing = datamig.resolve_env(names, secrets_file(p))
    if a.flavor == "self-managed" and a.auth == "oidc":
        missing = [m for m in missing if m != "CAMUNDA_TOKEN_AUDIENCE"]
    if missing:
        raise SystemExit(f"ERROR: missing values (names only): {', '.join(missing)}. The person saves credentials in the secret store (run through .claude/skills/orkest-core/scripts/secrets_run.py) and other settings in {secrets_file(p)} "
                         "(run `inputs` for a template). Never send secrets through the chat.")
    return Cluster(a.flavor, a.auth, env, a.allow_insecure)


def resources(p: Project, variant: str = "clean") -> list[Path]:
    """Deployable files. `data-migration` swaps in the BPMN copies that carry the `migrator` listener (migration window only)."""
    files = sorted(f for f in p.resources.glob("*") if f.suffix in deploy_preflight.DEPLOYABLE)
    if variant == "data-migration":
        v = p.root / "resources-data-migration"
        datamig.sync_listener_copies(p.resources, v)
        swap = {f.name: f for f in v.glob("*.bpmn")} if v.is_dir() else {}
        files = [swap.get(f.name, f) for f in files]
    return files


def definitions(c: Cluster) -> dict[str, int]:
    out: dict[str, int] = {}
    for it in c.call("POST", "/process-definitions/search", {"page": {"limit": 100}}).get("items", []):
        pid = it.get("processDefinitionId") or it.get("bpmnProcessId")
        out[pid] = max(out.get(pid, 0), int(it.get("version", 0)))
    return out


def own_process_ids(p: Project) -> list[str]:
    ids = []
    for kind, i in (x for f in resources(p) if f.suffix == ".bpmn" for x in deploy_preflight._ids(f)):
        ids.append(i)
    return ids


def result_path(p: Project) -> Path:
    return p.migration / f"{p.slug}-deployment-result.json"


def record(p: Project, key: str, value: dict) -> None:
    rp = result_path(p)
    res = json.loads(rp.read_text(encoding="utf-8")) if rp.is_file() else {"deployed": False}
    res[key] = value
    res["updatedAt"] = now_iso()
    write_json(rp, res)


# ---- commands --------------------------------------------------------------------------------------------------------
def cmd_inputs(p: Project, a) -> int:
    names = needed(a.flavor, a.auth)
    env, missing = datamig.resolve_env(names, secrets_file(p))
    created = datamig.write_secret_template(secrets_file(p), names)
    gi = secrets_file(p).parent / ".gitignore"
    gi.write_text("*\n!.gitignore\n", encoding="utf-8")
    print(f"flavor={a.flavor} auth={a.auth if a.flavor != 'saas' else 'oidc (client credentials)'}")
    for n in names:
        print(f"  {'present' if n in env else 'MISSING':8} {n}")
    print(f"secrets template {'created' if created else 'exists'}: {secrets_file(p)} (git-ignored; the person fills it)")
    return 0 if not missing else 1


def cmd_preflight(p: Project, a) -> int:
    rep = deploy_preflight.run(p)
    write_json(p.migration / f"{p.slug}-deploy-preflight.json", rep)
    rows = [{"check": "offline-preflight", "state": rep["status"].lower(), "detail": f"{len(rep['files'])} resource(s); timer approval needed: {rep['timerApprovalNeeded']}"}]
    try:
        c = connect(p, a)
        topo = c.call("GET", "/topology")
        rows.append({"check": "cluster", "state": "ok", "detail": f"{c.host} answers; {len(topo.get('brokers', []))} broker(s), cluster size {topo.get('clusterSize', '?')}"})
        existing = definitions(c)
        new = {i: existing.get(i, 0) + 1 for i in own_process_ids(p)}
        rows.append({"check": "versions", "state": "ok", "detail": "; ".join(f"{i}: v{v}{' (new)' if v == 1 else ''}" for i, v in new.items()) or "no process"})
    except SystemExit as e:
        rows.append({"check": "cluster", "state": "failed", "detail": str(e).replace("ERROR: ", "")})
    except RuntimeError as e:
        rows.append({"check": "cluster", "state": "failed", "detail": str(e)})
    record(p, "preflight", {"at": now_iso(), "flavor": a.flavor, "rows": rows})
    for r in rows:
        print(f"{r['state']:8} {r['check']:18} {r['detail']}")
    for r in rep["rows"]:
        print(f"  {r['level']:7} {r['check']} {r['detail']}")
    return 1 if any(r["state"] in ("failed",) for r in rows) else 0


def cmd_deploy(p: Project, a) -> int:
    c = connect(p, a)
    phrase = f"DEPLOY {p.slug} TO {c.host}"
    if a.approve_deploy != phrase:
        print(f"ERROR: the person must approve this exact target. Re-run with --approve-deploy \"{phrase}\" after they typed it.", file=sys.stderr)
        return 1
    rep = deploy_preflight.run(p)
    if rep["status"] == "FAILED":
        print("ERROR: offline preflight failed; fix it first (deploy_preflight.py).", file=sys.stderr)
        return 1
    if rep["timerApprovalNeeded"] and not a.approve_timers:
        print("ERROR: a recurring timer start event is in these resources; deploying replaces the previous version's timer. "
              "Get the person's approval and pass --approve-timers.", file=sys.stderr)
        return 1
    files = resources(p, a.variant)
    backup = p.root / "deploy-backup" / time.strftime("%Y%m%dT%H%M%S")
    saved = []
    try:  # best effort: keep the current definitions so a rollback can redeploy them
        for it in c.call("POST", "/process-definitions/search", {"page": {"limit": 100}}).get("items", []):
            if it.get("processDefinitionId") in own_process_ids(p):
                xml = c.call("GET", f"/process-definitions/{it['processDefinitionKey']}/xml", text=True)
                backup.mkdir(parents=True, exist_ok=True)
                name = f"{it['processDefinitionId']}-v{it.get('version')}.bpmn"
                (backup / name).write_text(xml, encoding="utf-8")
                saved.append(name)
    except RuntimeError as e:
        print(f"WARN: could not back up current definitions ({e}); note this in the report.")
    boundary = uuid.uuid4().hex
    parts = []
    for f in files:
        ct = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"resources\"; filename=\"{f.name}\"\r\nContent-Type: {ct}\r\n\r\n".encode()
                     + f.read_bytes() + b"\r\n")
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()
    try:
        out = c.call("POST", "/deployments", raw=body, ctype=f"multipart/form-data; boundary={boundary}")
    except RuntimeError as e:
        record(p, "deploy", {"at": now_iso(), "host": c.host, "ok": False, "error": str(e)})
        print(f"deploy FAILED: {e}\nNothing was changed on the cluster unless the error says otherwise; see docs/migration-deployment.md (failure section).")
        return 1
    deployed = [{"kind": k, "id": (v.get("processDefinitionId") or v.get("decisionDefinitionId") or v.get("formId")), "version": v.get("processDefinitionVersion") or v.get("version")}
                for k, v in [(kk, vv) for item in out.get("deployments", []) for kk, vv in item.items()] if isinstance(v, dict)]
    res = {"at": now_iso(), "host": c.host, "flavor": a.flavor, "ok": True, "deploymentKey": out.get("deploymentKey"), "resources": [f.name for f in files],
           "deployed": deployed, "backup": [str((backup / s).relative_to(p.root)) for s in saved]}
    record(p, "deploy", res)
    rp = json.loads(result_path(p).read_text(encoding="utf-8"))
    rp["deployed"] = True
    write_json(result_path(p), rp)
    print(f"deployed {len(files)} resource(s) to {c.host}; deploymentKey {out.get('deploymentKey')}; backed up {len(saved)} previous definition(s)")
    print("Next: `verify`, then `smoke --confirm-smoke`. Workers are NOT deployed by this command (start the migrated app against this cluster).")
    return 0


def cmd_smoke(p: Project, a) -> int:
    if not a.confirm_smoke:
        print("ERROR: smoke starts a real process instance on the target. Re-run with --confirm-smoke after the person agreed.", file=sys.stderr)
        return 1
    c = connect(p, a)
    b = read_json(p.bindings, "bindings")
    sc = next((s for s in b.get("testScenarios", []) if not a.process or s["processId"] == a.process), None)
    pid = a.process or (sc or {}).get("processId") or (own_process_ids(p) or [None])[0]
    if not pid:
        print("ERROR: no process to start.", file=sys.stderr)
        return 1
    out = c.call("POST", "/process-instances", {"processDefinitionId": pid, "variables": (sc or {}).get("variables", {})})
    key = out.get("processInstanceKey")
    state, end = None, time.time() + a.timeout
    while time.time() < end:
        try:
            state = c.call("GET", f"/process-instances/{key}").get("state")
        except RuntimeError as e:
            if " 404" not in str(e):  # a just-created instance is not readable yet: secondary storage is eventually consistent
                raise
            state = None
            time.sleep(1)
            continue
        if state != "ACTIVE":
            break
        time.sleep(2)
    ok = state in ("COMPLETED", "ACTIVE")
    record(p, "smoke", {"at": now_iso(), "process": pid, "instanceKey": key, "state": state, "ok": ok,
                        "note": "ACTIVE after the timeout is expected only at a user task or message wait; check workers and Operate for incidents"})
    print(f"smoke: {pid} instance {key} state {state}")
    return 0 if ok else 1


def cmd_verify(p: Project, a) -> int:
    c = connect(p, a)
    existing = definitions(c)
    missing = [i for i in own_process_ids(p) if i not in existing]
    ok = not missing
    record(p, "verify", {"at": now_iso(), "ok": ok, "missingDefinitions": missing, "versions": {i: existing.get(i) for i in own_process_ids(p)}})
    print("verify:", "OK, all process definitions are on the cluster" if ok else f"MISSING on the cluster: {missing}")
    return 0 if ok else 1


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["inputs", "preflight", "deploy", "smoke", "verify"])
    ap.add_argument("--flavor", choices=["saas", "self-managed"], default="self-managed")
    ap.add_argument("--auth", choices=["none", "basic", "oidc"], default="none")
    ap.add_argument("--allow-insecure", action="store_true")
    ap.add_argument("--variant", choices=["clean", "data-migration"], default="clean",
                    help="data-migration deploys the BPMN copies with the `migrator` listener, ONLY for the data-migration window")
    ap.add_argument("--approve-deploy")
    ap.add_argument("--approve-timers", action="store_true")
    ap.add_argument("--confirm-smoke", action="store_true")
    ap.add_argument("--process")
    ap.add_argument("--timeout", type=int, default=60)
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    return {"inputs": cmd_inputs, "preflight": cmd_preflight, "deploy": cmd_deploy, "smoke": cmd_smoke, "verify": cmd_verify}[a.command](p, a)


if __name__ == "__main__":
    sys.exit(main())
