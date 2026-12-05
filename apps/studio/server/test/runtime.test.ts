import { describe, expect, it } from 'vitest';
import type { CamundaInstall } from '../src/camunda-install.js';
import type { ProcessInfo } from '../src/camunda-restart.js';
import { camunda7Processes, restartRuntime, runtimePort, runtimeStatus, startRuntime, stopRuntime, versionFromBody, type Probe, type RuntimeDeps, type RuntimeFamily } from '../src/runtime.js';

const C8: CamundaInstall = { version: '8.9.19', minor: '8.9', dir: 'C:/camunda/c8run', runnable: true };
const C7_24: CamundaInstall = { version: '7.24.0', minor: '7.24', dir: 'C:/camunda/camunda-bpm-run-7.24.0', runnable: true };
const C7_23: CamundaInstall = { version: '7.23.0', minor: '7.23', dir: 'C:/camunda/camunda-bpm-run-7.23.0', runnable: true };

const c8Engine = (pid = 100): ProcessInfo => ({ pid, command: 'java -classpath "C:\\Users\\x\\AppData\\Local\\c8run\\cache\\c8run-8.9\\c8run-8.9.19\\camunda-zeebe-8.9.19"\\lib\\* io.camunda.application.StandaloneCamunda' });
const c7Engine = (install: CamundaInstall, pid = 200): ProcessInfo => ({ pid, command: `"C:\\Program Files\\jdk\\bin\\java.exe" -Dloader.path=${install.dir.replace(/\//g, '\\')}\\internal\\webapps -jar "${install.dir.replace(/\//g, '\\')}\\internal\\camunda-bpm-run-core.jar"` });
const unrelated: ProcessInfo = { pid: 999, command: 'java -jar C:\\work\\spring-boot-app.jar' };

interface World {
  deps: RuntimeDeps;
  calls: string[];
  running: Record<RuntimeFamily, ProcessInfo[]>;
  foreignPort: { value: boolean };
}

