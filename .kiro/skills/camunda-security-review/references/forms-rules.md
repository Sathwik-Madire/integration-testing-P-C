# Forms (FM-01 .. FM-07)

Load when the inventory lists `form` (Camunda Forms JSON), `html` (Camunda 7 embedded forms) or `frontend`
files. Key point: **every form rule (required, min/max, pattern, hidden, read-only) can be bypassed** by
calling the task-complete or start API directly. A form is a convenience, not a control. Custom React/Vue
front ends that start processes are covered here (FM-07) and in extension-rules.md (EX-09, EX-13).

| ID | Sev | CWE | Spot it | Confirm (triage) | Fix |
|----|-----|-----|---------|------------------|-----|
| FM-01 | High | 79 | Embedded form (`cam-script`, `camForm`) writing variables with `.html()`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`; inline `on*=` handlers; `javascript:` URLs; CSP disabled | Variable content reaches the sink? | `textContent`/`.text()`; tighten CSP (drop `unsafe-eval`); migrate to Camunda Forms |
| FM-02 | Medium | 79 | Text/HTML components whose text is a FEEL expression (`=...`) over variables; `javascript:`/`data:` links; iframe/html components | Rendered as markup by your form-js/Tasklist version? | Plain-text components for caller data; https-only links; current renderer |
| FM-03 | High | 602/20 | `validate.max/min/maxLength/pattern/required` in a form with no matching check in the worker/DMN | Search the consuming worker/DMN for the same limit. None = CONFIRMED (gate: block if confirmed) | Repeat every business rule server-side; negative test that completes the task with an out-of-range value |
| FM-04 | Medium | 200/312 | `defaultValue` with credentials/personal data; hidden fields with tokens/ids/URLs with secrets; forms loading whole variable sets | Hidden fields still reach the browser | No secrets in forms; load only needed variables; mask personal data |
| FM-05 | Low | 1333 | `validate.pattern` with nested quantifiers `(x+)+`, `(x*)*` | Test with a long non-matching string | Simple anchored patterns with length limits |
| FM-06 | Medium | 434/400 | File picker / document components without accepted types; workers using the original file name | Size/type/content checked server-side? | Limit type and size, scan, generated names, safe content types on download |
| FM-07 | Medium | 1395/1321 | `package.json` dependencies (scan with npm audit/OSV); `min-dash` < 3.8.1; git/URL dependencies; Modeler/plugins of unknown origin | Run `npm audit --omit=dev` / `osv-scanner` when available | Pin and scan; review plugins; keep Modeler current |

## Embedded-form vulnerable pattern (Camunda 7)
```html
<script cam-script type="text/form-script">
  camForm.on('form-loaded', function () {
    $('#summary').html(camForm.variableManager.variableValue('customerNote'));   // FM-01
  });
</script>
```
Safer: `$('#summary').text(camForm.variableManager.variableValue('customerNote'));`

## FM-03 procedure
1. For each field with a limit, note `key` and the limit.
2. Find the worker/DMN that consumes the variable (`@Variable <key>`, `getVariable("<key>")`, DMN input).
3. Is the same limit enforced there (Bean Validation, explicit `if`, DMN rule)? If not → CONFIRMED.
4. The same applies to custom front ends: browser checks in React/Vue are not controls; look for the check
   in the REST controller or the process (e.g. a FEEL validation script task is a server-side check).
