import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineChoice } from '../../../shared/types';
import type { FixMessage } from '../../../shared/fix-prompts';
import { api } from '../api/client';
import { useConfig } from './useConfig';

export type FixState = 'fixing' | 'tried';

/** What the "Fix this" buttons of the Tests and Security tabs share: why they are off, which fixes are under way, and the one way to send one. */
export interface FixControl {
  /** Why every button is off, in a plain sentence; null when they can be pressed. */
  reason: string | null;
  /** Where each item stands: `fixing` while the agent works on it, `tried` once the run ended (the item is still shown only if it still fails). */
  state: (key: string) => FixState | null;
  /** Sends the fix request once; a second press of the same item while it is under way does nothing. Rejects with a readable message. */
  fix: (key: string, message: FixMessage) => Promise<void>;
}

export const NO_AGENT_REASON = 'Choose a coding agent in Settings first.';
export const BUSY_REASON = 'The agent is busy. Try again when it finishes.';
export const APPROVAL_REASON = 'A stage is waiting for your decision. Decide first, then ask for a fix.';

/**
 * `running` is whether a run is going now; `approvalWaiting` whether a stage waits for the person. A fix is one ordinary chat message
 * (so the run, its cost and its cards behave as for a typed message) whose chat line is short and whose request carries the details.
 */
export function useFix(slug: string, engine: EngineChoice, running: boolean, approvalWaiting: boolean): FixControl {
  const { selectedAgent } = useConfig();
  const [states, setStates] = useState<Record<string, FixState>>({});
  const sending = useRef(new Set<string>());
  const sawRun = useRef(false);

  // A fix is over when the run that began after the press ends.
  useEffect(() => {
    if (running) sawRun.current = true;
    else if (sawRun.current) {
      sawRun.current = false;
      setStates((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v === 'fixing' ? 'tried' : v])) as Record<string, FixState>);
    }
  }, [running]);

  const reason = selectedAgent === null ? NO_AGENT_REASON : approvalWaiting ? APPROVAL_REASON : running ? BUSY_REASON : null;

  const fix = useCallback(async (key: string, message: FixMessage) => {
    if (sending.current.has(key)) return;
    sending.current.add(key);
    setStates((s) => ({ ...s, [key]: 'fixing' }));
    try {
      await api.send(slug, message.prompt, engine, {}, message.shown);
    } catch (e) {
      setStates((s) => { const next = { ...s }; delete next[key]; return next; });
      throw e;
    } finally {
      sending.current.delete(key);
    }
  }, [slug, engine]);

  return useMemo(() => ({ reason, state: (key) => states[key] ?? null, fix }), [reason, states, fix]);
}
