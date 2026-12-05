#!/usr/bin/env python3
"""Stage 2 check: run the test scenarios of a project against the local Camunda Run, with every worker mocked, before the model is approved.

Camunda 7 (engine camunda7, pega-camunda7): the local Camunda 7 Run, REST at /engine-rest. Camunda 8 (camunda, pega-camunda8): the local
Camunda 8 Run, REST at /v2. Nothing is downloaded, no Maven, no Docker. The model files of the project are deployed, each scenario that
carries an `execution` block is started with its `inputVariables`, user tasks, jobs (Camunda 8) or external tasks (Camunda 7) and messages
are answered with the mocks of the scenario, and what ran is compared with what the scenario declares:

  * every coveredBpmnElementIds entry was executed, every coveredSequenceFlowIds entry was taken (a flow is inferred from the executed
    elements: the engines record elements, not flows), nothing named in execution.expect.notExecuted ran,
  * the instance ended in execution.expect.state (completed by default; waiting, incident), had no incident unless that is the expectation,
    and holds the variables of execution.expect.variables.

A scenario without `execution` is checked statically only, as before. Run with no scenario that has `execution`, or with no local runtime
that answers, the result is NOT-RUN and says so; it is never a pass. A failing scenario is a failure (exit 1) and the report written at
projects/<slug>/<slug>-scenario-run-report.json blocks `engine.js approve --stage bpmn` for exactly those model files.

Safety: the base URL must be this computer (localhost, 127.0.0.1 or ::1); the port is `camundaRun` of configuration/ports.json (C7RUN_PORT
or C8RUN_PORT override it); one runtime at a time (the other family answering on the port is reported, never started over). Camunda 7: the
deployment is deleted with its instances when the run ends. Camunda 8: a deployed process definition cannot be undone through the REST API of
every version, so deployments PERSIST in the local cluster unless the delete call succeeds (the report says which); the run refuses a cluster
that already has active instances (--allow-busy overrides it). Exit codes: 0 all executed scenarios passed, 1 a scenario failed, 2 usage or
unsafe address, 3 NOT-RUN (nothing executed; the reason is printed and written).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import ports  # noqa: E402
import project_paths as pp  # noqa: E402

REPORT_SCHEMA = 1
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}
MODEL_EXTS = {".bpmn", ".dmn", ".form"}
POLL_SECONDS = 0.4
IDLE_POLLS = 5
DEFAULT_TIMEOUT = 60
NOT_YET_VISIBLE_TRIES = 20
EXIT_PASS, EXIT_FAIL, EXIT_USAGE, EXIT_NOT_RUN = 0, 1, 2, 3
BPMN_NS = "http://www.omg.org/spec/BPMN/20100524/MODEL"
CAMUNDA_NS = "http://camunda.org/schema/1.0/bpmn"
C7_ENGINES = {"camunda7", "pega-camunda7"}
C8_ENGINES = {"camunda", "pega-camunda8"}


class NotRun(Exception):
    """The check could not run (no runtime, no steps). Never a pass."""


class RunError(Exception):
    """A REST call or the runtime answered something this check cannot continue from."""


class CannotRun(RunError):
    """This scenario cannot be expressed as a run (for example its process starts on a timer). It is reported as not run, never as a pass or a failure."""


# ---- plain HTTP, local only ----

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


# No proxy and no redirect: what is meant for this computer goes nowhere else.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def assert_local(base_url: str) -> None:
    host = urllib.parse.urlparse(base_url).hostname or ""
    if host not in LOCAL_HOSTS:
        raise SystemExit(f"Refused: {base_url} is not this computer. This check deploys and starts instances, so it talks only to a local runtime (localhost, 127.0.0.1).")


class Http:
    def __init__(self, base: str, timeout: float = 30):
        assert_local(base)
        self.base = base.rstrip("/")
        self.timeout = timeout

    def call(self, method: str, path: str, body=None, raw: bytes | None = None, headers: dict | None = None, ok=(200, 201, 202, 204)):
        url = self.base + path
        data = raw if raw is not None else (None if body is None else json.dumps(body).encode("utf-8"))
        hdrs = {"Accept": "application/json"}
        if body is not None:
            hdrs["Content-Type"] = "application/json"
        hdrs.update(headers or {})
        req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
        try:
            with _OPENER.open(req, timeout=self.timeout) as r:
                status, text = r.status, r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read().decode("utf-8", "replace")
        except (urllib.error.URLError, OSError) as e:
            raise RunError(f"{method} {path}: the runtime did not answer ({getattr(e, 'reason', e)}).") from None
        if status not in ok:
            raise RunError(f"{method} {path} answered HTTP {status}: {text[:300]}")
        if not text.strip():
            return None
        try:
            return json.loads(text)
        except ValueError:
            return text


def multipart(fields: dict, files: list[tuple[str, str, bytes]]) -> tuple[bytes, str]:
    """files: (form field, file name, content)."""
    boundary = "orkest" + uuid.uuid4().hex
    out = bytearray()
    for k, v in fields.items():
        out += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    for field, name, content in files:
        out += f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
        out += content + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


# ---- the model: processes, flow nodes and sequence flows (read once, from the files that are deployed) ----

def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


class Model:
    def __init__(self, files: dict[str, bytes]):
        self.files = files
        self.processes: dict[str, dict] = {}   # id -> {executable, nodes:set, flows:{id:(src,tgt)}}
        self.ids: set[str] = set()
        for name, content in files.items():
            if name.lower().endswith(".bpmn"):
                self._read_bpmn(name, content)

    def _read_bpmn(self, name: str, content: bytes) -> None:
        try:
            root = ET.fromstring(content)
        except ET.ParseError as e:
            raise RunError(f"{name} is not well-formed XML ({e}).") from None
        for proc in root.iter(f"{{{BPMN_NS}}}process"):
            pid = proc.get("id")
            info = {"executable": proc.get("isExecutable", "true").lower() != "false", "nodes": set(), "flows": {}, "file": name, "starts": []}
            for el in proc.iter():
                eid, kind = el.get("id"), _local(el.tag)
                if not eid or not el.tag.startswith(f"{{{BPMN_NS}}}"):
                    continue
                self.ids.add(eid)
                if kind == "sequenceFlow":
                    info["flows"][eid] = (el.get("sourceRef"), el.get("targetRef"))
                elif kind == "startEvent" and el in list(proc):  # the start events of the process itself, not of its subprocesses
                    defs = [_local(c.tag).replace("EventDefinition", "") for c in el if _local(c.tag).endswith("EventDefinition")]
                    info["starts"].append((eid, defs[0] if defs else "none"))
                    info["nodes"].add(eid)
                elif kind not in ("process", "documentation", "textAnnotation", "association", "laneSet", "lane", "extensionElements", "incoming", "outgoing", "conditionExpression", "dataObject", "dataObjectReference", "messageEventDefinition", "timerEventDefinition", "errorEventDefinition", "signalEventDefinition", "terminateEventDefinition", "multiInstanceLoopCharacteristics"):
                    info["nodes"].add(eid)
            self.processes[pid] = info

    def all_flows(self) -> dict[str, tuple[str, str]]:
        out = {}
        for p in self.processes.values():
            out.update(p["flows"])
        return out

    def check_startable(self, pid: str) -> None:
        """Both engines create an instance only at a none start event; a process that starts on a timer, a message or a signal cannot be started by this check."""
        starts = self.processes[pid].get("starts") or []
        if starts and not any(kind == "none" for _, kind in starts):
            kinds = ", ".join(f"{eid} ({kind})" for eid, kind in starts)
            raise CannotRun(f"process '{pid}' cannot be started by the scenario run: its start event(s) are {kinds}, and an instance can only be created at a none start event. Remove the execution block to check it on paper only.")

    def pick_process(self, wanted: str | None) -> str:
        if wanted:
            if wanted not in self.processes:
                raise RunError(f"execution.processId '{wanted}' is not a process of the model files (found: {', '.join(sorted(self.processes)) or 'none'}).")
            return wanted
        runnable = [p for p, i in self.processes.items() if i["executable"]]
        if len(runnable) != 1:
            raise RunError(f"The model holds {len(runnable)} executable processes ({', '.join(sorted(runnable))}); name the one to start in execution.processId.")
        return runnable[0]


def infer_flows(model: Model, executed: set[str]) -> set[str]:
    """Engines record elements, not flows: a flow was taken when its source and its target both ran."""
    return {fid for fid, (s, t) in model.all_flows().items() if s in executed and t in executed}


# ---- mocks ----

class Mocks:
    """execution.mocks: jobs (by job type or topic), userTasks (by element id), messages (in order). A list answers calls in turn; the last repeats."""

    def __init__(self, spec: dict):
        self.jobs = spec.get("jobs") or {}
        self.user_tasks = spec.get("userTasks") or {}
        self.messages = list(spec.get("messages") or [])
        self.calls: dict[tuple[str, str], int] = {}
        self.log: list[str] = []

    @staticmethod
    def _lookup(table: dict, key: str):
        if key in table:
            return key
        simple = key.rsplit(".", 1)[-1]
        for k in table:
            if k == simple or k.rsplit(".", 1)[-1] == simple:
                return k
        return None

    def job_topics(self) -> list[str]:
        return list(self.jobs)

    def for_job(self, kind: str, key: str):
        k = self._lookup(self.jobs, key)
        return None if k is None else self._turn(("job", k), self.jobs[k])

    def for_user_task(self, element_id: str):
        k = self._lookup(self.user_tasks, element_id)
        return None if k is None else self._turn(("task", k), self.user_tasks[k])

    MOCK_KEYS = {"variables", "bpmnError", "fail"}

    def _turn(self, ident, value):
        for one in (value if isinstance(value, list) else [value]):
            odd = set(one or {}) - self.MOCK_KEYS if isinstance(one, dict) else None
            if odd:
                raise RunError(f"the mock for '{ident[1]}' has {', '.join(sorted(odd))} at its top level: put the variables it returns inside \"variables\" (for example {{\"variables\": {{\"{sorted(odd)[0]}\": ...}}}}); the only keys of a mock are variables, bpmnError and fail.")
        if isinstance(value, list):
            n = self.calls.get(ident, 0)
            self.calls[ident] = n + 1
            return value[min(n, len(value) - 1)] if value else {}
        self.calls[ident] = self.calls.get(ident, 0) + 1
        return value if value is not None else {}

    def next_message(self):
        return self.messages.pop(0) if self.messages else None


# ---- Camunda 7 driver: engine-rest ----

def c7_value(v):
    if isinstance(v, bool):
        return {"value": v, "type": "Boolean"}
    if isinstance(v, int):
        return {"value": v, "type": "Long"}
    if isinstance(v, float):
        return {"value": v, "type": "Double"}
    if v is None:
        return {"value": None, "type": "Null"}
    if isinstance(v, (dict, list)):
        return {"value": json.dumps(v), "type": "Json"}
    return {"value": v, "type": "String"}


def c7_vars(d: dict | None) -> dict:
    return {k: c7_value(v) for k, v in (d or {}).items()}


def substitute_delegates(xml: bytes) -> bytes:
    """A temporary copy for the run only: service and send tasks that name a delegate, class or expression become external tasks whose topic is that name,
    so a scenario can mock them without the application. Flow ids, element ids and conditions are untouched."""
    ns = dict(re.findall(rb'xmlns:?([A-Za-z0-9_]*)="([^"]+)"', xml))
    for prefix, uri in ns.items():
        ET.register_namespace(prefix.decode(), uri.decode())
    root = ET.fromstring(xml)
    cam = f"{{{CAMUNDA_NS}}}"
    for el in root.iter():
        if _local(el.tag) not in ("serviceTask", "sendTask") or el.get(cam + "type") is not None:
            continue
        for attr in ("delegateExpression", "class", "expression"):
            val = el.get(cam + attr)
            if val is None:
                continue
            m = re.fullmatch(r"\s*[$#]\{(.*)\}\s*", val)
            topic = (m.group(1) if m else val).strip()
            for a in ("delegateExpression", "class", "expression", "resultVariable"):
                if a != "resultVariable":
                    el.attrib.pop(cam + a, None)
            el.set(cam + "type", "external")
            el.set(cam + "topic", topic)
            break
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


class C7Driver:
    family = "c7"

    def __init__(self, http: Http, model_files: dict[str, bytes], substitute: bool):
        self.h, self.substitute = http, substitute
        self.files = model_files
        self.deployment_id = None
        self.defs: dict[str, str] = {}   # process key -> definition id
        self.worker = "orkest-scenario-" + uuid.uuid4().hex[:8]
        self.tree: dict[str, list[str]] = {}
        self.done_tasks: set[str] = set()

    def probe(self, wanted_version: str | None):
        try:
            v = self.h.call("GET", "/engine-rest/version")
        except RunError as e:
            raise NotRun(f"Camunda 7 Run does not answer at {self.h.base}/engine-rest ({e}). Start it through Studio (POST /api/agent/runtime/c7/start) or pass --start-runtime.") from None
        if not isinstance(v, dict) or "version" not in v:
            raise NotRun(f"{self.h.base}/engine-rest/version did not answer like Camunda 7 (another runtime may own the port).")
        if wanted_version and v["version"] != wanted_version:
            raise NotRun(f"Camunda 7 Run {v['version']} answers, but the project needs {wanted_version}; start the matching Run through Studio.")
        return v["version"]

    def deploy(self):
        files = []
        for name, content in self.files.items():
            if self.substitute and name.lower().endswith(".bpmn"):
                content = substitute_delegates(content)
            files.append(("data", Path(name).name, content))
        body, ctype = multipart({"deployment-name": "orkest-scenario-run", "deployment-source": "orkest-scenario-run", "enable-duplicate-filtering": "false"}, files)
        res = self.h.call("POST", "/engine-rest/deployment/create", raw=body, headers={"Content-Type": ctype})
        self.deployment_id = res["id"]
        for d in (res.get("deployedProcessDefinitions") or {}).values():
            self.defs[d["key"]] = d["id"]
        return res

    def start(self, process: str, variables: dict):
        if process not in self.defs:
            raise RunError(f"Camunda 7 did not deploy process '{process}' (deployed: {', '.join(self.defs) or 'none'}).")
        res = self.h.call("POST", f"/engine-rest/process-definition/{self.defs[process]}/start", {"variables": c7_vars(variables)})
        return res["id"]

    def instances(self, root: str) -> list[str]:
        try:
            rows = self.h.call("GET", f"/engine-rest/history/process-instance?rootProcessInstanceId={root}")
            ids = [r["id"] for r in rows] or [root]
        except RunError:
            ids = [root]
        return ids if root in ids else [root] + ids

    def drive(self, root: str, mocks: Mocks, log: list[str]) -> bool:
        acted = False
        ids = self.instances(root)
        tasks = self.h.call("GET", f"/engine-rest/task?processInstanceIdIn={','.join(ids)}") or []
        for t in tasks:
            if t["id"] in self.done_tasks:
                continue
            m = mocks.for_user_task(t["taskDefinitionKey"])
            if m is None:
                continue
            self.done_tasks.add(t["id"])
            self.h.call("POST", f"/engine-rest/task/{t['id']}/complete", {"variables": c7_vars(m.get("variables"))})
            log.append(f"completed user task {t['taskDefinitionKey']}")
            acted = True
        topics = mocks.job_topics()
        if topics:
            fetched = self.h.call("POST", "/engine-rest/external-task/fetchAndLock", {"workerId": self.worker, "maxTasks": 20, "usePriority": False, "topics": [{"topicName": t, "lockDuration": 60000} for t in topics]}) or []
            for ext in fetched:
                if ext.get("processInstanceId") not in ids:
                    self.h.call("POST", f"/engine-rest/external-task/{ext['id']}/unlock")
                    continue
                m = mocks.for_job("external", ext["topicName"]) or {}
                if m.get("bpmnError"):
                    e = m["bpmnError"]
                    self.h.call("POST", f"/engine-rest/external-task/{ext['id']}/bpmnError", {"workerId": self.worker, "errorCode": e.get("code", ""), "errorMessage": e.get("message", ""), "variables": c7_vars(m.get("variables"))})
                    log.append(f"external task {ext['topicName']} threw BPMN error {e.get('code')}")
                elif m.get("fail"):
                    self.h.call("POST", f"/engine-rest/external-task/{ext['id']}/failure", {"workerId": self.worker, "errorMessage": str(m["fail"]), "retries": 0, "retryTimeout": 0})
                    log.append(f"external task {ext['topicName']} failed")
                else:
                    self.h.call("POST", f"/engine-rest/external-task/{ext['id']}/complete", {"workerId": self.worker, "variables": c7_vars(m.get("variables"))})
                    log.append(f"completed external task {ext['topicName']}")
                acted = True
        return acted

    def message(self, root: str, msg: dict, log: list[str]) -> None:
        body = {"messageName": msg["name"], "processVariables": c7_vars(msg.get("variables"))}
        if msg.get("correlationKey"):
            body["businessKey"] = msg["correlationKey"]
        else:
            body["processInstanceId"] = root
        self.h.call("POST", "/engine-rest/message", body)
        log.append(f"published message {msg['name']}")

    def state(self, root: str) -> str:
        s = self.h.call("GET", f"/engine-rest/history/process-instance/{root}")["state"]
        return "active" if s == "ACTIVE" else "completed" if s == "COMPLETED" else "terminated"

    def incidents(self, root: str) -> list[str]:
        rows = self.h.call("GET", f"/engine-rest/incident?processInstanceIdIn={','.join(self.instances(root))}") or []
        return [f"{r.get('activityId')}: {r.get('incidentMessage') or r.get('incidentType')}" for r in rows]

    def executed(self, root: str) -> set[str]:
        out = set()
        for pid in self.instances(root):
            rows = self.h.call("GET", f"/engine-rest/history/activity-instance?processInstanceId={pid}&maxResults=2000") or []
            out.update(r["activityId"].split("#")[0] for r in rows)
        return out

    def variables(self, root: str) -> dict:
        rows = self.h.call("GET", f"/engine-rest/history/variable-instance?processInstanceId={root}&deserializeValues=false") or []
        return {r["name"]: r.get("value") for r in rows}

    def settle(self, root: str) -> None:
        pass

    def cleanup(self) -> dict:
        if not self.deployment_id:
            return {"deleted": True, "note": "nothing was deployed"}
        try:
            self.h.call("DELETE", f"/engine-rest/deployment/{self.deployment_id}?cascade=true&skipCustomListeners=true&skipIoMappings=true")
            return {"deleted": True, "note": f"deployment {self.deployment_id} deleted with its instances and history"}
        except RunError as e:
            return {"deleted": False, "note": f"deployment {self.deployment_id} could NOT be deleted: {e}"}


# ---- Camunda 8 driver: /v2 ----

class C8Driver:
    family = "c8"

    def __init__(self, http: Http, model_files: dict[str, bytes], allow_busy: bool):
        self.h, self.allow_busy = http, allow_busy
        self.files = model_files
        self.defs: dict[str, str] = {}
        self.resource_keys: list[str] = []
        self.started: list[str] = []
        self.done_tasks: set[str] = set()
        self.worker = "orkest-scenario-" + uuid.uuid4().hex[:8]

    def probe(self, wanted_version: str | None):
        try:
            t = self.h.call("GET", "/v2/topology")
        except RunError as e:
            raise NotRun(f"Camunda 8 Run does not answer at {self.h.base}/v2 ({e}). Start it through Studio (POST /api/agent/runtime/c8/start) or pass --start-runtime.") from None
        if not isinstance(t, dict) or "brokers" not in t:
            raise NotRun(f"{self.h.base}/v2/topology did not answer like Camunda 8 (another runtime may own the port).")
        version = str(t.get("gatewayVersion") or "")
        if wanted_version and version and not version.startswith(wanted_version + ".") and version != wanted_version:
            raise NotRun(f"Camunda 8 Run {version} answers, but the project needs {wanted_version}; start the matching Run through Studio.")
        if not self.allow_busy:
            busy = self.h.call("POST", "/v2/process-instances/search", {"filter": {"state": "ACTIVE"}, "page": {"limit": 1}})
            if (busy or {}).get("items"):
                raise NotRun("The local Camunda 8 cluster already has active process instances; the scenario run would share its job workers with them. Finish or cancel them, or pass --allow-busy.")
        return version

    def deploy(self):
        field = "resource" + "s"  # the multipart field name of the v2 API, not a project folder
        files = [(field, Path(n).name, c) for n, c in self.files.items()]
        body, ctype = multipart({}, files)
        res = self.h.call("POST", "/v2/deployments", raw=body, headers={"Content-Type": ctype})
        for d in res.get("deployments", []):
            pdef = d.get("processDefinition")
            if pdef:
                self.defs[pdef["processDefinitionId"]] = str(pdef["processDefinitionKey"])
                self.resource_keys.append(str(pdef["processDefinitionKey"]))
        return res

    def start(self, process: str, variables: dict):
        if process not in self.defs:
            raise RunError(f"Camunda 8 did not deploy process '{process}' (deployed: {', '.join(self.defs) or 'none'}).")
        res = self.h.call("POST", "/v2/process-instances", {"processDefinitionKey": self.defs[process], "variables": variables or {}})
        key = str(res["processInstanceKey"])
        self.started.append(key)
        return key

    def instances(self, root: str) -> list[str]:
        ids = [root]
        try:
            for item in (self.h.call("POST", "/v2/process-instances/search", {"filter": {"parentProcessInstanceKey": root}, "page": {"limit": 100}}) or {}).get("items", []):
                ids.append(str(item["processInstanceKey"]))
        except RunError:
            pass
        return ids

    def drive(self, root: str, mocks: Mocks, log: list[str]) -> bool:
        acted = False
        ids = set(self.instances(root))
        for pid in ids:
            res = self.h.call("POST", "/v2/user-tasks/search", {"filter": {"processInstanceKey": pid, "state": "CREATED"}, "page": {"limit": 100}}) or {}
            for t in res.get("items", []):
                if str(t["userTaskKey"]) in self.done_tasks:  # the search reads the secondary store, which still shows a task a moment after it was completed
                    continue
                m = mocks.for_user_task(t.get("elementId", ""))
                if m is None:
                    continue
                self.done_tasks.add(str(t["userTaskKey"]))
                self.h.call("POST", f"/v2/user-tasks/{t['userTaskKey']}/completion", {"variables": m.get("variables") or {}})
                log.append(f"completed user task {t.get('elementId')}")
                acted = True
        legacy = "io.camunda.zeebe:userTask"
        types = mocks.job_topics() + ([legacy] if mocks.user_tasks else [])
        for jtype in types:
            res = self.h.call("POST", "/v2/jobs/activation", {"type": jtype, "worker": self.worker, "timeout": 60000, "maxJobsToActivate": 20, "requestTimeout": 300}) or {}
            for job in res.get("jobs", []):
                key = job["jobKey"]
                if str(job.get("processInstanceKey")) not in ids:
                    self.h.call("POST", f"/v2/jobs/{key}/failure", {"retries": job.get("retries", 1), "errorMessage": "released by the Orkest scenario run", "retryBackOff": 0})
                    continue
                m = mocks.for_user_task(job.get("elementId", "")) if jtype == legacy else mocks.for_job("job", jtype)
                m = m if m is not None else {}
                if m.get("bpmnError"):
                    e = m["bpmnError"]
                    self.h.call("POST", f"/v2/jobs/{key}/error", {"errorCode": e.get("code", ""), "errorMessage": e.get("message", ""), "variables": m.get("variables") or {}})
                    log.append(f"job {jtype} threw BPMN error {e.get('code')}")
                elif m.get("fail"):
                    self.h.call("POST", f"/v2/jobs/{key}/failure", {"retries": 0, "errorMessage": str(m["fail"])})
                    log.append(f"job {jtype} failed")
                else:
                    self.h.call("POST", f"/v2/jobs/{key}/completion", {"variables": m.get("variables") or {}})
                    log.append(f"completed job {jtype}")
                acted = True
        return acted

    def message(self, root: str, msg: dict, log: list[str]) -> None:
        self.h.call("POST", "/v2/messages/publication", {"name": msg["name"], "correlationKey": str(msg.get("correlationKey", "")), "variables": msg.get("variables") or {}, "timeToLive": 60000})
        log.append(f"published message {msg['name']}")

    def state(self, root: str) -> str:
        """The instance is queried from the secondary store, which lags the engine by a moment: a 404 right after the start is retried."""
        for attempt in range(NOT_YET_VISIBLE_TRIES):
            try:
                s = self.h.call("GET", f"/v2/process-instances/{root}")["state"]
                return "active" if s == "ACTIVE" else "completed" if s == "COMPLETED" else "terminated"
            except RunError as e:
                if "HTTP 404" not in str(e) or attempt == NOT_YET_VISIBLE_TRIES - 1:
                    raise
                time.sleep(0.5)
        raise RunError("unreachable")

    def incidents(self, root: str) -> list[str]:
        out = []
        for pid in self.instances(root):
            res = self.h.call("POST", "/v2/incidents/search", {"filter": {"processInstanceKey": pid}, "page": {"limit": 50}}) or {}
            out += [f"{i.get('elementId')}: {i.get('errorMessage') or i.get('errorType')}" for i in res.get("items", []) if i.get("state", "ACTIVE") != "RESOLVED"]
        return out

    def executed(self, root: str) -> set[str]:
        out = set()
        for pid in self.instances(root):
            res = self.h.call("POST", "/v2/element-instances/search", {"filter": {"processInstanceKey": pid}, "page": {"limit": 1000}}) or {}
            out.update(i["elementId"] for i in res.get("items", []))
        return out

    def variables(self, root: str) -> dict:
        res = self.h.call("POST", "/v2/variables/search", {"filter": {"processInstanceKey": root}, "page": {"limit": 500}}) or {}
        items = res.get("items", [])  # local variables of inner scopes come back too: the value at the process instance wins
        out = {v["name"]: v.get("value") for v in items}
        out.update({v["name"]: v.get("value") for v in items if str(v.get("scopeKey", root)) == root})
        return out

    def settle(self, root: str) -> None:
        """Element instances are exported to the secondary store a moment after they happen: wait until the list stops growing."""
        last = -1
        for _ in range(15):
            n = len(self.executed(root))
            if n == last:
                return
            last = n
            time.sleep(0.3)

    def cleanup(self) -> dict:
        for key in self.started:
            try:
                if self.state(key) == "active":
                    self.h.call("POST", f"/v2/process-instances/{key}/cancellation", {})
            except RunError:
                pass
        deleted, failed = 0, []
        for key in self.resource_keys:
            try:
                self.h.call("POST", f"/v2/resources/{key}/deletion", {})
                deleted += 1
            except RunError as e:
                failed.append(str(e)[:160])
        if self.resource_keys and not failed:
            return {"deleted": True, "note": f"{deleted} process definition(s) deleted from the local cluster"}
        return {"deleted": False, "note": f"the deployed process definition(s) STAY in the local Camunda 8 cluster (instances were cancelled; delete call: {failed[0] if failed else 'nothing to delete'}); use a clean cluster before a real run if that matters"}


# ---- one scenario ----

def same_value(actual, expected) -> bool:
    if actual == expected:
        return True
    if isinstance(actual, str):
        try:
            return json.loads(actual) == expected
        except ValueError:
            return actual == str(expected)
    return False


def run_scenario(drv, model: Model, scenario: dict, default_timeout: int) -> dict:
    ex = scenario["execution"]
    t0 = time.time()
    res = {"scenarioId": scenario["scenarioId"], "status": "fail", "failures": [], "steps": []}
    timeout = int(ex.get("timeoutSeconds") or default_timeout)
    mocks = Mocks(ex.get("mocks") or {})
    expect = ex.get("expect") or {}
    want_state = expect.get("state", "completed")
    try:
        process = model.pick_process(ex.get("processId"))
        model.check_startable(process)
        root = drv.start(process, scenario.get("inputVariables") or {})
        idle, deadline = 0, time.time() + timeout
        state = "active"
        while time.time() < deadline:
            acted = drv.drive(root, mocks, res["steps"])
            if not acted and mocks.messages and idle >= 1:
                drv.message(root, mocks.next_message(), res["steps"])
                acted = True
            state = drv.state(root)
            if state != "active":
                break
            if drv.incidents(root) and want_state != "incident":
                break
            idle = 0 if acted else idle + 1
            if idle >= IDLE_POLLS and not mocks.messages:
                break
            time.sleep(POLL_SECONDS)
        else:
            res["failures"].append(f"timed out after {timeout}s with the instance still {state}")
        drv.settle(root)
        state = drv.state(root)
        incidents = drv.incidents(root)
        executed = drv.executed(root)
        flows = infer_flows(model, executed)
        res.update(finalState=state, incidents=incidents, executedElements=sorted(executed), inferredFlows=sorted(flows))
        if want_state == "incident":
            if not incidents:
                res["failures"].append("expected an incident but there was none")
        else:
            if incidents:
                res["failures"].append("incident: " + "; ".join(incidents[:3]))
            if want_state == "completed" and state != "completed":
                res["failures"].append(f"expected the instance to complete but it is {state}" + (f" (unanswered: {_pending_hint(drv, root, mocks)})" if state == "active" else ""))
            if want_state == "waiting" and state != "active":
                res["failures"].append(f"expected the instance to be waiting but it is {state}")
        unknown = [e for e in scenario.get("coveredBpmnElementIds", []) + scenario.get("coveredSequenceFlowIds", []) if e not in model.ids]
        if unknown:
            res["failures"].append("the scenario names ids that are not in the model: " + ", ".join(unknown))
        missing_el = [e for e in scenario.get("coveredBpmnElementIds", []) if e in model.ids and e not in executed]
        missing_fl = [f for f in scenario.get("coveredSequenceFlowIds", []) if f in model.ids and f not in flows]
        bad = [e for e in expect.get("notExecuted", []) if e in executed or e in flows]
        if missing_el:
            res["failures"].append("declared but not executed: " + ", ".join(missing_el))
        if missing_fl:
            res["failures"].append("declared flows not taken: " + ", ".join(missing_fl))
        if bad:
            res["failures"].append("must not run but did: " + ", ".join(bad))
        if expect.get("variables"):
            got = drv.variables(root)
            for k, v in expect["variables"].items():
                if k not in got:
                    res["failures"].append(f"variable {k} was never set")
                elif not same_value(got[k], v):
                    res["failures"].append(f"variable {k} is {got[k]!r}, expected {v!r}")
    except CannotRun as e:
        res["notRunReason"] = str(e)
    except RunError as e:
        res["failures"].append(str(e))
    res["status"] = "not-run" if res.get("notRunReason") else "fail" if res["failures"] else "pass"
    res["seconds"] = round(time.time() - t0, 1)
    return res


def _pending_hint(drv, root, mocks) -> str:
    try:
        if drv.family == "c7":
            rows = drv.h.call("GET", f"/engine-rest/task?processInstanceIdIn={','.join(drv.instances(root))}") or []
            return ", ".join(f"user task {t['taskDefinitionKey']}" for t in rows) or "waiting for a message, timer or unmocked external task"
        res = drv.h.call("POST", "/v2/user-tasks/search", {"filter": {"processInstanceKey": root, "state": "CREATED"}, "page": {"limit": 10}}) or {}
        return ", ".join(f"user task {t.get('elementId')}" for t in res.get("items", [])) or "waiting for an unmocked job, message or timer"
    except RunError:
        return "unknown"


# ---- project plumbing ----

def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def read_state(project: Path) -> dict:
    p = project / pp.STATE_DIR / "generation-state.json"
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise SystemExit(f"No readable generation state at {p}. Run engine.js init first.")


def model_dir(project: Path, engine: str) -> Path:
    return project.joinpath(*pp.C7_MODEL_ROOT) if engine in C7_ENGINES else project / pp.RESOURCES_DIR


def collect_models(folder: Path, every_file: bool) -> dict[str, bytes]:
    """The files engine.js saves as one model version: every file of the Camunda 8 resources folder, the .bpmn .dmn .form files for Camunda 7."""
    out = {}
    if folder.is_dir():
        for p in sorted(folder.rglob("*")):
            if p.is_file() and not p.is_symlink() and (every_file or p.suffix.lower() in MODEL_EXTS):
                out[p.relative_to(folder).as_posix()] = p.read_bytes()
    return out


def report_path(project: Path, slug: str) -> Path:
    return project / f"{slug}-scenario-run-report.json"


def _agent_header() -> dict:
    """The secret Studio gave this agent process (a variable of its environment) proves the call is the agent's own; without it Studio answers 401."""
    secret = os.environ.get("ORKEST_AGENT_SECRET")
    return {"X-Orkest-Agent": secret} if secret else {}


