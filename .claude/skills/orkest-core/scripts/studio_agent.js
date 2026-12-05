#!/usr/bin/env node
'use strict';
/**
 * The coding agent's way to ask Studio to record the completion of a code stage (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, "Gap 2").
 *
 * Under Studio's signatures a code stage is complete only when Studio recorded it, so `engine.js complete` and `engine.js record-revision` hand the request to this client
 * when they do not hold Studio's key (the agent's case). It sends the request to Studio's agent route with the agent secret Studio put in the agent's environment; Studio runs the
 * same engine command with its key (the gate runs there) and signs the result. The agent sees the gate's output, exactly as before.
 *
 *   node studio_agent.js stage <complete|record-revision> --project P --stage S [--summary TEXT] [--commit ID]
 *   node studio_agent.js run <kind> <label> --project P              Studio RUNS the configured check (configuration/trusted-results.json) and signs the result; a gate that
 *                                                                    needs the check (migration readiness) accepts that signed run and no result file the agent wrote
 *
 * Exit 0 when Studio recorded it, 1 otherwise (the reason is printed in plain words). The secret is never printed.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { AGENT_HEADER, AGENT_SECRET_ENV } = loadHeaderNames();

const HOST = '127.0.0.1'; // Studio listens on the loopback address only (CLAUDE.md, "Orkest AI Studio")
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, 'configuration', rel), 'utf-8'));
const ACTIONS = new Set(['complete', 'record-revision']);
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The header and variable names Studio uses are protocol constants kept in one file of the Studio code; they are read from it so this client cannot drift. */
function loadHeaderNames() {
  const text = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'apps', 'studio', 'shared', 'types.ts'), 'utf-8');
  const grab = (name) => { const m = new RegExp(`export const ${name} = '([^']+)'`).exec(text); if (!m) throw new Error(`${name} is missing from apps/studio/shared/types.ts`); return m[1]; };
  return { AGENT_HEADER: grab('AGENT_HEADER'), AGENT_SECRET_ENV: grab('AGENT_SECRET_ENV') };
}

function studioPort() {
  const given = process.env.STUDIO_PORT;
  const n = given ? Number(given) : read('ports.json').studio;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('the Studio port in configuration/ports.json (or STUDIO_PORT) is not a valid port');
  return n;
}

const get = (argv, flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };

function main(argv) {
  const [kind, action, third] = argv;
  const project = get(argv, '--project');
  const stage = get(argv, '--stage');
  const isStage = kind === 'stage' && ACTIONS.has(action) && !!stage;
  const isRun = kind === 'run' && NAME.test(String(action)) && NAME.test(String(third));
  if (!project || !(isStage || isRun)) {
    console.error('usage: studio_agent.js stage <complete|record-revision> --project P --stage S [--summary TEXT] [--commit ID] | run <kind> <label> --project P');
    process.exit(2);
  }
  const secret = process.env[AGENT_SECRET_ENV];
  if (!secret) {
    console.error('Studio records the completion of a code stage: it runs the stage\'s check and signs the result. This command has no way to reach Studio from here '
      + `(the agent secret ${AGENT_SECRET_ENV} is missing). Run it from the coding agent that Studio started, with Studio running.`);
    process.exit(1);
  }
  let port;
  let timeoutMs;
  try { port = studioPort(); timeoutMs = Number(read('gate-trust.json').studioCallTimeoutSeconds) * 1000; } catch (e) { console.error(String(e.message || e)); process.exit(1); }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) { console.error('configuration/gate-trust.json: "studioCallTimeoutSeconds" must be a whole number of seconds.'); process.exit(1); }
  const body = JSON.stringify(isRun ? { project: path.basename(path.resolve(project)) }
    : { project: path.basename(path.resolve(project)), stage, summary: get(argv, '--summary') || undefined, commit: get(argv, '--commit') || undefined });
  const what = isRun ? `run '${action}/${third}'` : (action === 'complete' ? 'completion' : 'revision');
  const origin = `http://${HOST}:${port}`;
  const req = http.request({ host: HOST, port, path: isRun ? `/api/agent/run/${action}/${third}` : `/api/agent/stage/${action}`, method: 'POST', timeout: timeoutMs, headers: {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: origin, [AGENT_HEADER]: secret,
  } }, (res) => {
    const chunks = [];
    res.on('data', (c) => { if (chunks.reduce((n, x) => n + x.length, 0) < 1_000_000) chunks.push(c); });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')); } catch { /* not JSON */ }
      if (res.statusCode === 200 && parsed && typeof parsed.output === 'string') {
        process.stdout.write(parsed.output.endsWith('\n') ? parsed.output : `${parsed.output}\n`);
        process.exit(parsed.ok === true ? 0 : 1);
      }
      const why = parsed && typeof parsed.error === 'string' ? parsed.error : `Studio answered ${res.statusCode}`;
      console.error(`Studio did not record the ${what}: ${why}`);
      process.exit(1);
    });
  });
  req.on('timeout', () => { req.destroy(); console.error('Studio did not answer in time, so nothing was recorded. Run the command again.'); process.exit(1); });
  req.on('error', () => { console.error(`Studio is not reachable at ${origin}, so nothing was recorded. Start Studio (npm start in apps/studio) and run the command again.`); process.exit(1); });
  req.end(body);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { studioPort };
