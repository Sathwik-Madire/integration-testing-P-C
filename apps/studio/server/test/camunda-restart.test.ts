import { describe, expect, it, vi } from 'vitest';
import type { CamundaInstall } from '../src/camunda-install.js';
import { clockSettings, isCamundaRun, realRestartDeps, restartCamunda, startCamunda, stopCamunda, topologyUrlFor, type RestartDeps } from '../src/camunda-restart.js';
import { runtimePort } from '../src/runtime.js';

const install: CamundaInstall = { version: '8.9.19', minor: '8.9', dir: 'C:/tools/c8run-8.9', runnable: true };
const engine = 'java -classpath "C:\\Users\\x\\AppData\\Local\\c8run\\cache\\c8run-8.9\\c8run-8.9.19\\camunda-zeebe-8.9.19"\\lib\\* io.camunda.application.StandaloneCamunda';

function fake(over: Partial<RestartDeps> & { running?: { pid: number; command: string }[] } = {}) {
  const calls: string[] = [];
  let running = over.running ?? [{ pid: 28092, command: engine }];
  let up = running.length > 0;
  const deps: RestartDeps = {
    installs: () => [install],
    processes: () => running,
    stopWithLauncher: () => (calls.push('launcher-stop'), false),
    kill: (pid) => {
      calls.push(`kill ${pid}`);
      running = running.filter((p) => p.pid !== pid);
      up = false;
    },
    isUp: async () => up,
    start: (_i, env) => {
      calls.push(`start ${JSON.stringify(env)}`);
      up = true;
    },
    sleep: async () => {},
    ...over,
  };
  return { deps, calls };
}

describe('isCamundaRun: only a Camunda 8 Run is ever stopped', () => {
  it('recognises the engine in the c8run cache and an engine inside a detected install folder', () => {
    expect(isCamundaRun(engine, [])).toBe(true);
    expect(isCamundaRun('java -cp C:\\tools\\c8run-8.9\\camunda-zeebe-8.9.19\\lib\\* x', [install])).toBe(true);
  });
  it('recognises the connectors runtime that Camunda 8 Run starts beside the engine', () => {
    expect(isCamundaRun('"C:\\Program Files\\jdk\\bin\\java.exe" -classpath C:\\Users\\x\\AppData\\Local\\c8run\\cache\\c8run-8.9\\c8run-8.9.19\\*;C:\\Users\\x\\AppData\\Local\\c8run\\cache\\c8run-8.9\\c8run-8.9.19\\custom_connectors\\* org.springframework.boot.loader.launch.PropertiesLauncher', [])).toBe(true);
  });
  it('recognises the connectors runtime that starts from a detected install folder', () => {
    const connectors = '"C:\\Program Files\\jdk\\bin\\java.exe" -classpath C:\\tools\\c8run-8.9\\*;C:\\tools\\c8run-8.9\\custom_connectors\\* org.springframework.boot.loader.launch.PropertiesLauncher --spring.config.additional-location=C:\\tools\\c8run-8.9\\connectors-application.properties';
    expect(isCamundaRun(connectors, [install])).toBe(true);
    expect(isCamundaRun(connectors, [])).toBe(false);
    expect(isCamundaRun(connectors.replace(/c8run-8\.9/g, 'other-app'), [install])).toBe(false);
  });
  it('refuses an editor, another Java program or a Camunda 7 engine', () => {
    for (const c of ['C:\\Users\\x\\.vscode\\extensions\\redhat.java\\jre\\bin\\java -m jdt', 'java -jar spring-boot-app.jar', 'java -jar camunda-bpm-run-7.20.jar']) expect(isCamundaRun(c, [install])).toBe(false);
  });
});

describe('clockSettings: the one thing the agent may choose', () => {
  it('accepts the clock setting as true or false, or nothing', () => {
    expect(clockSettings({ env: { ZEEBE_CLOCK_CONTROLLED: 'true' } })).toEqual({ ZEEBE_CLOCK_CONTROLLED: 'true' });
    expect(clockSettings({})).toEqual({});
  });
  it('refuses any other name or value', () => {
    expect(() => clockSettings({ env: { JAVA_TOOL_OPTIONS: '-javaagent:x' } })).toThrow(/Only the clock setting/);
    expect(() => clockSettings({ env: { ZEEBE_CLOCK_CONTROLLED: 'yes' } })).toThrow();
    expect(() => clockSettings({ env: ['a'] })).toThrow();
  });
});

