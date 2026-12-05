import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { providerKeyEnv } from '../src/provider-key-env.js';
import { fakeBao, seededStore } from './bao-fake.js';

const OPENCODE = (model: string) => ({ agentId: 'opencode', model });

describe('providerKeyEnv', () => {
  afterEach(() => { delete process.env.OPENAI_API_KEY; delete process.env.GROQ_API_KEY; });

  it('hands the run the one variable the provider CLI reads, from the secret store', () => {
    const store = seededStore({ shared: { OPENAI_API_KEY: 'sk-store-value', GROQ_API_KEY: 'gsk-other-value' } });
    expect(providerKeyEnv(OPENCODE('openai/gpt-5'), store)).toEqual({ OPENAI_API_KEY: 'sk-store-value' });
  });

  it('uses the CLI variable name, not the saved name, where they differ (data in configuration/agent-provider-keys.json)', () => {
    const store = seededStore({ shared: { GEMINI_API_KEY: 'gem-store-value' } });
    expect(providerKeyEnv(OPENCODE('google/gemini-x'), store)).toEqual({ GOOGLE_GENERATIVE_AI_API_KEY: 'gem-store-value' });
  });

  it('never reads a copy in the environment or .env: a missing store value refuses the run', () => {
    process.env.OPENAI_API_KEY = 'sk-env-copy';
    const store = seededStore({ shared: {} });
    expect(() => providerKeyEnv(OPENCODE('openai/gpt-5'), store)).toThrow(/none is saved for OPENAI_API_KEY/);
    const saved = seededStore({ shared: { OPENAI_API_KEY: 'sk-store-value' } });
    expect(JSON.stringify(providerKeyEnv(OPENCODE('openai/gpt-5'), saved))).not.toContain('sk-env-copy');
  });

  it('refuses with the plain store sentence when the store cannot be used, and starts nothing', async () => {
    const bao = fakeBao({ shared: { OPENAI_API_KEY: 'sk-store-value' } });
    const store = bao.store();
    bao.state.up = false;
    await store.refresh(undefined, true);
    let thrown: unknown;
    try { providerKeyEnv(OPENCODE('openai/gpt-5'), store); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).message).toMatch(/secret store/);
    expect((thrown as HttpError).message).not.toContain('sk-store-value');
  });

  it('includes no other provider key', () => {
    const store = seededStore({ shared: { OPENAI_API_KEY: 'sk-a', GROQ_API_KEY: 'gsk-b', ANTHROPIC_API_KEY: 'ant-c' } });
    expect(Object.keys(providerKeyEnv(OPENCODE('groq/llama'), store))).toEqual(['GROQ_API_KEY']);
  });

  it('gives agents that sign in with their own login nothing, even with every key saved', () => {
    const store = seededStore({ shared: { OPENAI_API_KEY: 'sk-a', ANTHROPIC_API_KEY: 'ant-c' } });
    for (const agentId of ['claude', 'codex', 'cursor', 'custom', 'devin', 'kiro', 'antigravity']) {
      expect(providerKeyEnv({ agentId, model: 'openai/gpt-5' }, store)).toEqual({});
    }
    expect(providerKeyEnv({ agentId: null, model: null }, store)).toEqual({});
  });

  it('needs no key for a model without a provider, an unknown provider, or a free OpenCode model', () => {
    const store = seededStore({ shared: {} });
    expect(providerKeyEnv(OPENCODE('gpt-5'), store)).toEqual({});
    expect(providerKeyEnv(OPENCODE('ollama/llama3'), store)).toEqual({});
    expect(providerKeyEnv(OPENCODE('opencode/big-pickle-free'), store)).toEqual({});
    expect(() => providerKeyEnv(OPENCODE('opencode/paid-model'), store)).toThrow(/needs a key/);
  });
});
