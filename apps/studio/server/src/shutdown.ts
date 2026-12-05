import type { Server } from 'node:http';

/** What the shutdown needs from the Runner: stop every running agent and wait a little for them to end. */
export interface Stoppable {
  stopAll: (waitMs?: number) => Promise<number>;
}

interface Options {
  server: Pick<Server, 'close' | 'closeIdleConnections' | 'closeAllConnections'>;
  runner: Stoppable;
  /** Replaced in tests. */
  proc?: { once: (signal: NodeJS.Signals, listener: () => void) => unknown; exit: (code: number) => unknown };
  log?: (line: string) => void;
  /** How long open connections get to finish before they are cut. */
  graceMs?: number;
}

/**
 * Closes Studio cleanly when it is asked to stop (Ctrl+C, a service stop, a closed console): no new requests, running agents stopped so none is left behind, open
 * connections given a moment and then cut, then exit. Asked twice, it only runs once. Returns the function that does it, so a test can call it without a signal.
 */
export function installShutdown({ server, runner, proc = process, log = console.log, graceMs = 3000 }: Options): () => Promise<void> {
  let closing: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    closing ??= (async () => {
      log('Studio is stopping: no new requests, and running agents are being stopped.');
      let code = 0;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const cut = setTimeout(() => server.closeAllConnections(), graceMs);
      try {
        const stopped = await runner.stopAll();
        if (stopped > 0) log(`${stopped} running ${stopped === 1 ? 'agent was' : 'agents were'} stopped.`);
      } catch (error) {
        code = 1;
        console.error(`Stopping the running agents failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await closed;
      clearTimeout(cut);
      proc.exit(code);
    })();
    return closing;
  };
  // SIGBREAK is what Windows sends when the console window is closed.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) proc.once(signal, () => void shutdown());
  return shutdown;
}