describe('restartCamunda', () => {
  it('stops the engine the launcher cannot find, then starts it with the clock setting and reports ready', async () => {
    const { deps, calls } = fake();
    const r = await restartCamunda('8.9', { ZEEBE_CLOCK_CONTROLLED: 'true' }, deps);
    expect(calls).toEqual(['launcher-stop', 'kill 28092', 'start {"ZEEBE_CLOCK_CONTROLLED":"true"}']);
    expect(r).toMatchObject({ version: '8.9.19', ready: true, stopped: [28092] });
  });
  it('never kills a process that is not a Camunda 8 Run', async () => {
    const { deps, calls } = fake({ running: [{ pid: 1, command: 'java -jar other.jar' }, { pid: 2, command: engine }] });
    await restartCamunda('8.9', {}, deps);
    expect(calls.filter((c) => c.startsWith('kill'))).toEqual(['kill 2']);
  });
  it('starts it even when nothing was running', async () => {
    const { deps, calls } = fake({ running: [] });
    expect((await restartCamunda('8.9', {}, deps)).ready).toBe(true);
    expect(calls).toEqual(['launcher-stop', 'start {}']);
  });
  it('fails plainly when it will not stop, and does not start a second copy', async () => {
    const { deps, calls } = fake({ kill: () => {} });
    await expect(restartCamunda('8.9', {}, deps, { stop: 1000, start: 1000 })).rejects.toThrow(/did not stop/);
    expect(calls.some((c) => c.startsWith('start'))).toBe(false);
  });
  it('fails plainly when no runnable install exists', async () => {
    const { deps } = fake({ installs: () => [{ ...install, runnable: false }] });
    await expect(restartCamunda('8.9', {}, deps)).rejects.toThrow(/No Camunda 8 Run/);
  });
  it('reports ready false when it was started but never answered', async () => {
    const { deps } = fake({ running: [], start: () => {}, isUp: async () => false });
    expect((await restartCamunda('8.9', {}, deps, { stop: 1000, start: 4000 })).ready).toBe(false);
  });
});

describe('stopCamunda and startCamunda on their own', () => {
  it('stop only stops, and start only starts', async () => {
    const a = fake();
    expect(await stopCamunda('8.9', a.deps)).toMatchObject({ stopped: [28092] });
    expect(a.calls).toEqual(['launcher-stop', 'kill 28092']);
    const b = fake({ running: [] });
    expect((await startCamunda('8.9', { ZEEBE_CLOCK_CONTROLLED: 'true' }, b.deps)).ready).toBe(true);
    expect(b.calls).toEqual(['start {"ZEEBE_CLOCK_CONTROLLED":"true"}']);
  });
  it('start refuses when Camunda already answers, so a second copy never starts', async () => {
    const { deps, calls } = fake();
    await expect(startCamunda('8.9', {}, deps)).rejects.toThrow(/already running/);
    expect(calls).toEqual([]);
  });
});

describe('the topology probe follows the configured port', () => {
  it('builds the address from the loopback host and the port it is given', () => {
    expect(topologyUrlFor(8080)).toBe('http://127.0.0.1:8080/v2/topology');
    expect(topologyUrlFor(9123)).toBe('http://127.0.0.1:9123/v2/topology');
  });
  it('asks the address of the port given to realRestartDeps, and nothing on 8080 when the port is another', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => (asked.push(url), { ok: true }));
    try {
      expect(await realRestartDeps(() => [], 9123).isUp()).toBe(true);
      expect(asked).toEqual(['http://127.0.0.1:9123/v2/topology']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('uses the C8RUN_PORT override exactly as the runtime does, else the shared port', () => {
    expect(topologyUrlFor(runtimePort('c8', 8080, { C8RUN_PORT: '9555' }))).toBe('http://127.0.0.1:9555/v2/topology');
    expect(topologyUrlFor(runtimePort('c8', 8081, {}))).toBe('http://127.0.0.1:8081/v2/topology');
  });
});
