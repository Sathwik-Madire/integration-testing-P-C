// How a screen of the case design is drawn. Plain functions (no React), so they can be tested with `node --test`.

// The same component names the migration's case model maps (migration/case_model.py).
const KINDS = new Map(Object.entries({
  textinput: "text", "text input": "text", text: "text", textarea: "textarea", "text area": "textarea",
  currency: "number", integer: "number", decimal: "number", percentage: "number", checkbox: "checkbox", radiobuttons: "radio",
  dropdown: "select", autocomplete: "select", date: "date", datetime: "datetime", email: "email", phone: "tel", url: "url",
  simpletableselect: "table", "formatted text": "static",
}));

const clean = (value) => String(value ?? "").trim();

/** The control a field needs: `{kind, component, known}`; the section's control name wins over its cell type. */
export function fieldKind(field) {
  const control = clean(field.control);
  const component = clean(field.component);
  const kind = KINDS.get(control.toLowerCase()) ?? KINDS.get(component.toLowerCase());
  return { kind: kind ?? "text", component: control || component || "not stated", known: Boolean(kind) };
}

/** `read_only` and `required`: true, false, or a condition the export states as text. */
export function flag(value) {
  if (value === true || value === "true") return { on: true, when: null };
  if (value === false || value === "false" || value === null || value === undefined || value === "") return { on: false, when: null };
  return { on: false, when: String(value) };
}

const list = (value) => (Array.isArray(value) ? value : []);
const isColumn = (field) => /(^|\/ )columns/i.test(clean(field.region));

/**
 * When a screen is a list: `{table, columns, details}`; otherwise null.
 * A list screen either marks its columns by region, or is a data reference around a table selector, or states only its list.
 */
export function tableOf(screen) {
  const fields = list(screen.fields);
  const selector = fields.find((f) => fieldKind(f).kind === "table");
  const others = fields.filter((f) => f !== selector);
  const marked = others.filter(isColumn);
  const isList = selector ? marked.length > 0 || screen.template === "DataReference" || Boolean(screen.list) : false;
  if (!isList) {
    if (!fields.length && screen.list) return { table: null, columns: [], details: [] };
    return null;
  }
  const columns = marked.length ? marked : others;
  const seen = new Set();
  const unique = columns.filter((f) => !seen.has(f.property) && seen.add(f.property));
  return { table: selector, columns: unique, details: others.filter((f) => !columns.includes(f) && !seen.has(f.property)) };
}

/** A label the export writes as `@L Text` or `@P .Property`. */
export const plainLabel = (value) => clean(value).replace(/^@(L|P|FL)\s+/, "");
