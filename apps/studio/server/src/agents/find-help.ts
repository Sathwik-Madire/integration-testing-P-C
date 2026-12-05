import type { FindHelp } from './types.js';

/** What to do when the command prints nothing, per system; each adapter adds only what is special to its program. */
export interface FindHelpExtras {
  windows?: string[];
  macos?: string[];
  linux?: string[];
}

/**
 * Plain steps for finding where an agent is installed. The command prints exactly one path and the text says which
 * line to paste: `where.exe` prints several lines for a program that is installed twice, and a person cannot tell which one to take.
 */
export function buildFindHelp(binaries: string[], extras: FindHelpExtras = {}): FindHelp {
  const [first, ...others] = binaries;
  const alsoTry = others.length > 0 ? [`If nothing is printed, run it again with ${others.map((b) => `"${b}"`).join(' or ')} in place of "${first}".`] : [];
  const paste = 'It prints one line, the path of the program. Paste exactly that line into the program path box.';
  return {
    windows: [
      `Open PowerShell and run: (Get-Command ${first} -CommandType Application -All | Select-Object -First 1).Source`,
      `${paste} A path that ends in .exe or in .cmd both work.`,
      ...alsoTry,
      ...(extras.windows ?? []),
    ],
    macos: [`Open Terminal and run: command -v ${first}`, paste, ...alsoTry, ...(extras.macos ?? [])],
    linux: [`Open a terminal and run: command -v ${first}`, paste, ...alsoTry, ...(extras.linux ?? [])],
  };
}
