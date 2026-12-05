#!/usr/bin/env python3
"""Code gate for the generated/ported Camunda 8 app in <ws>/app.

    python .claude/skills/c7-delegate-to-worker/scripts/code_gate.py --project projects/<slug> [--skip-run]

Static checks are pure functions `check_*(app_src, bindings) -> list[str]` (violation messages, each
prefixed with its check name). Warnings (things that cannot be decided statically) are returned by
`warn_*` functions and never fail the gate.

Evidence design (a passing result is never written by hand):
  1. `mvn -q compile`, `mvn -q package -DskipTests` and the jar start-up are each run through
     `evidence.record` under the check ids `code_gate_compile`, `code_gate_package`, `code_gate_run`
     (the jar start-up is this script's internal `--run-jar` mode: it starts the jar on port migrationRun of configuration/ports.json,
     waits for the "Started" line and a "Starting job worker ... with type <t>" line for every job type
     in bindings.jobTypeBindings, kills the process tree by PID and exits 0/1 with the log tail on stderr).
  2. The aggregate verdict is the evidence for `code_gate`, recorded by `evidence.record` invoking this
     script's internal `--aggregate` mode: it runs all static checks AND requires the three step
     evidence files to exist, to have exitCode 0 and to be newer than app/src and app/pom.xml.
     The recorded exit code is therefore the real verdict of that invocation.
  3. `--skip-run` runs only the static checks, prints the verdict and exits with it, but records NO
     `code_gate` evidence (a run that skipped Maven/jar must never satisfy the READY gate).

Exit code 0 only when every check passes.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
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

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import ports  # noqa: E402
from c7c8 import evidence  # noqa: E402
from c7c8.common import Project, tools_home  # noqa: E402

RUN_PORT = ports.port("migrationRun")
RUN_TIMEOUT_S = 150
STEP_IDS = ("code_gate_compile", "code_gate_package", "code_gate_run")
WORKER_LINE = re.compile(r"Starting job worker: .* with type (\S+)")
STARTED_LINE = re.compile(r"\bStarted \w+ in [\d.]+ seconds")
BPMN_ERROR_ERR = ("bpmnError carries variables: the catching boundary event needs output mappings "
                  "(see fix_models.py map-error-variables)")


def _java_files(app_src: Path):
    return sorted(p for p in Path(app_src).rglob("*.java") if p.is_file())


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def _rel(path: Path, app_src: Path) -> str:
    return path.relative_to(app_src).as_posix()


def _lineno(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


# ---------------------------------------------------------------- static checks

def check_c7_imports(app_src: Path, bindings: dict) -> list[str]:
    allow = (bindings.get("codeGate") or {}).get("allowC7Imports") or []
    out: list[str] = []
    allowed: list[str] = []
    for i, entry in enumerate(allow):
        imp = entry.get("import") if isinstance(entry, dict) else None
        reason = entry.get("reason") if isinstance(entry, dict) else None
        if not isinstance(imp, str) or not imp.strip():
            out.append(f"c7-import: allowC7Imports[{i}] has no 'import'")
        elif not isinstance(reason, str) or not reason.strip():
            out.append(f"c7-import: allowC7Imports[{i}] '{imp}' has an empty reason, so it is not allow-listed")
        else:
            allowed.append(imp.strip())
    for f in _java_files(app_src):
        for m in re.finditer(r"^\s*import\s+(?:static\s+)?(org\.camunda\.bpm[\w.*]*)\s*;", _read(f), re.M):
            name = m.group(1)
            if not any(name == a or name.startswith(a.rstrip("*").rstrip(".") + ".") for a in allowed):
                out.append(f"c7-import: {_rel(f, app_src)}: forbidden import {name} (see classBindings dispositions)")
    return out


def check_zeebe_client(app_src: Path, bindings: dict) -> list[str]:
    files = [*_java_files(app_src), Path(app_src).parent / "pom.xml"]
    out = []
    for f in files:
        if f.is_file():
            for m in re.finditer(r"ZeebeClient|zeebe-client-java", _read(f)):
                out.append(f"zeebe-client: {_rel(f, app_src.parent) if f.name == 'pom.xml' else _rel(f, app_src)}: "
                           f"found {m.group(0)}")
                break
    return out


_MARKERS = re.compile(r"(?i:\bTODO\b|\bFIXME\b|stub worker|STUB for job type)|\bSTUB\b")


def check_todo_stub(app_src: Path, bindings: dict) -> list[str]:
    out = []
    for f in sorted(p for p in Path(app_src).rglob("*") if p.is_file() and p.suffix in (".java", ".xml", ".properties", ".yml", ".yaml")):
        for n, line in enumerate(_read(f).splitlines(), 1):
            m = _MARKERS.search(line)
            if m:
                out.append(f"todo-stub: {_rel(f, app_src)}:{n}: marker '{m.group(0)}'")
    return out


def check_jobworker_package(app_src: Path, bindings: dict) -> list[str]:
    out = []
    for f in _java_files(app_src):
        # an annotation, not a mention in a comment (the generated CPT test says "the application's own @JobWorker beans run here")
        code = re.sub(r"/\*.*?\*/|//[^\n]*", "", _read(f), flags=re.S)
        if re.search(r"@JobWorker(?![A-Za-z])", code) and "worker" not in f.relative_to(app_src).parts[:-1]:
            out.append(f"jobworker-package: {_rel(f, app_src)}: @JobWorker outside a worker/ package directory")
    return out


def check_variable_names(app_src: Path, bindings: dict) -> list[str]:
    out = []
    for f in _java_files(app_src):
        text = _read(f)
        for m in re.finditer(r"@Variable\b(?:\s*\(([^)]*)\))?", text):
            if not re.search(r"\bname\s*=\s*\"[^\"]+\"", m.group(1) or ""):
                out.append(f"variable-name: {_rel(f, app_src)}:{_lineno(text, m.start())}: "
                           "@Variable without explicit name = \"...\"")
    return out


def check_duplicate_job_types(app_src: Path, bindings: dict) -> list[str]:
    seen: dict[str, list[str]] = {}
    for f in _java_files(app_src):
        for m in re.finditer(r"@JobWorker\s*\(([^)]*)\)", _read(f)):
            t = re.search(r"\btype\s*=\s*\"([^\"]*)\"", m.group(1))
            if t:
                seen.setdefault(t.group(1), []).append(_rel(f, app_src))
    return [f"duplicate-job-type: '{t}' declared in {', '.join(files)}" for t, files in sorted(seen.items())
            if len(files) > 1]


def _constants(app_src: Path) -> dict[str, str]:
    consts: dict[str, str] = {}
    for f in _java_files(app_src):
        for m in re.finditer(r"\bString\s+(\w+)\s*=\s*\"([^\"]*)\"\s*;", _read(f)):
            consts[m.group(1)] = m.group(2)
    return consts


def _split_args(text: str, start: int) -> list[str] | None:
    """Top-level arguments of the call whose '(' is just before `start`; None when unbalanced."""
    depth, cur, args, i, quote = 1, [], [], start, None
    while i < len(text):
        c = text[i]
        if quote:
            cur.append(c)
            if c == "\\":
                cur.append(text[i + 1:i + 2])
                i += 1
            elif c == quote:
                quote = None
        elif c in "\"'":
            quote = c
            cur.append(c)
        elif c in "([{":
            depth += 1
            cur.append(c)
        elif c in ")]}":
            depth -= 1
            if depth == 0:
                args.append("".join(cur).strip())
                return args
            cur.append(c)
        elif c == "," and depth == 1:
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(c)
        i += 1
    return None


CATCH_ALL = "*"


def _bpmn_catchers(app_src: Path) -> dict[str, list[tuple[str, set[str]]]]:
    """errorCode (or CATCH_ALL for an error event without errorRef/errorCode) -> [(element id, zeebe:output
    targets)] for catching error events (boundary events and event-subprocess start events) in the packaged models."""
    from xml.etree import ElementTree as ET

    catchers: dict[str, list[tuple[str, set[str]]]] = {}
    for f in sorted(Path(app_src).rglob("*.bpmn")):
        try:
            root = ET.parse(f).getroot()
        except ET.ParseError:
            continue
        codes = {e.get("id"): e.get("errorCode") for e in root.iter() if e.tag.endswith("}error")}
        parent = {c: p for p in root.iter() for c in p}
        for ev in root.iter():
            if not ev.tag.endswith("}errorEventDefinition"):
                continue
            holder = parent.get(ev)
            if holder is None or not holder.tag.endswith(("}boundaryEvent", "}startEvent")):
                continue
            code = codes.get(ev.get("errorRef")) or CATCH_ALL
            targets = {e.get("target") for e in holder.iter() if e.tag.endswith("}output")}
            catchers.setdefault(code, []).append((holder.get("id", "?"), targets))
    return catchers


def _catchers_for(catchers: dict, code: str) -> list[tuple[str, set[str]]]:
    return catchers.get(code, []) + catchers.get(CATCH_ALL, [])


def _map_keys(expr: str) -> list[str] | None:
    """String-literal keys of a `Map.of(...)` / `Map.ofEntries(Map.entry(...))` / `Map.entry(...)` expression;
    None when the expression is not such a literal."""
    expr = expr.strip()
    m = re.fullmatch(r"(?:java\.util\.)?Map\s*\.\s*(of|ofEntries|entry)\s*\((.*)\)", expr, re.S)
    if not m:
        return None
    kind, text = m.group(1), m.group(2)
    args = _split_args(text + ")", 0) if text.strip() else []
    if args is None:
        return None
    if kind == "of":
        keys = args[0::2]
    elif kind == "entry":
        keys = args[:1]
    else:
        names: list[str] = []
        for a in args:
            sub = _map_keys(a)
            if sub is None or not re.match(r"(?:java\.util\.)?Map\s*\.\s*entry", a):
                return None
            names += sub
        return names
    out = []
    for k in keys:
        lit = re.fullmatch(r"\"([^\"]*)\"", k.strip())
        if not lit:
            return None
        out.append(lit.group(1))
    return out


def _bpmn_error_calls(app_src: Path):
    """Yield (relative file, line, code or None, raw first arg, variable keys or None) for 3-argument
    CamundaError.bpmnError calls (keys None = variables argument is not a Map literal)."""
    consts = _constants(app_src)
    for f in _java_files(app_src):
        text = _read(f)
        for m in re.finditer(r"CamundaError\s*\.\s*bpmnError\s*\(", text):
            args = _split_args(text, m.end())
            if not args or len(args) < 3:
                continue
            first = args[0]
            lit = re.fullmatch(r"\"([^\"]*)\"", first)
            code = lit.group(1) if lit else consts.get(first.split(".")[-1]) if re.fullmatch(r"[\w.]+", first) else None
            yield _rel(f, app_src), _lineno(text, m.start()), code, first, _map_keys(args[2])


def check_bpmn_error_variables(app_src: Path, bindings: dict) -> list[str]:
    catchers = _bpmn_catchers(app_src)
    out = []
    for rel, line, code, _raw, keys in _bpmn_error_calls(app_src):
        if code is None or not keys:
            continue
        for ev_id, targets in _catchers_for(catchers, code):
            missing = [k for k in keys if k not in targets]
            if missing:
                out.append(f"bpmn-error-variables: {rel}:{line}: {BPMN_ERROR_ERR} [errorCode {code}, "
                           f"event {ev_id}, missing output mapping for: {', '.join(missing)}]")
    return out


_OTHER_THROW_FORMS = (
    (re.compile(r"(?<![\w.])bpmnError\s*\("), 3, "static-imported bpmnError(...)"),
    (re.compile(r"\bnew\s+BpmnError\s*\("), 3, "new BpmnError(...)"),
    (re.compile(r"newThrowErrorCommand\s*\([^;]*?\.\s*variables\s*\("), 0, "newThrowErrorCommand(...).variables(...)"),
)


def warn_bpmn_error_variables(app_src: Path, bindings: dict) -> list[str]:
    catchers = _bpmn_catchers(app_src)
    out = []
    for rel, line, code, raw, keys in _bpmn_error_calls(app_src):
        if code is None:
            out.append(f"bpmn-error-variables: {rel}:{line}: error code '{raw}' is not a literal or "
                       "String constant; cannot check the catching event's output mappings")
        elif not _catchers_for(catchers, code):
            out.append(f"bpmn-error-variables: {rel}:{line}: no catching error event found for code {code}")
        if keys is None:
            out.append(f"bpmn-error-variables: {rel}:{line}: variables argument is not a Map.of(...)/Map.entry(...) "
                       "literal; cannot check which output mappings the catching event needs")
    for f in _java_files(app_src):
        text = _read(f)
        for rx, min_args, label in _OTHER_THROW_FORMS:
            for m in rx.finditer(text):
                if min_args and len(_split_args(text, m.end()) or []) < min_args:
                    continue
                out.append(f"bpmn-error-variables: {_rel(f, app_src)}:{_lineno(text, m.start())}: {label} throws "
                           "an error with variables; cannot check the catching event's output mappings")
    return out


CHECKS = (check_c7_imports, check_zeebe_client, check_todo_stub, check_jobworker_package,
          check_variable_names, check_duplicate_job_types, check_bpmn_error_variables)
WARNINGS = (warn_bpmn_error_variables,)


def run_static(app_src: Path, bindings: dict) -> tuple[list[str], list[str]]:
    violations = [v for check in CHECKS for v in check(app_src, bindings)]
    warnings = [w for warn in WARNINGS for w in warn(app_src, bindings)]
    return violations, warnings


# ---------------------------------------------------------------- jar start-up

def parse_run_log(log: str, job_types: list[str]) -> list[str]:
    """Problems found in an app start-up log (empty list = started and every job type registered)."""
    problems = []
    if not STARTED_LINE.search(log):
        problems.append("run: no 'Started <App> in N seconds' line in the log")
    registered = set(WORKER_LINE.findall(log))
    for t in job_types:
        if t not in registered:
            problems.append(f"run: job type '{t}' was not registered as a worker")
    return problems


def _kill_tree(pid: int) -> None:
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True)
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


def _find_jar(app: Path) -> Path | None:
    jars = sorted(j for j in (app / "target").glob("*.jar") if not j.name.endswith(".original"))
    return jars[0] if jars else None


def _job_types(bindings: dict) -> list[str]:
    return [b["jobType"] for b in bindings.get("jobTypeBindings", []) if isinstance(b, dict) and b.get("jobType")]


def run_jar(project: Project, bindings: dict) -> int:
    jar = _find_jar(project.app)
    if jar is None:
        print("run: no jar in app/target", file=sys.stderr)
        return 1
    log_path = project.app / "target" / "code-gate-run.log"
    with open(log_path, "wb") as log:
        proc = subprocess.Popen(["java", "-jar", str(jar), f"--server.port={RUN_PORT}"], cwd=project.app,
                                stdout=log, stderr=subprocess.STDOUT)
    types = _job_types(bindings)
    problems = ["run: timed out"]
    try:
        deadline = time.time() + RUN_TIMEOUT_S
        while time.time() < deadline and proc.poll() is None:
            text = log_path.read_text(encoding="utf-8", errors="replace")
            problems = parse_run_log(text, types)
            if not problems:
                break
            time.sleep(2)
        text = log_path.read_text(encoding="utf-8", errors="replace")
        problems = parse_run_log(text, types)
        if proc.poll() is not None:
            problems.append(f"run: process exited early with code {proc.returncode}")
    finally:
        _kill_tree(proc.pid)
    print("\n".join(text.splitlines()[-25:]), file=sys.stderr)
    for p in problems:
        print(p, file=sys.stderr)
    return 1 if problems else 0


# ---------------------------------------------------------------- orchestration

def find_mvn() -> str | None:
    env = os.environ.get("ORKEST_MVN")
    if env and Path(env).exists():
        return env
    found = shutil.which("mvn")
    if found:
        return found
    exe = "mvn.cmd" if os.name == "nt" else "mvn"
    for root in (tools_home(), *(b / ".tools" for b in Path(__file__).resolve().parents)):
        for c in sorted((root / "maven").glob("*/bin/" + exe)):
            return str(c)
    return None


def _newest_source(app: Path) -> float:
    # directories count too: deleting a file bumps its parent directory's mtime
    paths = [app / "src", *(app / "src").rglob("*"), app / "pom.xml"]
    return max((p.stat().st_mtime for p in paths if p.exists()), default=0.0)


def verify_steps(project: Project) -> list[str]:
    problems = []
    newest = _newest_source(project.app)
    for cid in STEP_IDS:
        path = project.root / ".camunda-migration" / "validation" / f"{cid}.json"
        try:
            ev = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            problems.append(f"{cid}: no evidence recorded")
            continue
        if ev.get("exitCode") != 0:
            problems.append(f"{cid}: failed with exit code {ev.get('exitCode')}")
        elif not isinstance(ev.get("finishedEpoch"), (int, float)) or ev["finishedEpoch"] < newest:
            problems.append(f"{cid}: evidence is older than app/src or pom.xml")
    return problems


def _load_bindings(project: Project) -> dict:
    try:
        data = json.loads(project.bindings.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _report(violations: list[str], warnings: list[str]) -> None:
    for w in warnings:
        print(f"WARNING {w}")
    for v in violations:
        print(f"FAIL {v}")


def main(argv: list[str] | None = None) -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--project", required=True)
    ap.add_argument("--skip-run", action="store_true", help="static checks only; records no code_gate evidence")
    ap.add_argument("--aggregate", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--run-jar", action="store_true", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    project = Project(Path(args.project))
    bindings = _load_bindings(project)

    if args.run_jar:
        return run_jar(project, bindings)

    violations, warnings = run_static(project.app / "src", bindings)
    if args.aggregate:
        violations += verify_steps(project)
    if args.aggregate or args.skip_run:
        _report(violations, warnings)
        print("code gate (static): " + ("FAIL" if violations else "PASS"))
        return 1 if violations else 0

    mvn = find_mvn()
    me = str(Path(__file__).resolve())
    steps = {
        "code_gate_compile": ([mvn, "-q", "compile"] if mvn else ["mvn-not-found"]),
        "code_gate_package": ([mvn, "-q", "package", "-DskipTests"] if mvn else ["mvn-not-found"]),
    }
    failed = False
    for cid, cmd in steps.items():
        ev = evidence.record(project, cid, cmd, cwd=project.app)
        print(f"{cid}: exit {ev['exitCode']}")
        failed = failed or ev["exitCode"] != 0
        if failed:
            break
    if not failed:
        ev = evidence.record(project, "code_gate_run", [sys.executable, me, "--project", str(project.root), "--run-jar"])
        print(f"code_gate_run: exit {ev['exitCode']}\n{ev['stderrTail'][-600:]}")
    final = evidence.record(project, "code_gate", [sys.executable, me, "--project", str(project.root), "--aggregate"])
    _report(violations, warnings)
    print("code gate: " + ("PASS" if final["exitCode"] == 0 else "FAIL"))
    return 0 if final["exitCode"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
