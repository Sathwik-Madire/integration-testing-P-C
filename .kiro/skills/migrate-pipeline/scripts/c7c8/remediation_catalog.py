"""Step templates for the remediation plan: what to do for each kind of not-converted or partly converted item.

A template is data, not code: the plan generator (.claude/skills/c7-remediation/scripts/remediation.py) fills `{name}` placeholders and writes the steps. Every command in
`verify` is run by the tool itself (allow-listed, no shell) and decides whether the step may be marked done.
`owner`: agent = the agent may do it; human = a person must (the agent stops). `decision`: a question only a person may answer.
`research`: a topic the agent must research (camunda-docs skill, web search, official migration docs) and record sources for BEFORE acting.
A category with no template becomes a research step: the agent never improvises a conversion.
Skills named in `skill` are the existing migration skills that own the how-to; this file only sequences and proves the work.
"""
from __future__ import annotations

from pathlib import Path

from .common import before as _before, since

# The migration scripts live in the skills that own them; a verify command names the one that owns its script.
_SKILLS_DIR = Path(__file__).resolve().parents[3]  # .claude/skills
_OWNER = {f.name: skill.name for skill in _SKILLS_DIR.iterdir() if skill.is_dir() and (skill.name.startswith(("c7-", "c8-")) or skill.name in ("migrate-pipeline", "juel-to-feel"))
          for f in (skill / "scripts").glob("*.py") if (skill / "scripts").is_dir()}


def P(command: str) -> str:
    """`python .claude/skills/<owner skill>/scripts/<script> <arguments>` for a migration script written as "<script> <arguments>"."""
    script = command.split()[0]
    return f"python .claude/skills/{_OWNER[script]}/scripts/{command}"
GATES = (P("migration_quality_gate.py --project {project} --lint"), P("migration_check.py --project {project} --no-evidence"))

