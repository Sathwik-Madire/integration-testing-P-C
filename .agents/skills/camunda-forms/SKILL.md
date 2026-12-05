---
name: camunda-forms
license: Proprietary
compatibility: Requires Node.js and npm for the optional schema validation script.
description: |
  Creates and validates Camunda Form JSON (.form) files for Camunda 8 user tasks: fields, validation, visibility, valuesExpression, validate-form.cjs. Use when a user task needs a form or a .form file fails. Not for BPMN (use camunda-bpmn) or C7 forms (use c7-forms-migration).
---

# Camunda Forms

Create Camunda Form JSON schemas for user tasks and start events on Camunda 8.8+.

## Hand-offs

- **c7-forms-migration**: first, when the form comes from Camunda 7 (`/migrate-c7-to-c8`, Stage 3).
- **camunda-bpmn**: the user task side, `<zeebe:formDefinition formId="..."/>`.
- **camunda-feel**: the expressions in validation and visibility.

## Workflow

```
- [ ] 0 Classify every field prefilled or person-entered (`.claude/standards/intake-and-prefill.md`): a field whose key is a variable set by an earlier step is read-only prefilled; only what the system does not know is editable
- [ ] 1 Write the .form (metadata, components, layout rows, unique ids)
- [ ] 1b Give every editable field a validation decision (see "Field validation"); write the matrix
- [ ] 2 Run scripts/validate-form.cjs, then scripts/form_field_check.py; fix and re-run until both are clean
- [ ] 3 Make the user task's formId equal the form's id (camunda-bpmn)
- [ ] 4 Confirm every key matches a process variable name from the approved design
```

## Instructions

### Form Basics

Camunda Forms are JSON files with `.form` extension (not `.json`). Link to BPMN user tasks via the form's `id` field, which must match the `formId` attribute on `<zeebe:formDefinition formId="..."/>` inside the user task. The user task itself must also include `<zeebe:userTask/>` (the Camunda user task implementation). Never link via the older `formKey` attribute (deprecated job-worker user task); the deprecation and removal details are in **camunda-bpmn** § Form Definition, which also covers the BPMN side.

### Form Structure

**Example** — minimal form skeleton:

```json
{
  "components": [],
  "executionPlatform": "Camunda Cloud",
  "executionPlatformVersion": "<templateEngineVersion>",
  "exporter": { "name": "Camunda Modeler", "version": "<Modeler version>" },
  "schemaVersion": 18,
  "id": "my-form-id",
  "type": "default"
}
```

All metadata fields are required. Set `executionPlatformVersion` to the project's `templateEngineVersion` (its row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`), the same rule camunda-bpmn uses for `modeler:executionPlatformVersion`. For `schemaVersion` and `exporter.version`, copy the values from an existing `.form` of the project; with none, use `schemaVersion: 18` (accepted by 8.8, 8.9 and 8.10 clusters) and the installed Modeler's version. Never raise `schemaVersion` by hand, and keep the values a Modeler wrote.

### Components

Every component requires `type`, `id`, and `layout`. Input components also need `key` (maps to process variable name) and `label`.

```json
{
  "type": "textfield",
  "id": "Field_Name",
  "key": "customerName",
  "label": "Customer Name",
  "layout": { "row": "row_0", "columns": null }
}
```

**Input components**: `textfield`, `textarea`, `number`, `checkbox`, `checklist`, `radio`, `select`, `taglist`, `datetime`

**Display components**: `text` (markdown), `html`, `image`, `separator`, `button`

**Layout components**: `group`, `spacer`

