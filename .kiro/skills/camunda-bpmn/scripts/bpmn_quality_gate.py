#!/usr/bin/env python3
"""Generic BPMN readability and decomposition gate for generated Camunda projects.

Validates real BPMN XML files under <project>/resources: it rejects Markdown masquerading as BPMN, overloaded overview
diagrams, implementation annotations in labels and broken embedded-subprocess/call-activity boundaries, and it runs the
BPMN lint (lint/run-lint.mjs) and the layout audit (bpmn-layout-audit.mjs) on every file.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402
from xml.etree import ElementTree as ET

sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
import governance_lint as lint  # noqa: E402  (runs the bpmnlint plugin that holds the 50 governance rules)

# These two governance rules are the same checks as the readability codes below (GATEWAY_QUESTION/UNLABELED_OUTCOME and
# CALL_PROPAGATION/CALL_MAPPING); the gate reports them once, under those codes. The audit report and graph_check still run them.
COVERED_BY_GATE_CODES = {"GOV-027", "GOV-038"}

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
BPMNDI = "http://www.omg.org/spec/BPMN/20100524/DI"
DC = "http://www.omg.org/spec/DD/20100524/DC"
ZEEBE = "http://camunda.org/schema/zeebe/1.0"
MODELER = "http://camunda.org/schema/modeler/1.0"
VERSIONS_FILE = _SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json"
LAYOUT_AUDIT = Path(__file__).resolve().parent / "bpmn-layout-audit.mjs"

ACTIVITY_TAGS = {
    "task", "userTask", "serviceTask", "scriptTask", "businessRuleTask",
    "manualTask", "sendTask", "receiveTask", "subProcess", "adHocSubProcess",
    "callActivity",
}
FLOW_NODE_TAGS = ACTIVITY_TAGS | {
    "startEvent", "endEvent", "intermediateCatchEvent", "intermediateThrowEvent",
    "boundaryEvent", "exclusiveGateway", "inclusiveGateway", "parallelGateway",
    "eventBasedGateway",
}
SPLIT_GATEWAYS = {"exclusiveGateway", "inclusiveGateway"}
TECHNICAL_LABEL_RE = re.compile(
    r"\((?:rest|api|http|smtp|jdbc|worker|connector|optional|required)\)", re.I
)


def local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def namespace(tag: str) -> str:
    return tag[1:].split("}", 1)[0] if tag.startswith("{") else ""


def child_elements(parent: ET.Element, names: set[str]) -> list[ET.Element]:
    return [child for child in list(parent) if namespace(child.tag) == BPMN and local(child.tag) in names]


class Gate:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.ran: list[str] = []
        self.skipped: list[tuple[str, str]] = []

    def report_checks(self) -> None:
        """Says which checks ran and which were skipped (and why), so a pass is never read as covering more than it did."""
        print("Checks that RAN: " + (", ".join(self.ran) or "none"))
        print("Checks SKIPPED : " + ("; ".join(f"{n} ({why})" for n, why in self.skipped) or "none"))

    def error(self, file: Path, code: str, message: str) -> None:
        self.errors.append(f"ERROR {code} [{file.name}]: {message}")

    def warn(self, file: Path, code: str, message: str) -> None:
        self.warnings.append(f"WARN {code} [{file.name}]: {message}")


def parse_bpmn(file: Path, gate: Gate) -> ET.Element | None:
    if file.suffix.lower() != ".bpmn":
        gate.error(file, "FILE_EXTENSION", "BPMN must use the .bpmn extension")
        return None
    text = file.read_text(encoding="utf-8-sig")
    if "```" in text or re.search(r"^\s*#{1,6}\s", text, re.M):
        gate.error(file, "MARKDOWN_CONTENT", "Markdown/fenced XML is not a deployable BPMN artifact")
        return None
    if not text.lstrip().startswith("<"):
        gate.error(file, "NOT_XML", "file does not begin with XML")
        return None
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        gate.error(file, "XML_PARSE", str(exc))
        return None
    if local(root.tag) != "definitions":
        gate.error(file, "ROOT_ELEMENT", "root element must be bpmn:definitions")
        return None
    return root


def process_map(files: list[Path], gate: Gate) -> dict[str, Path]:
    result: dict[str, Path] = {}
    for file in files:
        root = parse_bpmn(file, gate)
        if root is None:
            continue
        processes = [e for e in list(root) if local(e.tag) == "process"]
        executable = [p for p in processes if p.get("isExecutable") == "true"]
        if len(executable) != 1:
            gate.error(file, "EXECUTABLE_PROCESS", "file must contain exactly one executable bpmn:process")
            continue
        process = executable[0]
        process_id = process.get("id", "")
        if not process_id:
            gate.error(file, "PROCESS_ID", "executable process is missing id")
        elif file.stem != process_id:
            gate.error(file, "FILE_PROCESS_ID", f"filename must be {process_id}.bpmn")
        if process_id in result:
            gate.error(file, "DUPLICATE_PROCESS_ID", f"process id '{process_id}' also exists in {result[process_id]}")
        elif process_id:
            result[process_id] = file
    return result


def validate_labels(file: Path, process: ET.Element, gate: Gate) -> None:
    for element in process.iter():
        if namespace(element.tag) != BPMN:
            continue
        kind = local(element.tag)
        if kind in ACTIVITY_TAGS:
            label = (element.get("name") or "").strip()
            if not label:
                gate.error(file, "MISSING_LABEL", f"{element.get('id')} ({kind}) has no business-readable label")
                continue
            if len(label) > 40:
                gate.error(file, "LONG_LABEL", f"{element.get('id')} label exceeds 40 characters: '{label}'")
            if TECHNICAL_LABEL_RE.search(label):
                gate.error(file, "TECHNICAL_LABEL", f"remove implementation annotation from label '{label}'")

    outgoing_by_source: dict[str, list[ET.Element]] = {}
    for flow in process.iter(f"{{{BPMN}}}sequenceFlow"):
        outgoing_by_source.setdefault(flow.get("sourceRef", ""), []).append(flow)
    for gateway in process.iter():
        if namespace(gateway.tag) != BPMN:
            continue
        kind = local(gateway.tag)
        outgoing = outgoing_by_source.get(gateway.get("id", ""), [])
        if kind in SPLIT_GATEWAYS and len(outgoing) > 1:
            label = (gateway.get("name") or "").strip()
            if not label.endswith("?"):
                gate.error(file, "GATEWAY_QUESTION", f"split gateway {gateway.get('id')} must have a question-form label")
            for flow in outgoing:
                if not (flow.get("name") or "").strip():
                    gate.error(file, "UNLABELED_OUTCOME", f"gateway outcome {flow.get('id')} must be labeled")


def validate_subprocesses(file: Path, process: ET.Element, gate: Gate, process_ids: dict[str, Path]) -> None:
    for subprocess in process.iter(f"{{{BPMN}}}subProcess"):
        if subprocess.get("triggeredByEvent") == "true":
            continue
        if not child_elements(subprocess, {"startEvent"}):
            gate.error(file, "SUBPROCESS_START", f"embedded subprocess {subprocess.get('id')} needs an internal start event")
        if not child_elements(subprocess, {"endEvent"}):
            gate.error(file, "SUBPROCESS_END", f"embedded subprocess {subprocess.get('id')} needs an internal end event")

    for call in process.iter(f"{{{BPMN}}}callActivity"):
        called = call.find(f".//{{{ZEEBE}}}calledElement")
        called_id = called.get("processId") if called is not None else None
        if not called_id:
            gate.error(file, "CALL_TARGET", f"call activity {call.get('id')} has no zeebe:calledElement processId")
            continue
        if called_id not in process_ids:
            gate.error(file, "CALL_FILE", f"call activity {call.get('id')} requires resources/{called_id}.bpmn")
        if called.get("propagateAllChildVariables") != "false":
            gate.error(file, "CALL_PROPAGATION", f"call activity {call.get('id')} must set propagateAllChildVariables=false")
        if call.find(f".//{{{ZEEBE}}}ioMapping") is None:
            gate.error(file, "CALL_MAPPING", f"call activity {call.get('id')} needs explicit zeebe:ioMapping")


def validate_overview(file: Path, process: ET.Element, gate: Gate, max_activities: int, max_elements: int) -> None:
    activities = child_elements(process, ACTIVITY_TAGS)
    nodes = child_elements(process, FLOW_NODE_TAGS - {"boundaryEvent"})  # a boundary event sits on its task: it adds no box to the overview
    if len(activities) > max_activities:
        gate.error(
            file,
            "OVERVIEW_ACTIVITY_COUNT",
            f"top-level overview has {len(activities)} activities (limit {max_activities}); group cohesive single-parent phases into embedded subprocesses",
        )
    if len(nodes) > max_elements:
        gate.error(
            file,
            "OVERVIEW_ELEMENT_COUNT",
            f"top-level overview has {len(nodes)} flow nodes (limit {max_elements}); reduce visual complexity",
        )

def validate_di_aspect(file: Path, root: ET.Element, process: ET.Element, gate: Gate, max_ratio: float) -> None:
    direct_ids = {e.get("id") for e in child_elements(process, FLOW_NODE_TAGS) if e.get("id")}
    bounds: list[tuple[float, float, float, float]] = []
    for shape in root.iter(f"{{{BPMNDI}}}BPMNShape"):
        if shape.get("bpmnElement") not in direct_ids:
            continue
        box = shape.find(f"{{{DC}}}Bounds")
        if box is None:
            continue
        try:
            bounds.append(tuple(float(box.get(k, "0")) for k in ("x", "y", "width", "height")))
        except ValueError:
            gate.error(file, "DI_BOUNDS", f"invalid bounds for {shape.get('bpmnElement')}")
    if len(bounds) < 2:
        return
    min_x = min(x for x, _, _, _ in bounds)
    max_x = max(x + w for x, _, w, _ in bounds)
    min_y = min(y for _, y, _, _ in bounds)
    max_y = max(y + h for _, y, _, h in bounds)
    width, height = max_x - min_x, max_y - min_y
    if height > 0 and width / height > max_ratio and len(bounds) > 8:
        gate.error(file, "ULTRA_WIDE_LAYOUT", f"overview aspect ratio is {width / height:.1f}:1; use subprocesses and balanced branches (limit {max_ratio}:1)")


def validate_lint(files: list[Path], gate: Gate, rc: str | None = None, governance: bool = True) -> dict | None:
    """BPMN lint is required and covers the governance rules: the node runner applies bpmnlint:recommended, the camunda-compat rules
    and the 50 rules of the orkest plugin with the repo .bpmnlintrc. An error-level finding is a gate error, a warning prints as WARN;
    when the runner cannot run, the gate fails (like dmnlint in graph_check [6]). Returns the runner result."""
    try:
        result = lint.run_runner(files, rc)
    except lint.LintUnavailable as exc:
        for file in files:
            gate.error(file, "BPMN_LINT_UNAVAILABLE", f"BPMN lint could not run: {exc}")
        return None
    by_name = {f.name: f for f in files}
    for entry in result["files"]:
        file = by_name.get(Path(entry["file"]).name, Path(entry["file"]))
        if entry.get("parseError"):
            gate.error(file, "BPMN_LINT", f"BPMN could not be parsed: {entry['parseError']}")
        for f in entry["findings"]:
            parts = lint.split_governance(f["message"]) if f.get("govId") else None
            if parts:
                if not governance or parts[0] in COVERED_BY_GATE_CODES:
                    continue
                code, text = parts[0], f"{parts[1]} - {f['elementId']}: {parts[2]}. Fix: {parts[3]}"
            else:
                code, text = "BPMN_LINT", f"{f['rule']} - {f['elementId']}: {f['message']}"
            (gate.error if f["category"] == "error" else gate.warn)(file, code, text)
    return result


def expected_platform_version(project: Path) -> str | None:
    """The `templateEngineVersion` (e.g. 8.9.0) of the project's Camunda version row, from the engineVersion the generation state
    records (written only by .claude/skills/orkest-core/scripts/generation-state/engine.js). None when the state, the version or its row is unknown:
    the check is then skipped, never guessed."""
    try:
        version = json.loads((project / pp.STATE_DIR / "generation-state.json").read_text(encoding="utf-8")).get("engineVersion")
        rows = json.loads(VERSIONS_FILE.read_text(encoding="utf-8"))["versions"]
    except (OSError, ValueError, AttributeError, KeyError):
        return None
    return next((r.get("templateEngineVersion") for r in rows if r.get("id") == version), None) or None


def validate_platform_version(file: Path, root: ET.Element, gate: Gate, expected: str | None) -> None:
    """modeler:executionPlatformVersion must equal the project's templateEngineVersion, or Modeler and c8ctl pick templates and
    validation for another cluster version."""
    if not expected:
        return
    declared = root.get(f"{{{MODELER}}}executionPlatformVersion")
    if declared != expected:
        gate.error(file, "PLATFORM_VERSION", f"modeler:executionPlatformVersion is {declared or 'missing'}, the project's Camunda version needs {expected}")


def validate_layout(file: Path, gate: Gate) -> None:
    """Every ERROR of the layout audit is a gate error; its warnings (crossing lines) are counted in one warning. A run that
    printed no `Result:` line is a failed toolchain, never a pass."""
    if shutil.which("node") is None:
        gate.error(file, "LAYOUT_AUDIT_UNAVAILABLE", "node is not on PATH, so the layout audit could not run")
        return
    result = subprocess.run(["node", str(LAYOUT_AUDIT), str(file)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
    lines = result.stdout.splitlines()
    if not any(line.startswith("Result:") for line in lines):
        gate.error(file, "LAYOUT_AUDIT_UNAVAILABLE", f"the layout audit gave no verdict (exit {result.returncode}): {(result.stderr or result.stdout).strip()[:300]}")
        return
    for line in lines:
        if line.startswith("ERROR "):
            code, _, message = line[len("ERROR "):].partition(": ")
            gate.error(file, f"LAYOUT_{code}", message)
    warnings = sum(1 for line in lines if line.startswith("WARN "))
    if warnings:
        gate.warn(file, "LAYOUT_WARNINGS", f"{warnings} layout warning(s); list them with node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file>")


def validate_file(file: Path, process_ids: dict[str, Path], gate: Gate, args: argparse.Namespace) -> None:
    root = parse_bpmn(file, gate)
    if root is None:
        return
    validate_platform_version(file, root, gate, getattr(args, "expected_platform", None))
    validate_layout(file, gate)
    process = next((p for p in list(root) if local(p.tag) == "process" and p.get("isExecutable") == "true"), None)
    if process is None:
        return
    validate_labels(file, process, gate)
    validate_subprocesses(file, process, gate, process_ids)
    validate_overview(file, process, gate, args.max_overview_activities, args.max_overview_elements)
    validate_di_aspect(file, root, process, gate, args.max_aspect_ratio)


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate generated BPMN artifacts and overview readability")
    parser.add_argument("--project", required=True, help="Project directory containing resources/")
    parser.add_argument("--max-overview-activities", type=int, default=8)
    parser.add_argument("--max-overview-elements", type=int, default=14)
    parser.add_argument("--max-aspect-ratio", type=float, default=7.0)
    parser.add_argument("--config", help="lint rules file (default: the repo .bpmnlintrc, written from .claude/skills/camunda-agentic-ai-governance/scripts/governance-config.json by lint/sync-rc.mjs)")
    parser.add_argument("--governance-report", help="also write the deterministic governance report (the file graph_check [9] compares) to this path")
    parser.add_argument("--no-governance", action="store_true", help="leave the 50 governance rules out of the result (for tests of the other checks only)")
    args = parser.parse_args()
    args.expected_platform = expected_platform_version(Path(args.project))

    resources = Path(args.project) / pp.RESOURCES_DIR
    files = sorted(resources.rglob("*.bpmn")) if resources.exists() else []
    gate = Gate()
    if not files:
        gate.error(resources, "NO_BPMN", f"no .bpmn files found under {resources}")
    if files:
        gate.ran.append("structure, labels, subprocess and call-activity boundaries, overview size, layout aspect, layout audit")
    else:
        gate.skipped.append(("all model checks", "no .bpmn file to check"))
    ids = process_map(files, gate)
    for file in files:
        validate_file(file, ids, gate, args)
    if files and args.expected_platform:
        gate.ran.append("modeler:executionPlatformVersion")
    else:
        gate.skipped.append(("modeler:executionPlatformVersion", "no BPMN file" if not files else "the project's Camunda version or its row is unknown"))
    if files:
        result = validate_lint(files, gate, args.config, governance=not args.no_governance)
        if result is not None:
            gate.ran.append("bpmnlint recommended + camunda-compat" + ("" if args.no_governance else " + 50 governance rules"))
            if args.no_governance:
                gate.skipped.append(("governance rules GOV-001..050", "--no-governance was given"))
            if args.governance_report:
                Path(args.governance_report).write_text(json.dumps(lint.build_report(files, result), indent=2, sort_keys=True) + "\n", encoding="utf-8")
        else:
            gate.skipped.append(("bpmnlint", "the lint toolchain could not run (reported as an error above, so the gate fails)"))
    else:
        gate.skipped.append(("bpmnlint", "no .bpmn file to check"))
    for line in gate.errors + gate.warnings:
        print(line)
    gate.report_checks()
    summary = f"{len(gate.errors)} error(s), {len(gate.warnings)} warning(s)"
    if gate.errors:
        print(f"BPMN quality gate: FAILED ({summary})")
        sys.exit(1)
    print(f"BPMN quality gate: PASSED ({len(files)} file(s); {summary})")


if __name__ == "__main__":
    main()
