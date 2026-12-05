"""Check [9b] LLM fallback: the generated provider chain really fails over, waits and never ends the instance on a model failure.
Each broken variant comes from llm_chain.build(flaws=...) and must raise the one error that names the rule it breaks."""
import pytest

import llm_chain
from camunda_check_support import messages

PROVIDERS = [
    {"provider": "openai", "model": "gpt-x", "secretName": "OPENAI_API_KEY"},
    {"provider": "groq", "model": "llama", "secretName": "GROQ_API_KEY", "baseUrl": "https://api.groq.com/openai/v1"},
]
LLM = {"providers": PROVIDERS, "exhaustedWait": "PT15M", "maxWaitCycles": 0}
FLAG = "has.aiAgentSubprocess"


@pytest.fixture
def check9b(gcheck, tmp_path):
    """check9b(xml, llm=LLM, flag=True) -> Report after check 9b ran on that BPMN."""
    def _run(xml, llm=LLM, flag=True):
        bpmn = tmp_path / "chain.bpmn"
        bpmn.write_text(xml, encoding="utf-8")
        report = gcheck.Report("demo")
        bindings = {"capabilityOverrides": {FLAG: flag}, **({"llm": llm} if llm is not None else {})}
        gcheck.check_9b_llm_fallback(bindings, [bpmn], {"meta": {"slug": "demo"}, "capabilityFlags": {}}, report)
        return report
    return _run


def chain(**kw):
    return llm_chain.build(PROVIDERS, **kw)


def test_the_generated_chain_passes(check9b):
    report = check9b(chain())
    assert report.errors == []


def test_the_chain_with_an_operator_step_passes(check9b):
    assert check9b(chain(max_wait_cycles=3), {**LLM, "maxWaitCycles": 3}).errors == []


def test_four_providers_pass(check9b):
    four = [{"provider": "groq", "model": "m", "secretName": f"K{i}", "baseUrl": "https://x.example/v1"} for i in range(4)]
    assert check9b(llm_chain.build(four), {**LLM, "providers": four}).errors == []


def test_a_non_agentic_workflow_is_not_checked(check9b):
    report = check9b("<bpmn:definitions xmlns:bpmn='http://www.omg.org/spec/BPMN/20100524/MODEL'/>", llm=None, flag=False)
    assert report.errors == []


def test_an_agentic_workflow_without_an_llm_block_is_only_a_warning(check9b):
    report = check9b(chain(), llm=None)
    assert report.errors == [] and any("bindings llm" in m for m in messages(report, "warnings"))


@pytest.mark.parametrize("flaw,expected", [
    ("missing_agent", "1 AI agent sub-process(es) but bindings llm.providers lists 2"),
    ("no_boundary", "Agent_0 has no FAILED_MODEL_CALL error boundary"),
    ("no_error_expression", "Agent_0 does not map FAILED_MODEL_CALL in its error expression"),
    ("literal_key", "Agent_0 does not read its key from {{secrets."),
    ("wrong_model", "Agent_0 uses model gpt-x-other, bindings say gpt-x"),
    ("no_timer", "no timer catch event"),
    ("no_alert", "no alert step"),
    ("alert_no_boundary", "alert step Task_Alert has no error boundary"),
    ("error_end", ") without trying another provider"),
    ("no_operator", "maxWaitCycles is 3 but there is no user task"),
])
def test_each_broken_chain_names_its_rule(check9b, flaw, expected):
    report = check9b(chain(max_wait_cycles=3, flaws={flaw}), {**LLM, "maxWaitCycles": 3})
    assert any(expected in m for m in messages(report)), (flaw, messages(report))


def test_two_agents_sharing_one_secret_are_an_error(check9b):
    same = [PROVIDERS[0], {**PROVIDERS[1], "secretName": "OPENAI_API_KEY"}]
    report = check9b(llm_chain.build(same), {**LLM, "providers": same})
    assert any("secret OPENAI_API_KEY is used by more than one" in m for m in messages(report))


def test_a_bindings_secret_no_agent_uses_is_an_error(check9b):
    other = [PROVIDERS[0], {**PROVIDERS[1], "secretName": "SOMETHING_ELSE"}]
    report = check9b(chain(), {**LLM, "providers": other})
    assert any("SOMETHING_ELSE" in m for m in messages(report))


def test_the_default_wait_must_be_written_into_the_process(check9b):
    report = check9b(chain(wait="PT5M"), {**LLM, "exhaustedWait": "PT15M"})
    assert any("PT15M" in m and "exhaustedWait" in m for m in messages(report))


def test_the_check_is_part_of_the_stage_8_run(gcheck):
    assert "9b" in gcheck.__doc__ or "[9b]" in gcheck.__doc__
