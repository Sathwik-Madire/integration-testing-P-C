---
name: temporal-ai-agents
license: Proprietary
description: "Builds durable AI agents on Temporal: LLM loops, tool-calling activities, human approval via signals, context management. Use when a Temporal workflow needs an AI agent, LLM tool loop or multi-agent orchestration. Not for plain activities (use temporal-activity)."
argument-hint: "[AI agent architecture or tool requirements]"
---

# Temporal Durable AI Agents

Temporal provides the ideal execution platform for LLM-powered AI agents. By running agent reasoning loops as Workflows and tool calls as Activities, agent runs survive network disconnects, rate limits, server crashes, and multi-day human approval delays.

---

## Provider chosen by the person (pipeline runs)

When `engine.js status --json` holds `agentic.enabled: true`, the person already chose `provider`, `model` and `secretName` (and `baseUrl` for an OpenAI-compatible provider; see `.claude/skills/orkest-core/scripts/llm-providers.json`). Use exactly those and never ask again. The LLM call lives in an Activity that reads the key from the environment variable named `secretName` (never in workflow code, never in a file or the history, never a literal). Take the model and base URL from configuration, not from constants spread through the code.

## Architecture of a Temporal AI Agent

```
  User Prompt / Trigger
           │
           ▼
┌─────────────────────────────────────────────────────────────┐
│                 Temporal Agent Workflow                     │
│                                                             │
│   1. Maintain conversation context & scratchpad in memory   │
│   2. Call LLM Reasoning Activity (with retries & timeouts)  │
│   3. Did the LLM decide to invoke a tool?                  │
│       ├── YES ──► Is tool sensitive (e.g. payment, write)?  │
│       │             ├── YES ──► Pause for Human Signal      │
│       │             └── NO  ──► Execute Tool Activity       │
│       │                           │                         │
│       │                           ▼                         │
│       │                 Append result & loop                │
│       └── NO  ──► Return Final Response to Caller           │
└─────────────────────────────────────────────────────────────┘
```

---

## 1. Durable Agent Loop Implementation (TypeScript)

```typescript
import { proxyActivities, defineSignal, defineQuery, setHandler, condition } from '@temporalio/workflow';
import type * as activities from '../activities';

// The LLM call retries on rate limits for up to scheduleToCloseTimeout (no fixed attempt count: a 429 is not a reason to give up).
// Quota and key failures are non-retryable and are handled by the provider failover in section 3.
const { callLLM, executeDatabaseQuery, sendEmailNotification } = proxyActivities<typeof activities>({
  startToCloseTimeout: '2m',
  scheduleToCloseTimeout: '10m',
  retry: { initialInterval: '5s', backoffCoefficient: 2, maximumInterval: '1m', nonRetryableErrorTypes: ['ProviderQuotaExhausted', 'ProviderKeyRejected'] }
});

export const humanApprovalSignal = defineSignal<[boolean]>('humanApproval');
export const getAgentStateQuery = defineQuery<any>('getAgentState');

export async function durableAiAgentWorkflow(goal: string): Promise<string> {
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: 'You are an autonomous agent capable of calling tools to achieve the user goal.' },
    { role: 'user', content: goal }
  ];

  let approvalGranted = false;
  setHandler(humanApprovalSignal, (approved) => { approvalGranted = approved; });
  setHandler(getAgentStateQuery, () => ({ messages, pendingApproval: !approvalGranted }));

  for (let turn = 0; turn < 15; turn++) {
    // 1. Ask LLM for next thought and tool action
    const response = await callLLM(messages);
    messages.push({ role: 'assistant', content: response.text });

    if (response.isDone) {
      return response.finalAnswer;
    }

    // 2. Human-in-the-Loop for high-stakes tool actions
    if (response.toolName === 'executePayment') {
      approvalGranted = false;
      // Wait up to 48 hours for human approval signal
      const received = await condition(() => approvalGranted, '48 hours');
      if (!received || !approvalGranted) {
        messages.push({ role: 'system', content: 'Tool execution rejected by human operator.' });
        continue;
      }
    }

    // 3. Execute tool via Activity
    const toolResult = await executeDatabaseQuery(response.toolArgs);
    messages.push({ role: 'tool', content: JSON.stringify(toolResult) });
  }

  return 'Agent reached maximum iteration limit.';
}
```

---

## 2. Best Practices for Temporal AI Agents