def studio_runtime(family: str, action: str, version: str | None, slug: str | None = None) -> dict:
    """Studio's runtime route. Returns the answer, plus alreadyRunning=True when a start finds the matching Run already up (that is ready, not an error).
    Any other refusal is reported with Studio's own sentence, not a bare HTTP code."""
    port = os.environ.get("STUDIO_PORT") or str(ports.port("studio"))
    origin = f"http://127.0.0.1:{port}"
    body = {"version": version} if version else {}
    if family == "c8" and slug:
        body["project"] = slug  # Studio then starts Camunda 8 with this project's connector secrets (it alone reads them)
    req = urllib.request.Request(f"{origin}/api/agent/runtime/{family}/{action}", data=json.dumps(body).encode(), method="POST", headers={"Origin": origin, "Content-Type": "application/json", **_agent_header()})
    try:
        with _OPENER.open(req, timeout=420) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            message = str(json.loads(e.read().decode("utf-8", "replace")).get("error") or "")
        except ValueError:
            message = ""
        if action == "start" and e.code == 409 and "already running" in message:  # the probe that follows checks that its version is the one wanted
            return {"alreadyRunning": True, "message": message}
        raise NotRun(f"Studio would not {action} the local Camunda Run ({message or 'HTTP ' + str(e.code)}).") from None
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise NotRun(f"Studio's runtime route did not answer ({e}); start Studio, or start the local Camunda Run yourself and run this again without --start-runtime.") from None


