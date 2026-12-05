import { POLICY, secretStoreWords, type Policy } from '../../guard.js';
import { withheldPrefixes } from '../../permissions.js';

type Rules = Record<string, 'allow' | 'deny'>;

/**
 * Turns the neutral policy into OpenCode's `permission.bash` rules. The last rule that matches wins, so the blanket
 * allow comes first, then each denial, then the narrow exceptions inside it. `--auto` approves whatever is not denied here.
 * Globs are coarser than the guard's parsing of a command line, so a few rules are stricter than the guard (all inline
 * interpreter code is refused) and the local-host rules match on the text of the command.
 */
export function bashRules(policy: Policy = POLICY, granted: string[] = []): Rules {
  const rules: Rules = { '*': 'allow' };
  const deny = (...globs: string[]) => globs.forEach((g) => (rules[g] = 'deny'));
  const allow = (...globs: string[]) => globs.forEach((g) => (rules[g] = 'allow'));
  // The word on its own, followed by anything, or as a path to the program.
  const words = (name: string) => [name, `${name} *`, `*/${name}`, `*/${name} *`];
  const hostForms = (prefix: string, host: string) => [`${prefix}${host}`, `${prefix}${host}:*`, `${prefix}${host}/*`, `${prefix}${host} *`];

  // The agent's own shell program is never forbidden as a whole (see policy.shellWrappers); the commands inside are still checked.
  const wrappers = new Set(policy.shellWrappers?.names ?? []);
  for (const rule of policy.blocked) rule.names.filter((name) => !wrappers.has(name)).forEach((name) => deny(...words(name)));
  // What needs the person's decision in the chat is refused until it is accepted (then the class is simply not listed here).
  for (const prefix of withheldPrefixes(granted, policy)) deny(prefix.join(' '), `${prefix.join(' ')} *`);
  for (const rule of policy.readOnlySubcommands) {
    for (const name of rule.names) {
      deny(`${name} *`);
      for (const sub of rule.allow) allow(`${name} ${sub}`, `${name} ${sub} *`);
    }
  }
  for (const rule of policy.deniedArguments) {
    for (const name of rule.names) {
      for (const arg of rule.arguments) {
        deny(`${name} ${arg}`, `${name} ${arg} *`);
        if (rule.match === 'any') deny(`${name} * ${arg}`, `${name} * ${arg} *`);
      }
    }
  }
  for (const rule of policy.deniedArguments) deny(...(rule.globs ?? []));
  // A wrapper runs the command after its own flags, so the commands that must never run are also refused behind one.
  for (const wrapper of policy.wrappers.names) {
    for (const name of policy.wrappers.globBlocked) deny(`${wrapper} ${name} *`, `${wrapper} * ${name} *`);
  }
  for (const prefix of policy.nonLocal.envPrefixes) deny(`${prefix}*`);
  const curl = policy.curl;
  deny('curl *');
  for (const host of policy.localHosts) allow(...hostForms('curl *://', host));
  for (const option of [...curl.deniedLong, ...curl.fileLong, ...curl.bareLong]) deny(`curl *${option}*`);
  for (const flag of [...curl.deniedShort, ...curl.fileShort, ...curl.bareShort]) deny(`curl * -${flag}*`);
  // Output may only be discarded, and only by a request to this machine.
  for (const flag of curl.fileShort) {
    for (const target of curl.discardTargets) {
      for (const host of policy.localHosts) allow(`curl * -${flag} ${target} *://${host}*`, `curl *://${host}* -${flag} ${target}*`);
    }
  }
  const c8 = policy.nonLocal.c8ctl;
  for (const name of c8.names) {
    deny(`${name} *--profile*`, `${name} use profile *`, ...c8.profileFlags.filter((f) => !f.startsWith('--')).flatMap((f) => [`${name} ${f}*`, `${name} * ${f}*`]));
    allow(`${name} *--profile ${c8.localProfile}`, `${name} *--profile ${c8.localProfile} *`, `${name} *--profile=${c8.localProfile}`, `${name} *--profile=${c8.localProfile} *`, `${name} use profile ${c8.localProfile}`);
  }
  const inline = { ...policy.inlineCode.flags, ...policy.inlineCode.refused.flags };
  for (const [exe, flags] of Object.entries(inline)) {
    for (const flag of flags) deny(`${exe} ${flag}`, `${exe} ${flag} *`, `${exe} ${flag}*`, `${exe} * ${flag} *`, `${exe} * ${flag}*`);
  }
  for (const exe of policy.inlineCode.refused.programFirst) deny(`${exe} *`);
  // Last, so no exception above reaches it: any command that names the secret store, its token, its files or its address.
  for (const word of secretStoreWords()) deny(`*${word}*`);
  return rules;
}

/** The inline configuration (OPENCODE_CONFIG_CONTENT) that holds every run to the neutral policy. `hidden` names skills the run does not need (OpenCode's `permission.skill`). */
export const configContent = (policy: Policy = POLICY, granted: string[] = [], hidden: string[] = []): string =>
  JSON.stringify({ permission: { bash: bashRules(policy, granted), ...(hidden.length > 0 ? { skill: Object.fromEntries(hidden.map((name) => [name, 'deny'])) } : {}) } });
