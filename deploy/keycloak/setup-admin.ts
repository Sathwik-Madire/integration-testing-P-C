// Run from apps/studio, in your own terminal window:
//   npx tsx ../../deploy/keycloak/setup-admin.ts --user <Keycloak user name> --dry-run
//   npx tsx ../../deploy/keycloak/setup-admin.ts --user <Keycloak user name> --apply-protection
// It asks for the Keycloak administrator's name and password here, with the password hidden. See docs/keycloak-admin-setup.md.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContext, NOT_A_TERMINAL, parseArgs, runSetup, SetupRefusal, USAGE, type SetupIO } from './setup-admin-lib.js';

const MAX_TYPED = 1024;

/** The real terminal: one line read in raw mode, so a hidden answer is never shown and never goes through the shell's history. */
function terminal(): SetupIO {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const readLine = (question: string, echo: boolean): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      stdout.write(question);
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      let value = '';
      let skip = 0;
      const finish = (): void => {
        stdin.removeListener('data', onData);
        stdin.setRawMode(false);
        stdin.pause();
        stdout.write('\n');
      };
      const onData = (chunk: string): void => {
        for (const ch of chunk) {
          if (skip > 0) { skip -= 1; continue; }
          if (ch === '\r' || ch === '\n') { finish(); resolve(value); return; }
          if (ch === '\u0003' || ch === '\u0004') { finish(); reject(new SetupRefusal('Cancelled.')); return; }
          if (ch === '\u001b') { skip = 2; continue; }
          if (ch === '\u007f' || ch === '\b') {
            if (value.length > 0) { value = value.slice(0, -1); if (echo) stdout.write('\b \b'); }
            continue;
          }
          if (ch < ' ') continue;
          if (value.length >= MAX_TYPED) { finish(); reject(new SetupRefusal('That was too long to be right.')); return; }
          value += ch;
          if (echo) stdout.write(ch);
        }
      };
      stdin.on('data', onData);
    });
  return {
    isTTY: () => Boolean(stdin.isTTY && stdout.isTTY),
    write: (line) => void stdout.write(`${line}\n`),
    writeError: (line) => void process.stderr.write(`${line}\n`),
    ask: (question) => readLine(question, true),
    askHidden: (question) => readLine(question, false),
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  try {
    const opts = parseArgs(argv);
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SetupRefusal(NOT_A_TERMINAL);
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    return await runSetup(opts, { ...loadContext(repoRoot), io: terminal() });
  } catch (error) {
    process.stderr.write(`${error instanceof SetupRefusal ? error.message : 'Something unexpected stopped the tool. Nothing secret was shown. Nothing was changed.'}\n`);
    return 1;
  }
}

process.on('exit', () => {
  try { process.stdin.setRawMode(false); } catch { /* not a terminal */ }
});
process.exitCode = await main();
