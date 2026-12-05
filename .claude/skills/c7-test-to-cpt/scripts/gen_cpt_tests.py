#!/usr/bin/env python3
"""
gen_cpt_tests.py -- Stage 6: generate Camunda Process Test (CPT 8.9) scenario tests for projects/<slug>/app.

    python .claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py --project projects/<slug> [--scenarios <json>]... [--baseline <json>]

Writes app/src/test/java/<pkg>/<ProcessIdPascal>ScenarioTest.java: one @Test per scenario, a direct
process start with the scenario variables, the steps executed through the CPT API, then assertions:
the process instance is completed, the expected end events completed, every expected variable
present with an equal value.

Scenarios = bindings.testScenarios[] merged by scenarioId with every --scenarios file (later wins).
Expected end events: scenario.expectedEndEventIds, else baseline[scenarioId].endEvents.
Expected variables: scenario.expectedVariables, else baseline variables minus baselineIgnore;
baselineIgnoreValue variables are asserted present only (hasVariableNames).
Steps: complete-user-task, claim-user-task, publish-message, wait {seconds}, wait-time {duration, elementId?}.
The project's own @JobWorker beans run for real inside the CPT Spring context (nothing is mocked).

A process without any scenario gets a warning plus a bindings openItems entry (OI-cpt-<processId>).
End events that no scenario covers are printed; bindings scenarioWaivers[] {elementId, reason}
waives one (.claude/skills/migrate-pipeline/scripts/migration_check.py direction 9).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from lxml import etree
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
from c7c8.common import parse_safe

sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
from c7c8.common import Project, now_iso, q, read_json, write_json  # noqa: E402
from generate_app import java_comment, pascal  # noqa: E402


def jv(v) -> str:
    """Java expression for a JSON value (maps become vars(...), lists List.of(...))."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return f"{v}L" if abs(v) > 2**31 - 1 else str(v)
    if isinstance(v, float):
        return repr(v)
    if isinstance(v, dict):
        return "vars(" + ", ".join(f"{json.dumps(k)}, {jv(x)}" for k, x in v.items()) + ")"
    if isinstance(v, list):
        return "List.of(" + ", ".join(jv(x) for x in v) + ")"
    return json.dumps(str(v))


def method_name(scenario_id: str) -> str:
    p = pascal(scenario_id)
    return "scenario" + (p or "X")


def step_code(step: dict) -> str:
    act = step.get("action")
    if act == "complete-user-task":
        return f'context.completeUserTask(byElementId({jv(step["elementId"])}), {jv(step.get("variables") or {})});'
    if act == "claim-user-task":
        return f'claim(client, pi, {jv(step["elementId"])}, {jv(step["assignee"])});'
    if act == "publish-message":
        return (f'publish(client, {jv(step["messageName"])}, {jv(step.get("correlationKey", ""))}, '
                f'{jv(step.get("variables") or {})});')
    if act == "wait":
        return f'Thread.sleep({int(float(step.get("seconds", 2)) * 1000)}L);'
    if act == "wait-time":
        pre = f'assertThat(pi).hasActiveElements({jv(step["elementId"])});\n    ' if step.get("elementId") else ""
        return f'{pre}context.increaseTime(Duration.parse({jv(step["duration"])}));'
    raise SystemExit(f"ERROR: unsupported step action {act!r}")


def expectations(s: dict, baseline: dict) -> tuple[list, dict, list]:
    base = baseline.get(s["scenarioId"], {})
    ends = s.get("expectedEndEventIds") or base.get("endEvents") or []
    if "expectedVariables" in s:
        values = dict(s["expectedVariables"])
        presence = []
    else:
        ignore = set(s.get("baselineIgnore", []))
        keep = set(s.get("baselineIgnoreValue", []))
        values = {k: v for k, v in base.get("variables", {}).items() if k not in ignore and k not in keep}
        presence = [k for k in base.get("variables", {}) if k in keep and k not in ignore]
    return ends, values, presence


def test_method(s: dict, baseline: dict) -> str:
    ends, values, presence = expectations(s, baseline)
    lines = [f'  @Test\n  void {method_name(s["scenarioId"])}() throws Exception {{',
             f'    // scenario "{java_comment(s["scenarioId"])}"',
             f'    ProcessInstanceEvent pi = start({jv(s["processId"])}, {jv(s.get("variables") or {})});']
    lines += [f"    {step_code(st)}" for st in s.get("steps", [])]
    lines.append("    assertThat(pi).isCompleted();")
    if ends:
        lines.append(f"    assertThat(pi).hasCompletedElements({', '.join(jv(e) for e in ends)});")
    lines += [f"    assertThat(pi).hasVariable({jv(k)}, {jv(v)});" for k, v in values.items()]
    if presence:
        lines.append(f"    assertThat(pi).hasVariableNames({', '.join(jv(k) for k in presence)});")
    lines.append("  }")
    return "\n".join(lines)