1. **Keep Model Calls in Activities**: Workflows must be deterministic. LLM outputs are non-deterministic, so `callLLM` MUST be an Activity.
2. **Handle Rate Limiting (HTTP 429)**: Set exponential backoff in the activity `RetryPolicy` so workers back off automatically without blowing up token budgets.
3. **Continue-As-New for Long-Running Agents**: If an agent runs for hundreds of turns, call `workflow.continueAsNew()` to reset event history and prevent exceeding the 50,000 history event limit.

---

## 3. Model-provider failover (when the generation state lists backup providers, and always for an agentic workflow)

Goal: a provider that runs out of quota never stops the workflow. The design bindings hold `llm.providers[]` (names only: provider, model, `secretName`, optional `baseUrl`; entry 0 is the primary), `llm.exhaustedWait` (ISO duration, default `PT15M`) and `llm.maxWaitCycles`. The workflow owns the index; an activity attempts **one** provider per call.

Activity (reads the key from the worker's environment by NAME, never from a file, never logged):

```typescript
import { ApplicationFailure } from '@temporalio/activity';

export async function callLLMProvider(messages: Message[], providerIdx: number): Promise<LlmReply> {
  const p = providers[providerIdx];                       // from the generated config: names only
  const res = await fetch(`${p.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env[p.secretName]}` },
    body: JSON.stringify({ model: p.model, messages }),
  });
  if (res.ok) return toReply(await res.json());
  const body = await res.text();
  const quota = res.status === 402 || /insufficient_quota/.test(body);   // some providers answer a spent quota with 429
  if (quota) throw ApplicationFailure.nonRetryable(`${p.provider}: quota exhausted`, 'ProviderQuotaExhausted');
  if (res.status === 401 || res.status === 403) throw ApplicationFailure.nonRetryable(`${p.provider}: key rejected`, 'ProviderKeyRejected');
  if (res.status === 429) {                                // a plain rate limit: retry here, as the provider asks
    const seconds = Number(res.headers.get('retry-after'));
    throw ApplicationFailure.create({ message: `${p.provider}: rate limited`, type: 'ProviderRateLimited', nextRetryDelay: Number.isFinite(seconds) && seconds > 0 ? `${seconds}s` : undefined });
  }
  throw ApplicationFailure.create({ message: `${p.provider}: HTTP ${res.status}`, type: 'ProviderError' });   // 5xx: ordinary retry
}
```

Workflow (deterministic: the index, the sleep and the alert are the workflow's; all I/O is in activities):

```typescript
const { callLLMProvider } = proxyActivities<typeof activities>({
  startToCloseTimeout: '2m',
  scheduleToCloseTimeout: '10m',                           // bounds the 429 retries for ONE provider, then we move on
  retry: { initialInterval: '5s', backoffCoefficient: 2, maximumInterval: '1m', nonRetryableErrorTypes: ['ProviderQuotaExhausted', 'ProviderKeyRejected'] },
});
const { sendProviderAlert } = proxyActivities<typeof activities>({ startToCloseTimeout: '30s', retry: { maximumAttempts: 3 } });

async function callWithFailover(messages: Message[], state: { providerIdx: number; waitCycles: number }, cfg: LlmConfig): Promise<LlmReply> {
  for (;;) {
    while (state.providerIdx < cfg.providers.length) {
      try {
        return await callLLMProvider(messages, state.providerIdx);
      } catch (e) {
        if (!(e instanceof ActivityFailure)) throw e;      // a cancellation or a bug is not a provider problem
        state.providerIdx += 1;                            // quota, key, or the 10 minutes ran out: next provider
      }
    }
    try { await sendProviderAlert({ waitedCycles: state.waitCycles }); } catch { /* an unreachable alert must not stop the workflow */ }
    await sleep(cfg.exhaustedWait);                        // durable timer, default 15 minutes
    state.providerIdx = 0;
    state.waitCycles += 1;
    if (cfg.maxWaitCycles > 0 && state.waitCycles >= cfg.maxWaitCycles) await condition(() => operatorResumed, '7 days');   // optional operator gate (a signal)
    if (state.waitCycles % 20 === 0) await continueAsNew<typeof durableAiAgentWorkflow>(/* goal, messages, state, cfg */);   // keeps history small on a long outage
  }
}
```

Rules: the workflow never ends in a failure because every provider failed; `ProviderQuotaExhausted` is non-retryable in the retry policy and in nothing else; the retry delay on 429 comes from the provider (`nextRetryDelay`), bounded by `scheduleToCloseTimeout`; test with a stub that answers 429, 402, 401 and then 200 (`temporal-testing`, activity mocked per provider index).