# category -> template. Placeholders: {project} {slug} {what} {n}
CATEGORY_STEPS: dict[str, dict] = {
    "transaction-boundary": dict(
        title="Decide and implement the transaction/idempotency behaviour of {n} delegate(s)", skill="c7-delegate-to-worker", owner="agent", priority="P1", effort="1-3 pd per site",
        decision="C7 rolled work back together with the engine; C8 jobs commit separately and run at least once. For each affected delegate choose: retries plus incident, BPMN error, compensation, a worker-side transaction, or a manual step.",
        research=None, actions=["Open each delegate listed in Covers in `c7-source/`, trace its wait states and what a C7 exception rolled back (skill step 'Transaction and idempotency check').",
                                "Implement the decision the person recorded: idempotency key (`@JobKey` or business id) or check-before-write; add a unit test per outcome.",
                                "Record the verdict in `findingResolutions[]` (fixed or accepted-risk) and write the behaviour change in `MIGRATION_REPORT.md`."],
        verify=[P("code_gate.py --project {project}")]),
    "message-correlation": dict(
        title="Set the correlation key for {n} message(s)", skill="c7-bpmn-conversion", owner="agent", priority="P1", effort="0.25 pd each",
        decision="Which variable identifies the process instance when each message arrives? (C7 business key is not the C8 correlation key.) Search the C7 code for `correlateMessage` first.",
        research=None, actions=["Find the publisher in `c7-source/` (`correlateMessage`, `createMessageCorrelation`) and read the key it uses.",
                                "Apply with `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project {project} set-correlation --message <name> --key \"=<variable>\"` after the person confirms.",
                                "Make sure the C8 publisher (`newCorrelateMessageCommand`) sends the same key."],
        verify=GATES),
    "engine-api": dict(
        title="Replace {n} engine API call site(s) with CamundaClient or record why not", skill="c7-api-to-camundaclient", owner="agent", priority="P1", effort="0.25-1 pd per site",
        decision=None, research="CamundaClient command for the C7 call (use the api-mapping reference first; History, Management and Identity services have no 1:1 equivalent)",
        actions=["Apply the mapping table of `c7-api-to-camundaclient` per call site; end every command with `.send().join()`.",
                 "A call with no row: research the official API mapping, record sources; if none exists, add an open item and ask the person (feature may be dropped).",
                 "Add the eventual-consistency open item for every query read right after a write."],
        verify=[P("code_gate.py --project {project}")]),
    "eventual-consistency": dict(
        title="Handle eventually consistent reads at {n} query site(s)", skill="c7-api-to-camundaclient", owner="agent", priority="P2", effort="0.25 pd each", decision=None, research=None,
        actions=["Per query read right after a write: add retry/await using the client, or record that lag is accepted. Never add `Thread.sleep`."], verify=[P("code_gate.py --project {project}")]),
    "java-serialized-variable": dict(
        title="Convert {n} Java-serialized variable type(s) to JSON", skill="c7-delegate-to-worker", owner="agent", priority="P1", effort="0.5-2 pd per type", decision=None,
        research="JSON mapping for the variable type; the Data Migrator also skips instances holding Java-serialized, byte[] and File values",
        actions=["List every writer and reader of the variable in `c7-source/` and the ported workers.", "Replace the Java object by a JSON-compatible record or Map in the worker; keep variable names.", "Add a unit test for the (de)serialization."],
        verify=[P("code_gate.py --project {project}")]),
    "juel-method-call": dict(
        title="Resolve {n} JUEL expression(s) that call beans or methods", skill="juel-to-feel", owner="agent", priority="P1", effort="0.25-0.75 pd each",
        decision="Precompute the value in a worker, in an execution listener, or in a DMN decision? The expression cannot stay as it is.", research=None,
        actions=["Follow `.claude/skills/juel-to-feel/references/untranslatable.md` for each expression; evaluate every rewrite with `c8ctl feel evaluate ... --engine local`.", "Record the verdict per finding in `findingResolutions[]`."],
        verify=GATES),
    "juel-execution-access": dict(
        title="Resolve {n} JUEL expression(s) that access `execution` or `task`", skill="juel-to-feel", owner="agent", priority="P1", effort="0.25-0.75 pd each",
        decision="Which variable or worker output replaces the engine object access?", research=None,
        actions=["Rewrite to a plain variable (`=x`) or precompute it; evaluate with `c8ctl feel evaluate`; record the verdict."], verify=GATES),
    "script-to-worker": dict(
        title="Port {n} script task(s) to a worker or a FEEL script", skill="c7-delegate-to-worker", owner="agent", priority="P1", effort="0.5-1.5 pd each",
        decision="Does the script have side effects or engine access that a FEEL expression cannot reproduce?", research=None,
        actions=["Read the original script in the task header `c7Script`; if it is a pure expression use a FEEL `zeebe:script`, else implement the worker (case H of the skill).", "Unit test the outputs."],
        verify=[P("code_gate.py --project {project}")]),
    "execution-listener-unsupported": dict(
        title="Relocate {n} unsupported execution listener(s)", skill="c7-bpmn-conversion", owner="human", priority="P1", effort="0.5-1 pd each",
        decision="C8 has no `take` listener and no start listener on a start event. Move the logic to the enclosing scope or the first task?", research=None,
        actions=["Decide the new place for the logic with the process owner.", "Edit the model by hand with `references/editing-bpmn.md`, then implement the logic in the right worker."], verify=GATES),
    "execution-listener": dict(
        title="Check {n} execution listener worker(s)", skill="c7-delegate-to-worker", owner="agent", priority="P2", effort="0.25-1 pd each", decision=None, research=None,
        actions=["Each listener is now a job: confirm the worker exists, can return variables, and never throws a BPMN error."], verify=[P("code_gate.py --project {project}")]),
    "task-listener": dict(
        title="Check {n} task listener worker(s)", skill="c7-delegate-to-worker", owner="agent", priority="P2", effort="0.25-1 pd each", decision=None, research=None,
        actions=["Task listeners cannot return variables: use `autoComplete=false` and deny with a reason (skill step 3); move variables the C7 listener set into the completion payload."], verify=[P("code_gate.py --project {project}")]),
    "job-type-collision": dict(
        title="Implement a dispatcher worker for {n} shared job type(s)", skill="c7-delegate-to-worker", owner="agent", priority="P2", effort="0.5-1 pd each", decision=None, research=None,
        actions=["Follow `references/dispatcher-pattern.md`: ONE worker per job type that switches on a task header."], verify=[P("code_gate.py --project {project}")]),
    "dmn-hit-policy": dict(
        title="Choose the replacement for {n} unsupported DMN hit policy(ies)", skill="c7-dmn-conversion", owner="agent", priority="P1", effort="0.5-3 pd each",
        decision="PRIORITY and OUTPUT ORDER do not exist in C8: FIRST with rules sorted by priority, or COLLECT plus FEEL? Confirm the output order.", research=None,
        actions=["Apply the person's choice to the `.dmn`; keep decision ids and output names.", "Prove the results with a decision test (CPT) against the C7 expectations."], verify=GATES),
    "dmn-expression-language": dict(
        title="Rewrite {n} non-FEEL decision entr(ies) in FEEL", skill="c7-dmn-conversion", owner="agent", priority="P1", effort="0.1-0.5 pd each", decision=None, research="FEEL equivalent of the entry",
        actions=["Rewrite each entry with `juel-to-feel`; evaluate with `c8ctl feel evaluate`."], verify=GATES),
    "decision-result-mapping": dict(
        title="Check {n} reader(s) of changed decision result shapes", skill="c7-dmn-conversion", owner="agent", priority="P2", effort="0.1-0.5 pd each", decision=None, research=None,
        actions=["For each reader of a decision result (gateway, mapping, Java) compare with `references/result-shapes.md` and fix the access path."], verify=GATES),
    "form-embedded": dict(
        title="Decide and build the replacement for {n} embedded HTML form(s)", skill="c7-forms-migration", owner="human", priority="P1", effort="0.5-3 pd each",
        decision="Rebuild as a Camunda Form (data contract only) or keep as an external form served by an app?", research=None,
        actions=["Record the choice in `formBindings[]`; build the `.form` or set the external reference; get the person's acceptance.", "Run `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project {project} link`."],
        verify=[P("convert_forms.py --project {project} status"), P("migration_quality_gate.py --project {project}")]),
    "form-generated": dict(
        title="Review {n} generated form(s) with the person and accept them", skill="c7-forms-migration", owner="human", priority="P2", effort="0.25-0.75 pd each", decision=None, research=None,
        actions=["Check field types, required, min/max, enum values, defaults; fields marked `Review:` need a verdict.", "Set `accepted: true` only after the person confirmed; then run `convert_forms.py link`."],
        verify=[P("convert_forms.py --project {project} status")]),
    "form-expression": dict(
        title="Decide the form for {n} expression form key(s)", skill="c7-forms-migration", owner="human", priority="P2", effort="0.5 pd each",
        decision="Which form (generated, rebuilt or external) does each value of the expression stand for?", research=None, actions=["Record each decision in `formBindings[]` and link."],
        verify=[P("convert_forms.py --project {project} status")]),
    "call-activity-unsupported": dict(
        title="Replace {n} unsupported call-activity mapping(s)", skill="c7-bpmn-conversion", owner="agent", priority="P2", effort="0.5 pd each", decision=None,
        research="C8 call activity variable mapping for local/variableMappingClass cases",
        actions=["Replace the class or delegate mapping by explicit `zeebe:input`/`zeebe:output` mappings or a worker."], verify=GATES),
    "error-code-variable": dict(
        title="Map error variables for {n} error event(s)", skill="c7-delegate-to-worker", owner="agent", priority="P2", effort="0.25 pd each", decision=None, research=None,
        actions=["`python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project {project} map-error-variables --error <CODE> --vars a,b,c` after the person confirms the variable list; make the worker set them."],
        verify=GATES),
    "business-key": dict(
        title="Carry the business key as a variable or business id in {n} place(s)", skill="c7-api-to-camundaclient", owner="agent", priority="P1", effort="0.25-0.5 pd each",
        decision=f"Business id exists from {since('businessId')}; on {_before('businessId')} use a variable or tags. Which is wanted?", research=None,
        actions=["Pass the key explicitly (variable or `businessId`); fix readers (`execution.processBusinessKey`) and call-activity inheritance."], verify=GATES),
    "initiator": dict(title="Pass the process starter as a variable in {n} place(s)", skill="c7-bpmn-conversion", owner="agent", priority="P2", effort="0.25 pd each", decision=None, research=None,
                      actions=["Callers that start the process must pass the starter as a variable; update the starting code."], verify=GATES),
    "unsupported-element": dict(
        title="Redesign {n} element(s) that C8 does not support", skill="c7-bpmn-conversion", owner="human", priority="P1", effort="1-5 pd each",
        decision="Which redesign (exclusive/parallel structure, loop, multi-instance) reproduces the behaviour?", research="The official redesign guidance for the construct (docs: migrating-from-camunda-7 conceptual differences)",
        actions=["Agree the redesign with the process owner, apply it to the model, keep ids where possible.", "Re-run the quality gate."], verify=GATES),
    "cmmn": dict(title="Redesign {n} CMMN case(s) in BPMN", skill="c7-bpmn-conversion", owner="human", priority="P1", effort="days", decision="CMMN is not supported: how should each case be modelled in BPMN?",
                 research="Camunda guidance on replacing CMMN", actions=["Model the case as BPMN with the business owner; then convert through the pipeline."], verify=GATES),
    "incident-handler": dict(title="Decide the replacement for {n} custom incident handler(s)", skill="c7-api-to-camundaclient", owner="human", priority="P2", effort="1 pd each",
                             decision="C8 has no IncidentHandler: use incident notifications through Operate/alerting, an exporter, or drop it?", research="C8 incident notification options", actions=["Implement the chosen replacement."], verify=[P("code_gate.py --project {project}")]),
    "engine-plugin": dict(title="Decide the replacement for {n} engine plugin(s)", skill="c7-assessment", owner="human", priority="P2", effort="1-3 pd each",
                          decision="Engine plugins do not exist in C8: what must the plugin's behaviour become (exporter, interceptor, worker, nothing)?", research="C8 equivalents of engine plugins", actions=["Implement or retire each plugin; record the reason."], verify=[P("class_bindings.py --project {project} --sync")]),
    "converter-builtin": dict(
        title="Re-run the conversion with the OFFICIAL Diagram Converter", skill="c7-bpmn-conversion", owner="human", priority="P1", effort="0.25 pd",
        decision=None, research=None,
        actions=["A person downloads the converter once: `python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target <t> --confirm-download`.", "Re-run `python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project {project} --require-official --force` (ask before `--force`), then redo the Stage 2 resolutions that changed."],
        verify=[P("convert_models.py --project {project} --require-official --check")]),
    "data-migration-start-event": dict(
        title="Add a temporary None Start Event for {n} process(es) so the runtime migrator can handle them", skill="c7-data-migration", owner="human", priority="P1", effort="0.25 pd each",
        decision="Migrate these message/signal/timer-start processes now (temporary None Start Event, then revert) or drain them on C7?", research=None,
        actions=["Follow the documented workaround in `migrator-facts.md` (temporary None Start Event, migrate, revert) or choose drain-out."], verify=[P("data_migrate.py --project {project} dry-run")]),
}

