// A small reader for the Markdown of MIGRATION.md: headings, tables, lists, code and paragraphs. It returns data; the page draws it
// as React elements, so nothing in the file can become HTML. Links and images stay as text.

/** The cells of a table row; `\|` is a bar inside a cell. */
export function splitRow(line) {
  const cells = [];
  let cell = "";
  const text = line.trim();
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (text[i] === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += text[i];
    }
  }
  cells.push(cell);
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
const SEPARATOR = /^\|?[\s:|-]*-{3}[\s:|-]*$/;
const FENCE = /^\s*```/;
const INDENTED = /^(?: {4}|\t)/; // a code block by indentation, where it does not continue a paragraph or a list

const startsTable = (lines, i) => lines[i].trimStart().startsWith("|") && SEPARATOR.test((lines[i + 1] ?? "").trim());
const startsBlock = (lines, i) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || ITEM.test(lines[i]) || startsTable(lines, i);

export function parseMarkdown(text) {
  const lines = String(text).split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const heading = HEADING.exec(line);
    if (!line.trim()) {
      i += 1;
    } else if (FENCE.test(line)) {
      const code = [];
      for (i += 1; i < lines.length && !FENCE.test(lines[i]); i += 1) code.push(lines[i]);
      i += 1;
      blocks.push({ type: "code", text: code.join("\n") });
    } else if (INDENTED.test(line)) {
      const code = [];
      for (; i < lines.length && (INDENTED.test(lines[i]) || !lines[i].trim()); i += 1) code.push(lines[i].replace(INDENTED, ""));
      while (code.length && !code.at(-1).trim()) code.pop();
      blocks.push({ type: "code", text: code.join("\n") });
    } else if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
    } else if (startsTable(lines, i)) {
      const head = splitRow(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trimStart().startsWith("|"); i += 1) rows.push(splitRow(lines[i]));
      blocks.push({ type: "table", head, rows });
    } else if (ITEM.test(line)) {
      const items = [];
      const ordered = /^\s*\d/.test(line);
      for (; i < lines.length && ITEM.test(lines[i]); i += 1) items.push(ITEM.exec(lines[i])[1]);
      blocks.push({ type: "list", ordered, items });
    } else {
      const paragraph = [line.trim()];
      for (i += 1; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i += 1) paragraph.push(lines[i].trim());
      blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    }
  }
  return blocks;
}

/** Inline parts: `code`, **strong** and plain text. */
export function parseInline(text) {
  return String(text)
    .split(/(`[^`]*`|\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) return { type: "code", text: part.slice(1, -1) };
      if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return { type: "strong", text: part.slice(2, -2) };
      return { type: "text", text: part };
    });
}