/** A computer made of lists: what runs, what the shutdown scripts do, and every call the code makes. */
function world(init: { c8?: ProcessInfo[]; c7?: ProcessInfo[]; installs8?: CamundaInstall[]; installs7?: CamundaInstall[]; shutdownWorks?: boolean; foreign?: boolean; extra?: ProcessInfo[]; reportedVersion?: string } = {}): World {
  const calls: string[] = [];
  const running: Record<RuntimeFamily, ProcessInfo[]> = { c8: init.c8 ?? [], c7: init.c7 ?? [] };
  const foreignPort = { value: init.foreign ?? false };
  const versionOf = (family: RuntimeFamily): string | null => {
    if (running[family].length === 0) return null;
    if (init.reportedVersion) return init.reportedVersion;
    if (family === 'c8') return '8.9.19';
    return (init.installs7 ?? [C7_24, C7_23]).find((i) => running.c7[0].command.toLowerCase().includes(i.dir.replace(/\//g, '\\').toLowerCase()))?.version ?? null;
  };
  const deps: RuntimeDeps = {
    installs: (family) => (family === 'c8' ? init.installs8 ?? [C8] : init.installs7 ?? [C7_24, C7_23]),
    processes: () => [...running.c8, ...running.c7, ...(init.extra ?? []), unrelated],
    runStop: (family, install) => {
      calls.push(`stop ${family} ${install.version}`);
      if (init.shutdownWorks !== false) running[family] = [];
      return init.shutdownWorks !== false;
    },
    kill: (pid) => {
      calls.push(`kill ${pid}`);
      running.c8 = running.c8.filter((p) => p.pid !== pid);
      running.c7 = running.c7.filter((p) => p.pid !== pid);
    },
    probe: async (family): Promise<Probe> => ({ up: running[family].length > 0, version: versionOf(family) }),
    portBusy: async () => foreignPort.value || running.c8.length + running.c7.length > 0,
    start: (family, install, env) => {
      calls.push(`start ${family} ${install.version} ${JSON.stringify(env)}`);
      running[family] = [family === 'c8' ? c8Engine() : c7Engine(install)];
    },
    port: () => 8080,
    sleep: async () => {},
  };
  return { deps, calls, running, foreignPort };
}

describe('runtimePort and versionFromBody: configuration, never a literal', () => {
  it('takes the environment variable of the runtime, else the default it is given', () => {
    expect(runtimePort('c7', 8080, {})).toBe(8080);
    expect(runtimePort('c7', 8080, { C7RUN_PORT: '8090' })).toBe(8090);
    expect(runtimePort('c8', 8080, { C7RUN_PORT: '8090' })).toBe(8080);
    expect(runtimePort('c8', 9000, { C8RUN_PORT: '8081' })).toBe(8081);
    for (const bad of ['0', '70000', 'abc', '80.5', '']) expect(runtimePort('c7', 9001, { C7RUN_PORT: bad })).toBe(9001);
  });
  it('accepts a version number only, and none', () => {
    expect(versionFromBody({ version: '7.24.0' })).toBe('7.24.0');
    expect(versionFromBody({ version: '8.9' })).toBe('8.9');
    expect(versionFromBody({})).toBeNull();
    expect(versionFromBody(undefined)).toBeNull();
    for (const bad of ['C:\\x', '../7.24.0', '7', '7.24.0; rm -rf', 7.24, '7.24.0.1']) expect(() => versionFromBody({ version: bad })).toThrow(/version number/);
  });
});

describe('camunda7Processes: only the processes of a known install folder', () => {
  it('matches a command line that holds the install folder and nothing else', () => {
    const found = camunda7Processes([c7Engine(C7_24, 1), unrelated, c8Engine(2), { pid: 3, command: 'java -jar C:\\camunda\\camunda-bpm-run-7.24.0-other\\x.jar' }], [C7_24, C7_23]);
    expect(found.map((f) => [f.process.pid, f.install.version])).toEqual([[1, '7.24.0']]);
  });
});

describe('start', () => {
  it('starts Camunda 7 Run from the install that is exactly the project version and reports its address', async () => {
    const w = world();
    const r = await startRuntime('c7', '7.24.0', w.deps, {}, 'start');
    expect(w.calls).toEqual(['start c7 7.24.0 {}']);
    expect(r).toMatchObject({ family: 'c7', action: 'start', version: '7.24.0', ready: true, stoppedOther: null, url: 'http://localhost:8080/camunda/app/' });
    expect(r.message).toBe('Camunda 7 Run 7.24.0 is running at http://localhost:8080/camunda/app/.');
  });

  it('refuses the wrong version instead of starting another one, and starts nothing', async () => {
    const w = world({ installs7: [C7_23] });
    await expect(startRuntime('c7', '7.24.0', w.deps)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('7.23.0 is installed, but this project needs 7.24.0') });
    expect(w.calls).toEqual([]);
  });

  it('refuses a Camunda 8 Run of another minor version too (strict), but the agent route keeps its older behaviour', async () => {
    const w = world();
    await expect(startRuntime('c8', '8.10', w.deps)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('8.9.19 is installed, but this project needs 8.10') });
    const lenient = await startRuntime('c8', '8.10', w.deps, { strict: false });
    expect(lenient.version).toBe('8.9.19');
  });

  it('stops a running Camunda 8 Run first and says so, then starts Camunda 7 Run', async () => {
    const w = world({ c8: [c8Engine()] });
    const r = await startRuntime('c7', '7.24.0', w.deps);
    expect(w.calls).toEqual(['stop c8 8.9.19', 'start c7 7.24.0 {}']);
    expect(r.stoppedOther).toMatchObject({ family: 'c8', label: 'Camunda 8 Run' });
    expect(r.message).toMatch(/^Camunda 8 Run 8\.9\.19 was running and was stopped first, because Camunda 7 Run uses the same port \(8080\) and only one runs at a time\. Camunda 7 Run 7\.24\.0 is running at /);
  });

  it('stops a running Camunda 7 Run first and says so, then starts Camunda 8 Run', async () => {
    const w = world({ c7: [c7Engine(C7_24)] });
    const r = await startRuntime('c8', '8.9', w.deps);
    expect(w.calls).toEqual(['stop c7 7.24.0', 'start c8 8.9.19 {}']);
    expect(r.stoppedOther).toMatchObject({ family: 'c7', label: 'Camunda 7 Run', version: '7.24.0' });
    expect(r.message).toContain('Camunda 7 Run 7.24.0 was running and was stopped first');
    expect(r.url).toBe('http://localhost:8080/operate');
  });

  it('stops the Camunda 8 Run install that runs (by the version it answers with), not just the newest one', async () => {
    const newest: CamundaInstall = { version: '8.10.4', minor: '8.10', dir: 'C:/camunda/c8run', runnable: true };
    const w = world({ c8: [c8Engine()], installs8: [newest, C8] });
    const r = await startRuntime('c7', '7.24.0', w.deps);
    expect(w.calls[0]).toBe('stop c8 8.9.19');
    expect(r.stoppedOther?.version).toBe('8.9.19');
  });

  it('never kills the other runtime itself unless its own stop did not end it, and then only its own processes', async () => {
    const w = world({ c7: [c7Engine(C7_24, 321)], shutdownWorks: false, extra: [{ pid: 555, command: 'java -jar C:\\somewhere\\camunda-bpm-run-core.jar' }] });
    const r = await startRuntime('c8', '8.9', w.deps);
    expect(w.calls).toEqual(['stop c7 7.24.0', 'kill 321', 'start c8 8.9.19 {}']);
    expect(r.stoppedOther?.stopped).toEqual([321]);
  });

  it('does not start when a program that is not Camunda holds the port, and kills nothing', async () => {
    const w = world({ foreign: true });
    await expect(startRuntime('c7', '7.24.0', w.deps)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Port 8080 is used by another program that is not Camunda 7 Run') });
    expect(w.calls).toEqual([]);
  });

  it('refuses a second copy of the same runtime', async () => {
    const w = world({ c7: [c7Engine(C7_24)] });
    await expect(startRuntime('c7', '7.24.0', w.deps)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('already running') });
    expect(w.calls).toEqual([]);
  });

  it('is ready only when the REST API answers with the version of that install', async () => {
    const w = world({ reportedVersion: '7.23.0' });
    const r = await startRuntime('c7', '7.24.0', w.deps, { waitMs: { stop: 1000, start: 4000 } });
    expect(r.ready).toBe(false);
    expect(r.url).toBeNull();
    expect(r.message).toContain('did not answer within 4 seconds');
  });

  it('takes no settings for Camunda 7 Run, and passes the clock setting to Camunda 8 Run', async () => {
    await expect(startRuntime('c7', '7.24.0', world().deps, { env: { ZEEBE_CLOCK_CONTROLLED: 'true' } })).rejects.toMatchObject({ status: 400 });
    const w = world();
    await startRuntime('c8', '8.9', w.deps, { env: { ZEEBE_CLOCK_CONTROLLED: 'true' } });
    expect(w.calls).toEqual(['start c8 8.9.19 {"ZEEBE_CLOCK_CONTROLLED":"true"}']);
  });

  it('starts the newest runnable install when no version is asked for', async () => {
    const w = world();
    expect((await startRuntime('c7', null, w.deps)).version).toBe('7.24.0');
  });
});

describe('stop', () => {
  it('uses the install\'s own shutdown script and kills nothing when it works', async () => {
    const w = world({ c7: [c7Engine(C7_24)] });
    const r = await stopRuntime('c7', '7.24.0', w.deps);
    expect(w.calls).toEqual(['stop c7 7.24.0']);
    expect(r).toMatchObject({ version: '7.24.0', stopped: [], message: 'Camunda 7 Run 7.24.0 was stopped.' });
  });

  it('stops the version that runs, even when the project wants another', async () => {
    const w = world({ c7: [c7Engine(C7_23)] });
    await stopRuntime('c7', '7.24.0', w.deps);
    expect(w.calls).toEqual(['stop c7 7.23.0']);
  });

  it('kills only the processes that run from the install folder when the script did not end it, never another Java program', async () => {
    const w = world({ c7: [c7Engine(C7_24, 301), c7Engine(C7_24, 302)], shutdownWorks: false });
    const r = await stopRuntime('c7', '7.24.0', w.deps);
    expect(w.calls).toEqual(['stop c7 7.24.0', 'kill 301', 'kill 302']);
    expect(r.stopped).toEqual([301, 302]);
    expect(w.calls).not.toContain('kill 999');
  });

  it('waits only a few seconds for a shutdown script that failed, then ends the processes of that install only', async () => {
    const w = world({ c7: [c7Engine(C7_24, 301)], shutdownWorks: false });
    let slept = 0;
    w.deps.sleep = async (ms) => void (slept += ms);
    await stopRuntime('c7', '7.24.0', w.deps);
    expect(slept).toBeLessThanOrEqual(5000);
    expect(w.calls).toEqual(['stop c7 7.24.0', 'kill 301']);
  });

  it('says it is not running and does nothing when it is not', async () => {
    const w = world();
    expect((await stopRuntime('c7', '7.24.0', w.deps)).message).toBe('Camunda 7 Run is not running.');
    expect((await stopRuntime('c8', '8.9', w.deps)).message).toBe('Camunda 8 Run is not running.');
    expect(w.calls).toEqual([]);
  });

  it('stops Camunda 8 Run through its own stop, as before', async () => {
    const w = world({ c8: [c8Engine(100)], shutdownWorks: false });
    const r = await stopRuntime('c8', '8.9', w.deps);
    expect(w.calls).toEqual(['stop c8 8.9.19', 'kill 100']);
    expect(r.stopped).toEqual([100]);
  });

  it('refuses to guess when Camunda 7 answers but no known install runs it', async () => {
    const w = world({ installs7: [] });
    w.running.c7 = [c7Engine(C7_24)];
    await expect(stopRuntime('c7', '7.24.0', w.deps)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('did not find the install') });
    expect(w.calls).toEqual([]);
  });

  it('fails in plain words when it will not stop, rather than claiming it did', async () => {
    const w = world({ c7: [c7Engine(C7_24, 301)], shutdownWorks: false });
    w.deps.kill = (pid) => void w.calls.push(`kill ${pid}`);
    await expect(stopRuntime('c7', '7.24.0', w.deps, { waitMs: { stop: 1000, start: 1000 } })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('did not stop within 30 seconds') });
  });
});

