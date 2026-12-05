export type CodeThemeMode = 'dark' | 'light';

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast ratio of two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The variables of one code theme as written in the stylesheet; the light theme is the dark one with its own values on top. */
export function readTheme(css: string, mode: CodeThemeMode): Record<string, string> {
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
    return Object.fromEntries([...body.matchAll(/(--code-[\w-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
  };
  const dark = block('.code-theme');
  return mode === 'dark' ? dark : { ...dark, ...block(".code-theme[data-mode='light']") };
}

const KEY = 'orkest.codeTheme';

/** The remembered theme; dark unless the person chose light and the browser let it be kept. */
export function savedMode(): CodeThemeMode {
  try {
    return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveMode(mode: CodeThemeMode): void {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // Private windows and blocked storage just forget the choice.
  }
}
