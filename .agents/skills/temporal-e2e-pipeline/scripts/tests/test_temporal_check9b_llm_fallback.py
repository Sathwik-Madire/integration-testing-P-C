"""Temporal check [9b] LLM fallback: the generated code fails over between providers, waits when all are spent, and never ends the workflow for it."""
import importlib.util
from pathlib import Path

import pytest

import graph_common as gc
from tfixtures import TEMPORAL, write_files

PROVIDERS = [{"provider": "openai", "model": "gpt-x", "secretName": "OPENAI_API_KEY"},
             {"provider": "groq", "model": "llama", "secretName": "GROQ_API_KEY", "baseUrl": "https://api.groq.com/openai/v1"}]
LLM = {"providers": PROVIDERS, "exhaustedWait": "PT15M", "maxWaitCycles": 0}

GOOD = {
    "src/config/providers.ts": "export const providers = [{ provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' }, { provider: 'groq', model: 'llama', secretName: 'GROQ_API_KEY' }];\n",
    "src/activities/llm.ts": """import { ApplicationFailure } from '@temporalio/activity';
export async function callLLMProvider(messages: unknown[], providerIdx: number) {
  throw ApplicationFailure.nonRetryable('quota', 'ProviderQuotaExhausted');
}
export async function sendProviderAlert(input: { waitedCycles: number }) {}
""",
    "src/workflows/agent.ts": """import { proxyActivities, sleep, continueAsNew } from '@temporalio/workflow';
const { callLLMProvider } = proxyActivities<any>({ startToCloseTimeout: '2m', retry: { nonRetryableErrorTypes: ['ProviderQuotaExhausted'] } });
export async function agent(state: { providerIdx: number }) { for (;;) { try { return await callLLMProvider([], state.providerIdx); } catch { state.providerIdx++; await sleep('15 minutes'); } } }
""",
}


@pytest.fixture(scope="module")
def tcheck():
    spec = importlib.util.spec_from_file_location("temporal_graph_check_9b", TEMPORAL / "graph_check.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(tcheck, tmp_path, files, llm=LLM, flag=True):
    write_files(tmp_path, files)
    report = gc.Report("demo")
    bindings = {"capabilityOverrides": {"has.aiAgentSubprocess": flag}, **({"llm": llm} if llm else {})}
    tcheck.check_9b(bindings, tcheck.Project(tmp_path), {"has.aiAgentSubprocess": flag}, report)
    return report.current


def errors(current):
    return [i["message"] for i in current["issues"] if i["level"] == "ERROR"]


def test_generated_code_passes(tcheck, tmp_path):
    assert errors(run(tcheck, tmp_path, GOOD)) == []


def test_not_agentic_adds_no_row_to_the_report(tcheck, tmp_path):
    write_files(tmp_path, {"src/a.ts": "export const a = 1;\n"})
    report = gc.Report("demo")
    tcheck.check_9b({}, tcheck.Project(tmp_path), {}, report)
    assert report.checks == []


def test_agentic_without_an_llm_block_is_only_a_warning(tcheck, tmp_path):
    current = run(tcheck, tmp_path, GOOD, llm=None)
    assert errors(current) == [] and any(i["level"] == "WARNING" for i in current["issues"])


@pytest.mark.parametrize("drop,expected", [
    ("ProviderQuotaExhausted", "ProviderQuotaExhausted"),
    ("sleep(", "durable sleep"),
    ("sendProviderAlert", "alert"),
    ("GROQ_API_KEY", "GROQ_API_KEY"),
])
def test_each_missing_piece_is_named(tcheck, tmp_path, drop, expected):
    files = {k: v.replace(drop, "xxx") for k, v in GOOD.items()}
    assert any(expected in m for m in errors(run(tcheck, tmp_path, files))), (drop, errors(run(tcheck, tmp_path, files)))


def test_a_key_value_in_the_source_is_an_error(tcheck, tmp_path):
    files = {**GOOD, "src/config/providers.ts": GOOD["src/config/providers.ts"] + "const apiKey = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';\n"}
    assert any("key" in m for m in errors(run(tcheck, tmp_path, files)))


def test_the_check_is_listed_in_the_header():
    assert "[9b]" in Path(TEMPORAL / "graph_check.py").read_text(encoding="utf-8")[:3000]
