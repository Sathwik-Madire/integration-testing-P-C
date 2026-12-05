#!/usr/bin/env node
// Runs `-- <command>` (a plain test, build or lint command, called explicitly so Claude Code's own permission rules apply to it),
// keeps the full output in .run-logs/<time>.log and prints only the lines that show a
// failure plus the last lines. The exit code is the command's own; nothing is retried or hidden: the log path is printed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TAIL = 40;
export const MAX_FAILURE_LINES = 150;
const FAILURE = /(\bFAIL(ED|URE|URES)?\b|\bERROR\b|\bError:|Exception|AssertionError|✗|✖|×|Tests run:.*(Failures|Errors): [1-9]|\b[1-9]\d* (failed|failing)\b|BUILD FAILURE|npm ERR!|Traceback|not ok\b|error TS\d+)/;

export function summarize(lines, logPath, code) {
  const failures = lines.filter((l) => FAILURE.test(l));
  const shown = failures.slice(0, MAX_FAILURE_LINES);
  const out = [];
  if (shown.length) {
    out.push(`--- failure lines (${shown.length}${failures.length > shown.length ? ` of ${failures.length}` : ''}) ---`, ...shown);
  }
  out.push(`--- last ${Math.min(TAIL, lines.length)} of ${lines.length} lines ---`, ...lines.slice(-TAIL));
  out.push(`--- exit code ${code}; full output: ${logPath} ---`);
  return out.join('\n');
}

function main() {
  const i = process.argv.indexOf('--');
  const argv = process.argv.slice(i + 1);
  const command = argv.join(' ');
  if (i < 0 || !command) { console.error('usage: run-limited.mjs -- <command>'); process.exit(2); }
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.run-logs');
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const log = fs.createWriteStream(logPath);
  const child = spawn(argv[0], argv.slice(1), { shell: process.platform === 'win32' && /^(npm|npx|mvn)$|\.(cmd|bat)$/i.test(argv[0]), stdio: ['inherit', 'pipe', 'pipe'] });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.on('error', (e) => { console.error(`could not start: ${e.message}`); process.exit(127); });
  child.on('close', (code, signal) => {
    log.end(() => {
      const text = fs.readFileSync(logPath, 'utf8');
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      if (lines.at(-1) === '') lines.pop();
      const exit = code === null ? 128 : code;
      console.log(summarize(lines, logPath, signal ? `${exit} (signal ${signal})` : exit));
      process.exit(exit);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
