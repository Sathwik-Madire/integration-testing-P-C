"""How each Pega concept, and each Pega built-in rule that is not in an export, is carried into each target.

``CONCEPTS`` is the element mapping (what a Pega element becomes). ``BUILTINS`` covers platform rules: their code ships with Pega, never
with the application export, so each one is either rebuilt from the settings the application passes to it, or replaced by a stated
alternative. A built-in that is not listed becomes a stub worker and is reported for a person to implement.
"""

from __future__ import annotations

TARGETS = ("camunda7", "camunda8-8.9", "camunda8-8.10", "temporal", "java", "kogito")
FAMILY = {"camunda7": "camunda7", "camunda8-8.9": "camunda8", "camunda8-8.10": "camunda8", "temporal": "temporal", "java": "java",
          "kogito": "kogito"}
TITLES = {"camunda7": "Camunda 7.24", "camunda8-8.9": "Camunda 8.9", "camunda8-8.10": "Camunda 8.10", "temporal": "Temporal",
          "java": "Plain Java", "kogito": "Apache KIE Kogito"}


def _row(camunda7, camunda8, temporal, java, kogito) -> dict:
    return {"camunda7": camunda7, "camunda8": camunda8, "temporal": temporal, "java": java, "kogito": kogito}


_BPMN_USER = "userTask"
CONCEPTS: dict[str, tuple[str, dict]] = {
    "Case Type": ("Rebuild the lifecycle", _row("BPMN process definition", "BPMN process definition", "Workflow type", "Case class (state machine)", "BPMN process")),
    "Stage": ("Model business phases", _row("Embedded subprocess with a stage router", "Embedded subprocess with a stage router", "Stage method; the case loop routes between stages", "Stage method; the case loop routes between stages", "Embedded subprocess with a stage router")),
    "Process": ("Rebuild execution", _row("Call activity (parallel gateway for parallel processes)", "Call activity (parallel gateway for parallel processes)", "Method call; Async.function for parallel ones", "Method call", "Embedded subprocess")),
    "Flow": ("Convert transitions", _row("BPMN process", "BPMN process", "Generated flow class", "Generated flow class", "Embedded subprocess")),
    "Assignment": ("Configure task assignment", _row(_BPMN_USER, "Camunda user task (zeebe:userTask)", "Signal that completes a pending task; query lists tasks", "Pending task completed through the case API", "User task")),
    "Work Queue": ("Configure task authorization", _row("candidateGroups", "assignmentDefinition candidateGroups", "Task candidate group field", "Task candidate group field", "GroupId")),
    "Operator": ("Map users and groups", _row("assignee (Identity user)", "assignmentDefinition assignee", "Task assignee field", "Task assignee field", "ActorId")),
    "Property": ("Map data fields", _row("Process variable", "Process variable", "Case data map", "Case data map", "Process variable")),
    "Data Object": ("Rebuild data structure", _row("Java record + variables", "Java record + variables", "Java record", "Java record", "Java record + variables")),
    "Decision Table": ("Recreate decision logic", _row("DMN decision table", "DMN decision table", "DMN file + activity stub", "DMN file + service stub", "DMN decision table")),
    "When Rule": ("Translate conditions", _row("JUEL gateway condition", "FEEL gateway condition", "Java condition", "Java condition", "Java gateway condition")),
    "Activity": ("Reimplement automation", _row("Service task with JavaDelegate stub", "Service task with job worker stub", "Activity stub", "Service interface stub", "Service task with Java bean stub")),
    "Connector": ("Reconfigure integrations", _row("JavaDelegate HTTP client stub", "Job worker HTTP client stub", "Activity HTTP client stub", "HTTP client stub", "Java bean HTTP client stub")),
    "UI View": ("Rebuild interface", _row("Camunda Forms + UI preview", "Camunda Forms + UI preview", "Form JSON + UI preview", "Form JSON + UI preview", "Form JSON + UI preview")),
    "SLA": ("Rebuild deadlines", _row("Timer events", "Timer events", "Workflow timers", "Scheduled executor timers", "Timer events")),
    "Notification": ("Rebuild notifications", _row("Service task (mail delegate stub)", "Send job worker stub", "Notification activity stub", "Notification service stub", "Service task stub")),
    "Stage Chevron": ("Show progress", _row("UI preview chevron from the stage list", "UI preview chevron from the stage list", "UI preview chevron; query returns the current stage", "UI preview chevron", "UI preview chevron")),
}

BUILTINS: dict[str, dict] = {
    "Create": {
        "meaning": "The standard form shown when a case is created.", "handled": "synthesized",
        "approach": "A start form is built from the case type's data properties; review which fields creation really needs.",
        **_row("Start form (Camunda Forms)", "Start form (Camunda Forms)", "Workflow start arguments", "Case constructor arguments", "Process input variables")},
    "pxApproval": {
        "meaning": "Approve/reject step.", "handled": "rebuilt",
        "approach": "Rebuilt from the step's own settings: approver queue or user, screen, and what approve and reject do.",
        **_row("userTask + exclusive gateway", "userTask + exclusive gateway", "Pending task with a decision + if", "Pending task with a decision + if", "User task + gateway")},
    "pxChangeToSpecifiedStage": {
        "meaning": "Jump to a named stage.", "handled": "rebuilt", "approach": "Sets the next stage; the stage router moves the case there.",
        **_row("Variable + stage router gateway", "Variable + stage router gateway", "Returns the target stage", "Returns the target stage", "Variable + stage router gateway")},
    "pxChangeToPreviousStage": {
        "meaning": "Return to the previously visited stage.", "handled": "rebuilt", "approach": "The case remembers the previous stage and routes back to it.",
        **_row("Variable + stage router gateway", "Variable + stage router gateway", "Returns the previous stage", "Returns the previous stage", "Variable + stage router gateway")},
    "pxChangeToNextStage": {
        "meaning": "Move to the next stage.", "handled": "rebuilt", "approach": "Ends the current stage; the router moves to its successor.",
        **_row("Stage router gateway", "Stage router gateway", "Returns the next stage", "Returns the next stage", "Stage router gateway")},
    "pyStandardReject": {
        "meaning": "Standard reject action.", "handled": "synthesized", "approach": "A reject form with a comment field; confirm the resulting status.",
        **_row("Form with reject outcome", "Form with reject outcome", "Task outcome", "Task outcome", "Task outcome")},
    "pyStandardApprove": {
        "meaning": "Standard approve action.", "handled": "synthesized", "approach": "An approve form with a comment field.",
        **_row("Form with approve outcome", "Form with approve outcome", "Task outcome", "Task outcome", "Task outcome")},
    "pxConnectToGenerativeAI": {
        "meaning": "Call a generative AI connector.", "handled": "stub",
        "approach": "A worker stub named after the connector; implement it with your AI provider. The prompt stays in the exported rule XML.",
        **_row("JavaDelegate stub (or AI connector)", "Job worker stub (or Camunda AI Agent connector)", "Activity stub", "Service stub", "Java bean stub")},
}

PLATFORM_FALLBACK = {
    "meaning": "A Pega platform rule whose code is not part of any application export.", "handled": "stub",
    "approach": "A stub with the step's name and settings; a developer implements it.",
    **_row("JavaDelegate stub", "Job worker stub", "Activity stub", "Service stub", "Java bean stub"),
}


def builtin(name: str) -> dict:
    return BUILTINS.get(name, PLATFORM_FALLBACK)
