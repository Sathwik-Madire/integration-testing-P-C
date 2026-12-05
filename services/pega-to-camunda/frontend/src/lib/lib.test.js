// Run with `npm test` (Node's own test runner; no dependency).
import assert from "node:assert/strict";
import test from "node:test";
import { routingText, slaTimes } from "./design.js";
import { formatDuration, suggestSlug } from "./format.js";
import { parseInline, parseMarkdown, splitRow } from "./markdown.js";
import { fieldKind, flag, tableOf } from "./screen.js";

test("table cells keep an escaped bar and markup stays text", () => {
  assert.deepEqual(splitRow("| a \\| b | <img src=x onerror=alert(1)> |"), ["a | b", "<img src=x onerror=alert(1)>"]);
  const blocks = parseMarkdown("# T\n\n| A | B |\n|---|---|\n| 1 | [x](javascript:alert(1)) |\n\n- one\n- two\n\n<script>x</script>\n");
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "table", "list", "paragraph"]);
  assert.equal(blocks[1].rows[0][1], "[x](javascript:alert(1))");
  assert.deepEqual(parseInline("a `b` **c**").map((p) => p.type), ["text", "code", "text", "strong"]);
});

test("odd input ends", () => {
  assert.deepEqual(parseMarkdown(""), []);
  assert.equal(parseMarkdown("```\nopen fence").at(0).text, "open fence");
  assert.equal(parseMarkdown("| not a table").at(0).type, "paragraph");
});

test("an indented block is code and keeps its lines", () => {
  const blocks = parseMarkdown("### A\n\n    {\n      \"a\": 1\n    }\n\n    - <b>x</b>\n\ntext\n");
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "code", "paragraph"]);
  assert.equal(blocks[1].text, "{\n  \"a\": 1\n}\n\n- <b>x</b>");
});

test("fields map to controls and say when they cannot", () => {
  assert.equal(fieldKind({ component: "Currency" }).kind, "number");
  assert.equal(fieldKind({ component: "FIELD", control: "Formatted text " }).kind, "static");
  assert.deepEqual([fieldKind({ component: "Chart" }).kind, fieldKind({ component: "Chart" }).known], ["text", false]);
  assert.deepEqual(flag("true"), { on: true, when: null });
  assert.deepEqual(flag(".Amount > 1"), { on: false, when: ".Amount > 1" });
});

test("list screens are told apart from forms", () => {
  const select = { property: ".Rows", component: "SimpleTableSelect" };
  const column = { property: ".Amount", component: "Currency", region: "Columns" };
  const detail = { property: ".Note", component: "TextInput", region: "detailsDisplay" };
  assert.deepEqual(tableOf({ fields: [select, column, detail] }).columns, [column]);
  assert.equal(tableOf({ fields: [select, { property: ".A", component: "TextInput", region: "Fields" }] }), null);
  assert.equal(tableOf({ fields: [], list: { referenceList: "@P .Rows" } }).table, null);
  assert.equal(tableOf({ fields: [] }), null);
});

test("words for times, routing and names", () => {
  assert.equal(formatDuration("P1DT2H"), "1 day 2 hours");
  assert.equal(formatDuration("soon"), "soon");
  assert.equal(slaTimes({ goal: "PT1H" }), "goal 1 hour");
  assert.equal(routingText({ type: "work_queue", work_queue: "Q" }), "Work queue Q");
  assert.equal(suggestSlug("My App_010101_20260101T000000_GMT.zip"), "my-app");
});