describe('restart', () => {
  it('stops the running version and starts the one the project needs', async () => {
    const w = world({ c7: [c7Engine(C7_23)] });
    const r = await restartRuntime('c7', '7.24.0', w.deps);
    expect(w.calls).toEqual(['stop c7 7.23.0', 'start c7 7.24.0 {}']);
    expect(r).toMatchObject({ action: 'restart', version: '7.24.0', ready: true });
  });

  it('refuses before stopping anything when the needed version is not installed', async () => {
    const w = world({ c7: [c7Engine(C7_23)], installs7: [C7_23] });
    await expect(restartRuntime('c7', '7.24.0', w.deps)).rejects.toMatchObject({ status: 409 });
    expect(w.calls).toEqual([]);
  });

  it('starts when nothing ran', async () => {
    const w = world();
    expect((await restartRuntime('c7', '7.24.0', w.deps)).ready).toBe(true);
    expect(w.calls).toEqual(['start c7 7.24.0 {}']);
  });
});

describe('status', () => {
  it('says what runs and its address', async () => {
    const s = await runtimeStatus('c7', '7.24.0', world({ c7: [c7Engine(C7_24)] }).deps);
    expect(s).toMatchObject({ family: 'c7', running: true, runningVersion: '7.24.0', runningMismatch: false, problem: null, install: '7.24.0', url: 'http://localhost:8080/camunda/app/', installedVersions: ['7.24.0', '7.23.0'] });
    expect(s.message).toBe('Camunda 7 Run 7.24.0 is running.');
  });

  it('says clearly when the running version is not the one the project needs', async () => {
    const s = await runtimeStatus('c7', '7.24.0', world({ c7: [c7Engine(C7_23)] }).deps);
    expect(s).toMatchObject({ running: true, runningVersion: '7.23.0', runningMismatch: true });
    expect(s.message).toBe('Camunda 7 Run 7.23.0 is running, but this project needs 7.24.0.');
  });

  it('says installed 7.23.0 but the project needs 7.24.0 when only another version is installed', async () => {
    const s = await runtimeStatus('c7', '7.24.0', world({ installs7: [C7_23] }).deps);
    expect(s).toMatchObject({ running: false, install: null });
    expect(s.problem).toBe('Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0. Install Camunda 7 Run 7.24.0 to run this project.');
    expect(s.message).toBe(s.problem);
  });

  it('names the other runtime when it holds the port', async () => {
    const s = await runtimeStatus('c7', '7.24.0', world({ c8: [c8Engine()] }).deps);
    expect(s.running).toBe(false);
    expect(s.otherRunning).toMatchObject({ family: 'c8', label: 'Camunda 8 Run' });
    expect(s.message).toContain('starting Camunda 7 Run stops it first');
  });

  it('judges a Camunda 8 project by its minor version', async () => {
    expect((await runtimeStatus('c8', '8.9', world({ c8: [c8Engine()] }).deps)).runningMismatch).toBe(false);
    const other = await runtimeStatus('c8', '8.10', world({ c8: [c8Engine()] }).deps);
    expect(other.runningMismatch).toBe(true);
    expect(other.problem).toContain('8.9.19 is installed, but this project needs 8.10');
  });
});