# fixed-shape steps built from bindings, not findings
JOB_STUB = dict(
    title="Implement the business logic of worker `{what}`", skill="c7-delegate-to-worker", owner="agent", priority="P1", effort="0.25-1 pd",
    decision="Only if the C7 source of this job type is not in `c7-source/` (BPMN-only input): what must this task do? The agent must ask, never invent logic.",
    research=None,
    actions=["Find the C7 implementation in `c7-source/` using the binding's `c7Reference`; classify it (cases A-H of the skill) and port it to `service/` with a thin `@JobWorker` adapter.",
             "Run the transaction and idempotency check; write the unit test (outputs, each BPMN error, a transient failure, an absent optional input).",
             "Set the binding to `implemented` and remove the stub marker."],
    verify=[P("code_gate.py --project {project}"), P("dead_code.py --project {project}")])
CLASS_STEP = dict(
    title="Give C7 class `{what}` a disposition (port, retire or manual)", skill="c7-api-to-camundaclient", owner="agent", priority="P2", effort="0.25-1 pd", decision="Port it, retire it (with a reason) or leave it manual?", research=None,
    actions=["`python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project {project} --sync`, then `--set <fqcn> ported --target <path>` (or `retired`/`manual` with `--reason`)."],
    verify=[P("class_bindings.py --project {project} --sync")])
