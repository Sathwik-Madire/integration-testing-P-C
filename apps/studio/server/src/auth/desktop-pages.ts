import crypto from 'node:crypto';

/**
 * The two small pages the system browser shows after a sign-in that belongs to the desktop app. They hold no code, no token and no address of Studio's
 * session: the window of the app gets the session, this tab only says so. Their style is one inline block allowed by its own hash (the page's policy
 * allows nothing else), and the logos are Studio's own files.
 */
const CSS = [
  'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f7f4;color:#251f19;font:16px/1.5 "IBM Plex Sans","Segoe UI",system-ui,sans-serif}',
  'main{width:min(480px,calc(100vw - 32px));background:#fff;border:1px solid #e4e0dd;border-radius:14px;overflow:hidden}',
  'header{padding:16px 24px;border-bottom:1px solid #e4e0dd;display:flex;justify-content:center}',
  'header img{height:44px;width:auto}',
  'section{padding:24px 28px 28px}',
  'h1{margin:0 0 8px;font-size:1.4rem;line-height:1.8rem;font-weight:600;letter-spacing:-.02em}',
  'p{margin:0;color:#5f5851}',
  '@media (prefers-color-scheme:dark){body{background:#171410;color:#f3efe9}main{background:#211d18;border-color:#38322b}p{color:#b8afa4}}',
].join('');
const HASH = crypto.createHash('sha256').update(CSS).digest('base64');

export const DESKTOP_PAGE_CSP = `default-src 'none'; style-src 'sha256-${HASH}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const html = (title: string, text: string): string =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orkest AI</title><style>${CSS}</style>` +
  `<main><header><img src="/Orkest-AI-Logo.png" alt="Orkest AI"></header><section><h1>${title}</h1><p>${text}</p></section></main>`;

/** The sign-in finished and the app's window has the session. */
export const signedInPage = (): string => html('You are signed in', 'You can close this tab and return to Orkest AI.');
/** The sign-in finished but the app could not be reached (it was closed): nothing was kept. */
export const reopenPage = (): string => html('Orkest AI is not open', 'Open Orkest AI and press Sign in again. Nothing from this sign-in was kept.');
