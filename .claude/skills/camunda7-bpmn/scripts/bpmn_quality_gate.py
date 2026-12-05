#!/usr/bin/env python3
"""
bpmn_quality_gate.py  --  Quality Gate for the BPMN of a generated Camunda 7 project

Validates the models under <project>/backend/src/main/resources without needing the requirements graph:
  1. Toolchain: `camunda-tool.mjs validate` (parse, complete diagram shapes, no overlapping shapes) and `lint` (control flow,
     Camunda-executable activities and events) on every .bpmn. ERROR findings fail; WARN findings print. A toolchain that cannot
     run (no node, no `npm install` in tools/camunda7, a run that gives no verdict) fails: nothing passes silently.
  2. Mandatory attributes (.claude/standards/camunda7-bpmn.md): the camunda namespace and never zeebe or activiti, isExecutable and
     camunda:historyTimeToLive on every executable process (or a default in the application configuration), file name equals process id.
  3. No stub left (camunda:property stub=true): Stage 4 builds each and removes the marker.
  4. Business-readable models: every task, gateway and intermediate event carries a name.

Usage:
    python .claude/skills/camunda7-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "camunda7-e2e-pipeline" / "scripts"))
import c7_project as cp  # noqa: E402

NAMED_TAGS = cp.ACTIVITY_TAGS | cp.GATEWAY_TAGS | {"intermediateCatchEvent", "intermediateThrowEvent"}
ACTIVITI_NS = "http://activiti.org/bpmn"
ZEEBE_NS = "http://camunda.org/schema/zeebe/1.0"


class Gate:
    def __init__(self, project: Path):
        self.project = project
        self.be = cp.Backend(project)
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.ran: list[str] = []
        self.skipped: list[tuple[str, str]] = []

    def error(self, code, msg):
        self.errors.append(f"ERROR {code}: {msg}")

    def warn(self, code, msg):
        self.warnings.append(f"WARN {code}: {msg}")

    def run_all_checks(self) -> int:
        print(f"Running Camunda 7 BPMN Quality Gate on project: {self.project}...")
        if not self.be.exists:
            self.error("MISSING_BACKEND", f"No backend folder at {self.be.root}")
            self.skipped.append(("every model check", "no backend folder"))
            return self.summary()
        if not self.be.bpmn:
            self.error("NO_BPMN", f"No .bpmn files found under {self.be.resources}")
            self.skipped.append(("every model check", "no .bpmn file"))
            return self.summary()
        for b in self.be.bpmn:
            if b.error:
                self.error("NOT_WELL_FORMED", f"{b.rel}: {b.error}")
        self.ran.append("well-formedness")
        self.check_toolchain()
        self.check_layout()
        self.check_attributes()
        self.ran.append("mandatory attributes (camunda namespace, isExecutable, historyTimeToLive, file name)")
        self.check_stubs_and_labels()
        self.ran.append("no stub left, business names")
        return self.summary()

    def check_toolchain(self):
        problem = cp.toolchain_problem()
        if problem:
            self.error("TOOLCHAIN", problem)
            self.skipped.append(("camunda-tool validate + lint", "toolchain unavailable (an error above, so the gate fails)"))
            return
        self.ran.append("camunda-tool validate (diagram shapes) + lint (control flow, executable activities)")
        for b in self.be.valid_bpmn():
            for command, code in (("validate", "MODEL_INVALID"), ("lint", "LINT")):
                errors, warnings, failure = cp.run_camunda_tool(command, b.path)
                if failure:
                    self.error("TOOLCHAIN", f"{b.rel}: {failure}")
                for e in errors:
                    self.error(code, f"{b.rel}: {e}")
                for w in warnings:
                    self.warn(code, f"{b.rel}: {w}")

    def check_layout(self):
        for b in self.be.valid_bpmn():
            errors, failure = cp.run_layout_audit(b.path)
            if failure:
                self.error("TOOLCHAIN", f"{b.rel}: {failure}")
            for e in errors:
                self.error("LAYOUT", f"{b.rel}: {e}")
        self.ran.append("layout audit (labels beside their lines, no overlapping or crossing lines, own exit per gateway flow)")

    def check_attributes(self):
        default_ttl = bool(re.search(r"(?:history-time-to-live|historyTimeToLive)\s*[:=]\s*\S+", self.be.config))
        for b in self.be.valid_bpmn():
            text = b.path.read_text(encoding="utf-8", errors="replace")
            if ACTIVITI_NS in text:
                self.error("LEGACY_NAMESPACE", f"{b.rel} uses the legacy Activiti namespace; use {cp.CAM}")
            if ZEEBE_NS in text or "Camunda Cloud" in text:
                self.error("CAMUNDA8_MODEL", f"{b.rel} carries Camunda 8 markup (zeebe namespace or executionPlatform 'Camunda Cloud')")
            for p in b.processes:
                pid = p.get("id", "")
                if p.get("isExecutable") != "true":
                    self.warn("NOT_EXECUTABLE", f"process '{pid}' in {b.rel} is not isExecutable=\"true\"")
                    continue
                if not cp.cam(p, "historyTimeToLive") and not default_ttl:
                    self.error("HISTORY_TTL", f"process '{pid}' in {b.rel} has no camunda:historyTimeToLive; the engine refuses the deployment")
                if Path(b.rel).stem != pid:
                    self.error("FILE_NAME", f"{b.rel}: the file name must equal the process id '{pid}'")

    def check_stubs_and_labels(self):
        for b in self.be.valid_bpmn():
            for _, el in b.elements():
                if cp.is_stub(el):
                    self.error("STUB_LEFT", f"'{el.get('id')}' in {b.rel} is still a stub; Stage 4 builds it and removes the marker")
                if cp.local(el) in NAMED_TAGS and not (el.get("name") or "").strip():
                    self.warn("MISSING_LABEL", f"{cp.local(el)} '{el.get('id')}' in {b.rel} has no business name")

    def summary(self) -> int:
        print("\n--- Quality Gate Summary ---")
        print("Checks that RAN: " + (", ".join(self.ran) or "none"))
        print("Checks SKIPPED : " + ("; ".join(f"{n} ({why})" for n, why in self.skipped) or "none"))
        if self.warnings:
            print(f"Warnings ({len(self.warnings)}):")
            for w in self.warnings:
                print(f"  {w}")
        if self.errors:
            print(f"Errors ({len(self.errors)}):")
            for e in self.errors:
                print(f"  {e}")
            print("\nRESULT: FAILED (Quality gate blocked)")
            return 1
        print("RESULT: PASSED (All checks clean)")
        return 0


def main():
    parser = argparse.ArgumentParser(description="Camunda 7 BPMN Quality Gate.")
    parser.add_argument("--project", required=True, help="Path to the generated project directory (projects/<slug>)")
    args = parser.parse_args()
    return Gate(Path(args.project)).run_all_checks()


if __name__ == "__main__":
    sys.exit(main())