OPEN_ITEM = dict(
    title="Resolve open item {what}", skill="c7-assessment", owner="human", priority="P2", effort="0.25-1 pd", decision="{what_text}", research=None,
    actions=["Get the answer from the person, apply it to the models or code, set the item `resolved` in the bindings with the answer."],
    verify=[P("migration_query.py --inventory {inventory} --bindings {bindings} unresolved")])
GATE_STEP = dict(
    title="Make evidence check `{what}` pass", skill="migrate-pipeline", owner="agent", priority="P2", effort="0.25 pd", decision=None, research=None,
    actions=["Run `python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project {project}` and fix what it names with `fix-error`; stop after three failed rounds."],
    verify=[P("run_checks.py --project {project} --skip cpt,runtime")])
UNKNOWN = dict(
    title="Research how to convert `{what}` ({n} item(s)); no known procedure", skill="camunda-docs", owner="agent", priority="P2", effort="unknown", decision="After research: what should be done? Present the options with sources.",
    research="Official migration guidance for this construct (docs.camunda.io migrating-from-camunda-7, camunda-docs skill, web search); record the sources before acting",
    actions=["Research first (the step cannot start without recorded sources). Never apply a mapping from memory.", "Propose the conversion with sources, get the person's decision, apply, verify."], verify=GATES)
FINAL = dict(
    title="Regenerate the reports and confirm readiness", skill="c7-outcome-report", owner="agent", priority="P3", effort="0.1 pd", decision=None, research=None,
    actions=["Run the evidence checks, then `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project {project} generate`."],
    verify=[P("readiness.py --project {project}"), P("outcome_report.py --project {project} generate")])
