/**
 * XML helpers for the Pega item details.
 *
 * The Pega parser already writes every decoded rule as an XML file (`output/xml/**`). Older outputs, and records the XML export did
 * not cover, only hold the decoded record as JSON. `renderXml` turns such a record into well-formed XML with this fixed mapping, so the
 * same record always gives the same text:
 *
 *   - an object becomes an element named after its key, with one child element per entry (in the order they appear);
 *   - an array becomes one `<item index="N">` child per entry (N counts from 1);
 *   - a string, number or boolean becomes escaped text; a number or boolean also gets `type="number"` or `type="boolean"`;
 *   - null becomes an empty element with `null="true"`;
 *   - a key that is not a valid XML name has every invalid character replaced by `_` (and a `_` put in front when it starts with a digit
 *     or a dash), and the element then carries `name="<original key>"` so nothing is lost;
 *   - characters XML 1.0 cannot hold are dropped.
 */

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
/** The most XML text one item detail carries. A longer document is cut at a line and flagged; it is never cut mid-line. */
const MAX_DEPTH = 40;
export const MAX_XML_CHARS = 1_500_000;

const escapeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string): string => escapeText(s).replace(/"/g, '&quot;');
// eslint-disable-next-line no-control-regex
const stripInvalid = (s: string): string => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');

/** A valid element name for a key, and the original key when it had to change. */
export function xmlName(key: string): { name: string; original?: string } {
  const cleaned = key.replace(/[^A-Za-z0-9_.-]/g, '_');
  const name = /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
  return name === key ? { name } : { name: name === '' ? '_' : name, original: key };
}

function element(key: string, value: unknown, depth: number, out: string[], index?: number): void {
  const pad = '  '.repeat(depth);
  const { name, original } = xmlName(key);
  const base = `${name}${index !== undefined ? ` index="${index}"` : ''}${original !== undefined ? ` name="${escapeAttr(stripInvalid(original))}"` : ''}`;
  if (value === null || value === undefined) { out.push(`${pad}<${base} null="true"/>`); return; }
  if (typeof value === 'object') {
    const isArray = Array.isArray(value);
    const entries: [string, unknown][] = isArray ? (value as unknown[]).map((v) => ['item', v]) : Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) { out.push(`${pad}<${base}/>`); return; }
    if (depth >= MAX_DEPTH) { out.push(`${pad}<${base}><!-- deeper content left out --></${name}>`); return; }
    out.push(`${pad}<${base}>`);
    entries.forEach(([k, v], i) => element(k, v, depth + 1, out, isArray ? i + 1 : undefined));
    out.push(`${pad}</${name}>`);
    return;
  }
  const type = typeof value === 'number' ? ' type="number"' : typeof value === 'boolean' ? ' type="boolean"' : '';
  const text = stripInvalid(String(value));
  out.push(text === '' ? `${pad}<${base}${type}/>` : `${pad}<${base}${type}>${escapeText(text)}</${name}>`);
}

/** The decoded record as XML text (declaration, a comment saying where it came from, then the root element). */
export function renderXml(root: string, value: unknown, comment?: string): string {
  const out: string[] = [XML_DECLARATION];
  if (comment) out.push(`<!-- ${stripInvalid(comment).replace(/--/g, '- -')} -->`);
  element(root, value, 0, out);
  return out.join('\n') + '\n';
}

/** The text cut at a line when it is longer than the limit. */
export function limitXml(text: string, max = MAX_XML_CHARS): { text: string; truncated: boolean; totalChars: number } {
  if (text.length <= max) return { text, truncated: false, totalChars: text.length };
  const cut = text.lastIndexOf('\n', max);
  return { text: text.slice(0, cut > 0 ? cut : max) + '\n', truncated: true, totalChars: text.length };
}

/**
 * The one element named `name` that sits inside `<container>` of an XML text (for a flow, the step's shape inside `pyShapes`),
 * copied line for line with its indentation made relative. Returns null when it is not there.
 */
export function extractElement(xml: string, container: string, name: string): string | null {
  const lines = xml.split('\n');
  const start = lines.findIndex((l) => new RegExp(`<${container}[\\s>/]`).test(l));
  if (start < 0) return null;
  const containerIndent = lines[start].match(/^\s*/)![0].length;
  const open = new RegExp(`^(\\s*)<${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|>|/>)`);
  for (let i = start + 1; i < lines.length; i++) {
    const indent = lines[i].match(/^\s*/)![0].length;
    if (indent <= containerIndent && lines[i].trim() !== '') return null; // left the container
    const m = lines[i].match(open);
    if (!m) continue;
    const pad = m[1].length;
    if (/\/>\s*$/.test(lines[i]) && !/<[^>]*>[^<]*<\//.test(lines[i])) return lines[i].slice(pad) + '\n';
    const closing = `</${name}>`;
    const picked: string[] = [];
    for (let j = i; j < lines.length; j++) {
      picked.push(lines[j].slice(Math.min(pad, lines[j].match(/^\s*/)![0].length)));
      if (j === i && lines[j].includes(closing)) break;
      if (j > i && lines[j].trim() === closing && lines[j].match(/^\s*/)![0].length === pad) break;
    }
    return picked.join('\n') + '\n';
  }
  return null;
}

/** One CSV line with quoted fields, as `xml/manifest.csv` is written. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}
