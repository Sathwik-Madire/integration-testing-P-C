export type OsName = 'windows' | 'macos' | 'linux';

/** The computer the browser runs on, read from what the browser reports; Linux when it cannot tell. */
export function detectOs(userAgent: string = navigator.userAgent, platform: string = navigator.platform ?? ''): OsName {
  if (/^win/i.test(platform) || /Windows/i.test(userAgent)) return 'windows';
  if (/mac|iphone|ipad/i.test(platform) || /Mac OS X|Macintosh/i.test(userAgent)) return 'macos';
  return 'linux';
}

export const OS_LABEL: Record<OsName, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

/** The three systems with the reader's own first. */
export const osOrder = (current: OsName): OsName[] => [current, ...(['windows', 'macos', 'linux'] as OsName[]).filter((o) => o !== current)];