Complete properties of each component type: [references/component-reference.md](references/component-reference.md) (read when a component's options are needed).

### Layout

Components are arranged in rows. Place components in the same row to display them side-by-side:

```json
{ "type": "textfield", "id": "F1", "key": "firstName", "label": "First Name", "layout": { "row": "row_0", "columns": null } },
{ "type": "textfield", "id": "F2", "key": "lastName", "label": "Last Name", "layout": { "row": "row_0", "columns": null } }
```

### Variable Binding

The `key` property maps a form field to a process variable:
- On load: field is pre-populated from the variable if it exists
- On submit: field value is written back to the variable

### Validation

```json
{
  "validate": {
    "required": true,
    "minLength": 2,
    "maxLength": 100,
    "min": 0,
    "max": 10000,
    "pattern": "^[A-Z]{2}[0-9]+$",
    "validationExpression": "=amount <= budget"
  }
}
```

Custom error messages: `requiredErrorMessage`, `patternErrorMessage`.

### Field validation: every field gets a decision

A field a person can type into is never left without a validation decision, and the schema script does not catch that (it only proves the JSON is well formed). For each editable input (not `readonly`, not display), decide and write down all of these:

| Question | Rule to set |
|---|---|
| Must it be filled in? (BRD says required, mandatory, `*`, or the process cannot continue without it) | `required: true` and a `requiredErrorMessage` |
| Text or text area: how long may it be? | always `maxLength` (the stated limit; with none stated, the database column length from the approved database design, else a documented default such as 100 for a line and 2000 for free text) |
| Does it have a format? (email, phone, postal or ZIP code, identifier, URL, code list) | `pattern` plus `patternErrorMessage`, taken from the source or the standard format of that kind of value |
| Number: what range, and how many decimals? | `min` and `max` (a percentage is 0 to 100), `decimalDigits`, `increment` |
| Date: any earlier or later limit? ("not before today") | `validationExpression` (FEEL, see camunda-feel) |
| Depends on another field or on a choice? | `validationExpression` for the relation, `conditional.hide` for visibility; a hidden field is not required |
| Select, radio, checklist | `required` when a choice is mandatory; values only from the stated list |
| Checkbox | `required: true` only when it must be ticked (consent, confirmation) |

Rules for deciding:

- The source is the requirements graph and the approved plan (step `rules[]`, open questions), then the Pega or BRD text it points to. Never invent a business limit. Where the source is silent, apply the type baseline above (a length bound, a number range, the standard format) and list it as an explicit assumption in the review text, so the person can correct it.
- A field that truly needs no rule is marked in the form itself with `"properties": { "validationReviewed": "<why no rule is needed>" }`. A blank reason does not count.
- Read-only fields that show a value are exempt; a field that is read-only but written by the form is not.
- The same field on two forms (for example `serviceDate`) gets the same rules on both.
- Write a short validation matrix into the review text: one row per field with form, key, rule, and where the rule came from (graph node id, plan section, or "assumption").
- Check each rule with `camunda-feel` when it is an expression, and try the happy and the failing value of every rule in the review scenarios.

`python .claude/skills/camunda-forms/scripts/form_field_check.py <forms>` reports every editable field with no rule and no recorded reason, every text field with no `maxLength` and every number with no `min` or `max`; `graph_check.py` check [7] runs it and fails the build on any finding.

### Conditional Visibility

Hide or show fields based on other field values using FEEL:

```json
{
  "conditional": {
    "hide": "=approved = false"
  }
}
```

The expression is evaluated against all form field values and process variables.

### Select / Radio / Checklist Options

Static values:
```json
{
  "type": "select",
  "values": [
    { "label": "Low", "value": "low" },
    { "label": "Medium", "value": "medium" },
    { "label": "High", "value": "high" }
  ]
}
```

Dynamic values from process variable:
```json
{
  "type": "select",
  "valuesExpression": "=departments"
}
```

The variable should be a list of `{label, value}` objects.

### Read-Only Fields

Display data without allowing edits:
```json
{
  "type": "textfield",
  "key": "orderId",
  "label": "Order ID",
  "readonly": true
}
```

### Text / Markdown

Display static text or instructions using markdown:
```json
{
  "type": "text",
  "text": "### Review Details\n\nPlease review the information below.",
  "id": "Text_Header",
  "layout": { "row": "row_0", "columns": null }
}
```

### Groups

Organize related fields:
```json
{
  "type": "group",
  "label": "Contact Information",
  "components": [
    { "type": "textfield", "id": "F1", "key": "email", "label": "Email", "layout": { "row": "row_g0", "columns": null } },
    { "type": "textfield", "id": "F2", "key": "phone", "label": "Phone", "layout": { "row": "row_g1", "columns": null } }
  ],
  "id": "Group_Contact",
  "layout": { "row": "row_1", "columns": null }
}
```

### Output Format

Generate complete `.form` JSON files. Ensure:
- All `id` values are unique within the form
- `key` values match expected process variable names
- `layout.row` values increment sequentially (`row_0`, `row_1`, ...)
- Metadata fields are present and correct (`executionPlatformVersion` per the rule above)

### Schema Validation Loop (Lint Before Deploy)

Run `scripts/validate-form.cjs` (execute it, do not read it) on every created or edited `.form` before deployment, and repeat fix, run until every file prints `Valid`. Dependencies: Node.js with `ajv`, `ajv-errors` and `@bpmn-io/form-json-schema` (the schema comes from the latest installed package). The script is not copied into the project and `package.json` stays untouched: install into `projects/<slug>/.agents/form-validator` (local-only) and point the script at it. Install without asking; ask only if the install fails, with its error.

```
npm install --prefix projects/<slug>/.agents/form-validator ajv ajv-errors @bpmn-io/form-json-schema
node <skill dir>/scripts/validate-form.cjs --deps projects/<slug>/.agents/form-validator path/to/a.form path/to/b.form
```

Exit 0 = all valid, 1 = at least one file failed (errors printed per file), 2 = missing dependency or no file given. For a whole project, list the `.form` files with Glob and pass them. A plain `ajv-cli` call fails on this schema (it uses the `errorMessage` keyword); use the script.

| Keyword | Typical meaning | Typical fix |
|---|---|---|
| `required` | Required field missing | Add the missing property named in the error message |
| `additionalProperties` | Unknown property for this object | Remove the unsupported property |
| `type` | Wrong JSON value type | Change value to the expected type (string/number/boolean/object/array) |
| `enum` / `const` | Value not in allowed set | Replace with one of the allowed values |
| `pattern` | String format invalid (often `id`/`key`) | Rename to match the required regex (usually alnum/underscore style) |

## Troubleshooting

- **Form doesn't appear in Tasklist** — verify the user task in BPMN includes `<zeebe:userTask/>` and `<zeebe:formDefinition formId="..."/>` matching the form's `id` field. A legacy `formKey` link is not rendered by the current Tasklist (see **camunda-bpmn** § Form Definition).
- **`schemaVersion` mismatch error** — set `schemaVersion` and `executionPlatformVersion` as in Form Structure (the project's `templateEngineVersion` row value).
- **Conditional field always hidden** — `conditional.hide` is a FEEL expression that returns true to hide. Forgetting the `=` prefix turns it into a literal string. See **camunda-feel** § Common Patterns for the FEEL side.

## References

- [component-reference.md](references/component-reference.md): read when you need the properties or an example of a specific component type.
