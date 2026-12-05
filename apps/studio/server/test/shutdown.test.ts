import { describe, expect, it, vi } from 'vitest';
import { installShutdown } from '../src/shutdown.js';

function fixture(stopAll: () => Promise<number> = async () => 2) {
  const order: string[] = [];
  const handlers = new Map<string, () => void>();
  let finishClose: () => void = () => undefined;
  const server = {
    close: vi.fn((done?: (error?: Error) => void) => { order.push('close'); finishClose = () => done?.(); return server as never; }),
    closeIdleConnections: vi.fn(() => { order.push('idle'); }),
    closeAllConnections: vi.fn(() => { order.push('cut'); finishClose(); }),
  };
  const runner = { stopAll: vi.fn(async () => { order.push('stop'); return stopAll(); }) };
  const proc = { once: vi.fn((signal: string, fn: () => void) => { handlers.set(signal, fn); }), exit: vi.fn((code: number) => { order.push(`exit${code}`); }) };
  const log: string[] = [];
  return { order, handlers, server, runner, proc, log, finishClose: () => finishClose() };
}

describe('graceful shutdown', () => {
  it('listens for Ctrl+C, a service stop and a closed console window', () => {
    const f = fixture();
    installShutdown({ server: f.server, runner: f.runner, proc: f.proc, log: (l) => f.log.push(l) });
    expect([...f.handlers.keys()].sort()).toEqual(['SIGBREAK', 'SIGINT', 'SIGTERM']);
  });

  it('stops new requests, stops the running agents, waits for the server to close, then exits 0', async () => {
    const f = fixture();
    const shutdown = installShutdown({ server: f.server, runner: f.runner, proc: f.proc, log: (l) => f.log.push(l) });
    const done = shutdown();
    await vi.waitFor(() => expect(f.order).toContain('stop'));
    f.finishClose();
    await done;
    expect(f.order.slice(0, 3)).toEqual(['close', 'idle', 'stop']);
    expect(f.order.at(-1)).toBe('exit0');
    expect(f.log.join('\n')).toContain('2 running agents were stopped');
  });

  it('runs once even when asked twice (two Ctrl+C, or a signal and a service stop)', async () => {
    const f = fixture();
    const shutdown = installShutdown({ server: f.server, runner: f.runner, proc: f.proc, log: () => undefined });
    const first = shutdown();
    const second = shutdown();
    await vi.waitFor(() => expect(f.runner.stopAll).toHaveBeenCalled());
    f.finishClose();
    await Promise.all([first, second]);
    expect(f.runner.stopAll).toHaveBeenCalledTimes(1);
    expect(f.proc.exit).toHaveBeenCalledTimes(1);
  });

  it('cuts connections that stay open after the grace period, so a stuck browser cannot keep Studio alive', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const shutdown = installShutdown({ server: f.server, runner: f.runner, proc: f.proc, log: () => undefined, graceMs: 1000 });
      const done = shutdown();
      await vi.advanceTimersByTimeAsync(1000);
      await done;
      expect(f.order).toContain('cut');
      expect(f.proc.exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still closes and exits (with 1) when stopping an agent fails', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const f = fixture(async () => { throw new Error('kill failed'); });
      const shutdown = installShutdown({ server: f.server, runner: f.runner, proc: f.proc, log: () => undefined, graceMs: 500 });
      const done = shutdown();
      await vi.advanceTimersByTimeAsync(500);
      await done;
      expect(f.proc.exit).toHaveBeenCalledWith(1);
      expect(error.mock.calls.join(' ')).toContain('kill failed');
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });
});