def execute(project: Path, base_url: str | None, only: list[str] | None, allow_busy: bool, start_runtime: bool, stop_runtime: bool, timeout: int, write: bool = True) -> tuple[int, dict]:
    state = read_state(project)
    engine, slug = state.get("engine"), state.get("projectSlug") or project.name
    report = {"schema": REPORT_SCHEMA, "engine": engine, "slug": slug, "ranAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "status": "not-run", "reason": "", "files": {}, "scenarios": [], "static": [], "cleanup": None}

    def finish(code: int) -> tuple[int, dict]:
        if write:
            report_path(project, slug).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        return code, report

    if engine not in C7_ENGINES | C8_ENGINES:
        report["reason"] = f"engine '{engine}' has no local Camunda Run scenario check (Camunda 7 and 8 builds only)"
        return finish(EXIT_NOT_RUN)
    family = "c7" if engine in C7_ENGINES else "c8"
    saved = collect_models(model_dir(project, engine), every_file=family == "c8")
    report["files"] = {f"{model_dir(project, engine).relative_to(project).as_posix()}/{n}": sha256_bytes(c) for n, c in saved.items()}
    files = {n: c for n, c in saved.items() if Path(n).suffix.lower() in MODEL_EXTS}
    if not files:
        report["reason"] = "the project has no model files yet"
        return finish(EXIT_NOT_RUN)
    bindings_file = project / pp.REQUIREMENTS_DIR / f"{slug}-design-bindings.json"
    try:
        scenarios = json.loads(bindings_file.read_text(encoding="utf-8")).get("testScenarios", [])
    except (OSError, ValueError):
        report["reason"] = f"{bindings_file} is missing or unreadable, so there are no scenarios"
        return finish(EXIT_NOT_RUN)
    runnable = [s for s in scenarios if isinstance(s.get("execution"), dict) and (not only or s["scenarioId"] in only)]
    report["static"] = [s["scenarioId"] for s in scenarios if not isinstance(s.get("execution"), dict)]
    if not runnable:
        report["reason"] = (f"no scenario has an execution block ({len(scenarios)} scenario(s) are checked statically only)" if scenarios else "the bindings hold no testScenarios")
        return finish(EXIT_NOT_RUN)
    version = state.get("engineVersion")
    started_here = False
    if start_runtime:
        started_here = not studio_runtime(family, "start", version, slug).get("alreadyRunning")
    url = base_url or ports.local_url("camundaRun", runtime=family)
    http = Http(url)
    model = Model(files)
    use_files = files
    drv = C7Driver(http, use_files, substitute=any((s["execution"].get("substituteDelegates") for s in runnable))) if family == "c7" else C8Driver(http, use_files, allow_busy)
    try:
        report["runtimeVersion"] = drv.probe(version if family == "c7" else (version if version else None))
        drv.deploy()
        for s in runnable:
            r = run_scenario(drv, model, s, timeout)
            report["scenarios"].append(r)
    except NotRun as e:
        report["reason"] = str(e)
        report["scenarios"] = []
        return finish(EXIT_NOT_RUN)
    except RunError as e:
        report["scenarios"].append({"scenarioId": "(deployment)", "status": "fail", "failures": [str(e)]})
    finally:
        report["cleanup"] = drv.cleanup()
        if stop_runtime and started_here:
            try:
                studio_runtime(family, "stop", version)
            except NotRun as e:
                report["cleanup"]["note"] += f"; the runtime could not be stopped: {e}"
        elif stop_runtime:
            report["cleanup"]["note"] += "; the Run was already running before this check, so it was left running"
    failed = [s for s in report["scenarios"] if s["status"] == "fail"]
    skipped = [s for s in report["scenarios"] if s["status"] == "not-run"]
    executed = len(report["scenarios"]) - len(skipped)
    extra = f"; {len(skipped)} could not be run" if skipped else ""
    if not executed:
        report["status"] = "not-run"
        report["reason"] = "no scenario could be run" + (f": {skipped[0]['notRunReason']}" if skipped else "")
        return finish(EXIT_NOT_RUN)
    report["status"] = "fail" if failed else "pass"
    report["reason"] = f"{len(failed)} of {executed} executed scenario(s) failed{extra}" if failed else f"{executed} scenario(s) executed and passed{extra}; {len(report['static'])} checked statically only"
    return finish(EXIT_FAIL if failed else EXIT_PASS)


def render(report: dict) -> str:
    lines = [f"=== Scenario run ({report.get('engine')}, local Camunda Run {report.get('runtimeVersion', 'not reached')}) ==="]
    if report["status"] == "not-run":
        lines.append(f"NOT RUN: {report['reason']}.")
        lines.append("Nothing was executed, so this is not a pass: say so when presenting the model.")
        return "\n".join(lines)
    for s in report["scenarios"]:
        lines.append(f"  [{s['status'].upper()}] {s['scenarioId']} ({s.get('seconds', '?')}s)")
        if s.get("notRunReason"):
            lines.append(f"      - {s['notRunReason']}")
        for f in s["failures"]:
            lines.append(f"      - {f}")
    if report["static"]:
        lines.append(f"  static only (no execution block): {', '.join(report['static'])}")
    if report.get("cleanup"):
        lines.append(f"  cleanup: {report['cleanup']['note']}")
    lines.append(f"{report['status'].upper()}: {report['reason']}.")
    return "\n".join(lines)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Run the testScenarios of a project against the local Camunda Run with mocked workers (Stage 2).")
    ap.add_argument("--project", required=True)
    ap.add_argument("--base-url", help="local runtime address; default: http://localhost:<camundaRun port>")
    ap.add_argument("--scenario", action="append", help="run only this scenarioId (repeatable)")
    ap.add_argument("--allow-busy", action="store_true", help="Camunda 8: run although the cluster has active instances")
    ap.add_argument("--start-runtime", action="store_true", help="start the local Run through Studio's runtime route first")
    ap.add_argument("--stop-runtime", action="store_true", help="stop the local Run through Studio's runtime route afterwards")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="seconds per scenario")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    try:
        code, report = execute(Path(a.project).resolve(), a.base_url, a.scenario, a.allow_busy, a.start_runtime, a.stop_runtime, a.timeout)
    except NotRun as e:
        print(f"NOT RUN: {e}")
        return EXIT_NOT_RUN
    print(json.dumps(report, indent=2) if a.json else render(report))
    return code


if __name__ == "__main__":
    sys.exit(main())
