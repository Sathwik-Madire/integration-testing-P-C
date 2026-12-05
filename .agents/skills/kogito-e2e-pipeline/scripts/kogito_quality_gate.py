#!/usr/bin/env python3
"""
kogito_quality_gate.py  --  Quality Gate for Generated Kogito Projects

Validates a Kogito project under <project>/backend without needing the requirements graph:
  1. BPMN structure: the `kogito-bpmn` skill's checker (the single source of truth, invoked by path and not copied)
     runs on every model together, so process ids and user task node ids are checked across the project.
  2. Business-readable models: every task, gateway and intermediate event carries a name.
  3. Service task wiring: the class and public method each Java service task names exist.
  4. Custom tasks: every custom task has a registered work item handler.
  5. Runtime wiring: no 999-SNAPSHOT, Spring Boot main class not named Application, scan packages cover
     org.kie.kogito.** and every process package.
  6. Tests: test files exist and use the runtime's test annotation.
  7. Optional --build: `mvn -B clean package -DskipTests`, the real model check (run from Stage 4, once a pom exists).

Usage:
    python .claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py --project projects/<slug>
    python .claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py --project projects/<slug> --build
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kogito_project as kp  # noqa: E402

NAMED_TAGS = kp.ACTIVITY_TAGS | kp.GATEWAY_TAGS | {"intermediateCatchEvent", "intermediateThrowEvent"}
TEST_ANNOTATION = re.compile(r"@(?:QuarkusTest|SpringBootTest|Test)\b")
PROCESS_ID = re.compile(r"^[a-z][A-Za-z0-9]*$")


class Gate:
    def __init__(self, project: Path):
        self.project = project
        self.be = kp.Backend(project)
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.ran: list[str] = []
        self.skipped: list[tuple[str, str]] = []

    def error(self, code, msg):
        self.errors.append(f"ERROR {code}: {msg}")

    def warn(self, code, msg):
        self.warnings.append(f"WARN {code}: {msg}")

    def run_all_checks(self, build=False) -> int:
        print(f"Running Kogito Quality Gate on project: {self.project}...")
        if not self.be.exists:
            self.error("MISSING_BACKEND", f"No backend folder at {self.be.root}")
            self.skipped.append(("every check", "no backend folder"))
            return self.summary()
        if not self.be.bpmn:
            self.error("NO_BPMN", f"No .bpmn files found under {self.be.resources}")
            self.skipped.append(("BPMN structure, labels, service tasks, custom tasks", "no .bpmn file"))
        else:
            self.check_bpmn_structure()
            self.ran.append("BPMN structure (kogito-bpmn checker)")
            self.check_labels()
            self.check_service_tasks()
            self.check_custom_tasks()
            self.ran.append("labels, service task wiring, custom task handlers")
        self.check_runtime_wiring()
        self.ran.append("runtime wiring (SNAPSHOT version, process ids)")
        if self.be.pom is not None and kp.pom_runtime(self.be.pom) == "spring-boot":
            self.ran.append("Spring Boot main class and scan packages")
        else:
            self.skipped.append(("Spring Boot main class and scan packages", "the project is not on the Spring Boot runtime (or has no pom.xml)"))
        self.check_tests()
        self.ran.append("test files present")
        if build:
            self.run_build()
            self.ran.append("mvn -B clean package -DskipTests")
        else:
            self.skipped.append(("mvn build", "--build was not given"))
        return self.summary()

    # ---- checks
    def check_bpmn_structure(self):
        if not kp.BPMN_CHECKER.is_file():
            self.error("CHECKER_MISSING", f"The kogito-bpmn checker is not at {kp.BPMN_CHECKER}")
            return
        files = [str(b.path) for b in self.be.bpmn]
        res = subprocess.run([sys.executable, str(kp.BPMN_CHECKER), *files], capture_output=True, text=True)
        for line in res.stdout.splitlines():
            line = line.strip()
            if line.startswith("ERROR"):
                self.error("BPMN_STRUCTURE", line[len("ERROR"):].strip())
            elif line.startswith("WARNING"):
                self.warn("BPMN_STRUCTURE", line[len("WARNING"):].strip())
        if res.returncode and not any(e.startswith("ERROR BPMN_STRUCTURE") for e in self.errors):
            self.error("BPMN_STRUCTURE", f"the checker failed: {(res.stderr or res.stdout).strip()[:300]}")

    def check_labels(self):
        for b in self.be.valid_bpmn():
            for _, el in b.elements():
                if kp.local(el) in NAMED_TAGS and not (el.get("name") or "").strip():
                    self.warn("MISSING_LABEL", f"{kp.local(el)} '{el.get('id')}' in {b.rel} has no business name")

    def check_service_tasks(self):
        for b in self.be.valid_bpmn():
            for _, el in b.elements():
                if kp.local(el) != "serviceTask":
                    continue
                cls, op = el.get("{%s}serviceinterface" % kp.DROOLS, ""), el.get("{%s}serviceoperation" % kp.DROOLS, "")
                if not cls or not op:
                    self.error("SERVICE_TASK_WIRING", f"service task '{el.get('id')}' in {b.rel} names no Java class or operation")
                    continue
                source = self.be.find_class(cls)
                if source is None:
                    self.error("SERVICE_TASK_WIRING", f"service task '{el.get('id')}' calls {cls}, which is not under backend/src/main/java")
                elif not self.be.has_public_method(source[1], op):
                    self.error("SERVICE_TASK_WIRING", f"service task '{el.get('id')}' calls {cls}.{op}, which has no such public method")
                elif not kp.BEAN_ANNOTATIONS.search(source[1]):
                    self.warn("SERVICE_TASK_WIRING", f"{cls} carries no bean annotation (CDI or Spring); the engine cannot inject it")

    def check_custom_tasks(self):
        registered = self.be.handler_registrations()
        for b in self.be.valid_bpmn():
            for _, el in b.elements():
                name = el.get("{%s}taskName" % kp.DROOLS)
                if kp.local(el) == "task" and name and name not in registered:
                    self.error("UNREGISTERED_HANDLER", f"custom task '{el.get('id')}' ({name}) in {b.rel} has no registered work item handler "
                                                       "(a DefaultWorkItemHandlerConfig subclass calling register)")

    def check_runtime_wiring(self):
        be = self.be
        if be.pom is not None and "999-SNAPSHOT" in be.pom:
            self.error("SNAPSHOT_VERSION", "pom.xml uses 999-SNAPSHOT copied from the upstream examples; use the pinned release")
        packages = be.process_packages()
        for pid in sorted(packages):
            if not PROCESS_ID.match(pid):
                self.warn("PROCESS_ID", f"process id '{pid}' becomes the REST path; use lower camelCase letters and digits")
        if be.pom is None or kp.pom_runtime(be.pom) != "spring-boot":
            return
        apps = be.application_classes()
        if not apps:
            self.error("NO_APPLICATION_CLASS", "No @SpringBootApplication class found under backend/src/main/java")
        for path, name, annotation in apps:
            if name == "Application":
                self.error("APPLICATION_NAME", f"{be.rel(path)}: main class is named Application, which clashes with org.kie.kogito.app.Application")
            scanned = kp.scan_packages(annotation)
            if not kp.package_scanned("org.kie.kogito", scanned):
                self.error("SCAN_PACKAGES", f"{be.rel(path)}: scanBasePackages does not include org.kie.kogito.**")
            for pid, pkg in sorted(packages.items()):
                if pkg and not kp.package_scanned(pkg, scanned):
                    self.error("SCAN_PACKAGES", f"{be.rel(path)}: scanBasePackages does not cover package '{pkg}' of process '{pid}'")

    def check_tests(self):
        if not self.be.test_java:
            self.warn("NO_TESTS_FOUND", "No test files under backend/src/test/java. Every sequence flow needs a test (kogito-testing).")
        elif not any(TEST_ANNOTATION.search(t) for t in self.be.test_java.values()):
            self.warn("NO_TEST_ANNOTATION", "Test files contain no @Test, @QuarkusTest or @SpringBootTest.")

    def run_build(self):
        mvn = shutil.which("mvn")
        if mvn is None:
            self.error("MVN_MISSING", "mvn is not on PATH, so --build cannot run")
            return
        if self.be.pom is None:
            self.error("NO_POM", "backend/pom.xml not found; the build runs from Stage 4, after new-kogito-app scaffolds it")
            return
        print("Running mvn -B clean package -DskipTests ...")
        res = subprocess.run([mvn, "-B", "clean", "package", "-DskipTests"], cwd=self.be.root, capture_output=True, text=True)
        if res.returncode:
            tail = "\n".join((res.stdout + res.stderr).strip().splitlines()[-15:])
            self.error("BUILD_FAILED", f"mvn -B clean package -DskipTests exited {res.returncode}\n{tail}")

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
    parser = argparse.ArgumentParser(description="Kogito Quality Gate.")
    parser.add_argument("--project", required=True, help="Path to the generated project directory (projects/<slug>)")
    parser.add_argument("--build", action="store_true", help="Also run mvn -B clean package -DskipTests (needs backend/pom.xml)")
    args = parser.parse_args()
    return Gate(Path(args.project)).run_all_checks(args.build)


if __name__ == "__main__":
    sys.exit(main())