def class_source(pkg: str, process_id: str, scenarios: list, baseline: dict, resources: list[str]) -> str:
    cls = pascal(process_id) + "ScenarioTest"
    deploy = ", ".join(json.dumps(f"camunda/{r}") for r in resources)
    tests = "\n\n".join(test_method(s, baseline) for s in scenarios)
    return f"""package {pkg};

import static io.camunda.process.test.api.CamundaAssert.assertThat;
import static io.camunda.process.test.api.assertions.UserTaskSelectors.byElementId;

import io.camunda.client.CamundaClient;
import io.camunda.client.api.response.ProcessInstanceEvent;
import io.camunda.process.test.api.CamundaAssert;
import io.camunda.process.test.api.CamundaProcessTestContext;
import io.camunda.process.test.api.CamundaSpringProcessTest;
import io.camunda.process.test.api.TestDeployment;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

/**
 * GENERATED by .claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py - regenerate instead of editing.
 * Real workers: the application's own @JobWorker beans run in this CPT Spring context; nothing is mocked.
 * Expected end events and variables come from the scenario or the C7 baseline.
 */
@SpringBootTest
@CamundaSpringProcessTest
@TestDeployment(resources = {{{deploy}}})
class {cls} {{

  @Autowired private CamundaClient client;
  @Autowired private CamundaProcessTestContext context;

  /** The default assertion timeout is 10 s; a scenario with a call activity, a user task and sequential multi-instance jobs needs more (found on a real run). */
  @BeforeEach
  void assertionTimeout() {{
    CamundaAssert.setAssertionTimeout(Duration.ofSeconds(60));
  }}

  private static Map<String, Object> vars(Object... kv) {{
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) {{
      m.put((String) kv[i], kv[i + 1]);
    }}
    return m;
  }}

  private ProcessInstanceEvent start(String processId, Map<String, Object> variables) {{
    return client.newCreateInstanceCommand().bpmnProcessId(processId).latestVersion().variables(variables).send().join();
  }}

  /** Messages are buffered (time to live) so publishing before the catch event is reached still correlates. */
  private static void publish(CamundaClient client, String name, String correlationKey, Map<String, Object> variables) {{
    client.newPublishMessageCommand().messageName(name).correlationKey(correlationKey)
        .timeToLive(Duration.ofMinutes(2)).variables(variables).send().join();
  }}

  /** CPT has no claim helper: search the task (retrying until indexed) and assign it. */
  private static void claim(CamundaClient client, ProcessInstanceEvent pi, String elementId, String assignee)
      throws InterruptedException {{
    long deadline = System.currentTimeMillis() + 30_000;
    while (true) {{
      var tasks = client.newUserTaskSearchRequest()
          .filter(f -> f.elementId(elementId).processInstanceKey(pi.getProcessInstanceKey())).send().join().items();
      if (!tasks.isEmpty()) {{
        client.newAssignUserTaskCommand(tasks.get(0).getUserTaskKey()).assignee(assignee).send().join();
        return;
      }}
      if (System.currentTimeMillis() > deadline) {{
        throw new IllegalStateException("user task " + elementId + " not found");
      }}
      Thread.sleep(500);
    }}
  }}

{tests}
}}
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--scenarios", action="append", default=[], help="scenario JSON list (repeatable, merged by scenarioId)")
    ap.add_argument("--baseline", help="{scenarioId: {endEvents, variables}} from .claude/skills/c7-test-to-cpt/scripts/c7_baseline.py")
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    b = read_json(project.bindings, "bindings")
    merged = {s["scenarioId"]: s for s in b.get("testScenarios", [])}
    for f in a.scenarios:
        for s in json.loads(Path(f).read_text(encoding="utf-8")):
            merged[s["scenarioId"]] = s
    baseline = json.loads(Path(a.baseline).read_text(encoding="utf-8")) if a.baseline else {}

    apps = sorted((project.app / "src" / "main" / "java").rglob("Application.java"))
    if not apps:
        print("ERROR: no Application.java in app/src/main/java (run generate_app.py)", file=sys.stderr)
        return 1
    pkg = re.search(r"^package\s+([\w.]+);", apps[0].read_text(encoding="utf-8"), re.M).group(1)
    resources = sorted(f.name for f in project.resources.iterdir() if f.suffix in (".bpmn", ".dmn", ".form"))

    procs: dict[str, set[str]] = {}
    for f in sorted(project.resources.glob("*.bpmn")):
        for p in parse_safe(f).getroot().iter(q("bpmn", "process")):
            if p.get("isExecutable", "true") != "false":
                procs[p.get("id")] = {e.get("id") for e in p.findall(q("bpmn", "endEvent"))}

    waived = {w.get("elementId") for w in b.get("scenarioWaivers", []) if str(w.get("reason", "")).strip()}
    out_dir = project.app / "src" / "test" / "java" / Path(*pkg.split("."))
    out_dir.mkdir(parents=True, exist_ok=True)
    by_process: dict[str, list] = {}
    for s in merged.values():
        by_process.setdefault(s["processId"], []).append(s)
    for pid, scenarios in by_process.items():
        if pid not in procs:
            print(f"WARNING: scenario(s) {[s['scenarioId'] for s in scenarios]} reference unknown process '{pid}'")
        (out_dir / f"{pascal(pid)}ScenarioTest.java").write_text(class_source(pkg, pid, scenarios, baseline, resources), encoding="utf-8")
        print(f"wrote {pascal(pid)}ScenarioTest.java: {len(scenarios)} scenario(s)")

    items = b.setdefault("openItems", [])
    for pid, ends in procs.items():
        scenarios = by_process.get(pid, [])
        if not scenarios:
            print(f"WARNING: process '{pid}' has no scenario: add one to bindings.testScenarios[] (inputs are process specific)")
            if not any(o.get("id") == f"OI-cpt-{pid}" for o in items):
                items.append({"id": f"OI-cpt-{pid}", "callSite": f"process {pid}",
                              "question": "no CPT scenario: add a testScenarios[] entry", "status": "open"})
            continue
        covered = {e for s in scenarios for e in expectations(s, baseline)[0]}
        uncovered = sorted(ends - covered - waived)
        if uncovered:
            print(f"WARNING: process '{pid}' end events not covered by any scenario: {uncovered} "
                  "(add a scenario or a bindings scenarioWaivers[] entry with a reason)")
    b["meta"]["lastModified"] = now_iso()
    write_json(project.bindings, b)
    return 0


if __name__ == "__main__":
    sys.exit(main())
