# DMN decision tables (DM-01 .. DM-06)

Load when the inventory lists `dmn` files. DMN looks harmless but is parsed and evaluated by the engine, and
it carries business rules where logic flaws (fail-open, overlap) matter more than syntax.

| ID | Sev | CWE | Spot it | Confirm (triage) | Fix |
|----|-----|-----|---------|------------------|-----|
| DM-01 | High | 611 | `DOCTYPE`/`ENTITY` in any `.dmn` | Always CONFIRMED | Block in the pipeline; hardened parsers |
| DM-02 | High | 94 | `expressionLanguage` other than FEEL on `inputExpression`, `inputEntry`, `outputEntry`, `literalExpression` or `definitions` | Groovy/JavaScript/JUEL = code on the engine | FEEL only; recorded, time-boxed exceptions |
| DM-03 | High | 840/754 | No catch-all; catch-all returning an approving value; catch-all above other rules (FIRST); overlaps under UNIQUE; shadowed rules under FIRST; null input matching `-` | See procedure below | Explicit default that rejects or routes to manual review; boundary tests |
| DM-04 | Medium | 400/1333 | `for i in 1..1000000000`, nested comprehensions, `matches(x, "(a+)+$")` | Is the input length bounded before the call? | Cap list sizes and input length; simple comparisons |
| DM-05 | Medium | 200/798 | Real e-mails, IBANs, card numbers, tokens in descriptions/annotations; evaluation endpoint reachable without auth | Synthetic test data is fine | Synthetic data; protect evaluation endpoints |
| DM-06 | Low | 829/918 | `import` with `locationURI`/`href` to http(s)/file | Same-repo import = fine | Import only reviewed, same-repo models |

## DM-03 procedure (what the script does, and what you add)
`scan_models.py` converts each input entry to a set (string lists) or intervals (numbers, ranges, `<`,
`>=`) and reports overlaps, shadowed rules and missing defaults. It treats a table as complete when a single
numeric input is covered from -inf to +inf, or when a single input's values cover every output of the
upstream decision that produces it (e.g. a routing table keyed by `category` that covers every category the
classification table can return). Unparseable FEEL entries (`contains(...)`, functions) are not judged.

You then decide, per table:
1. What does the **calling BPMN** do with an empty result? Follow `zeebe:calledDecision resultVariable` to
   the gateway or worker that reads it. Empty → approve / continue = fail-open (CONFIRMED, High). Empty →
   incident or manual review = acceptable (LIKELY-FALSE-POSITIVE or Low).
2. Who controls the inputs? Caller-supplied inputs that pick a privileged outcome (e.g. a self-declared
   impact level that triggers an escalation) are EX-04, even when the table is technically complete.
3. Boundaries: `limit-1`, `limit`, `limit+1`, `null`, empty string, negative numbers. Does `null` fall
   through to a permissive `-` rule?
4. Limits that can be split (several small requests under an approval threshold).

## Good signs (record as controls)
Explicit last-row default with a safe outcome, `hitPolicy` stated explicitly, decision bound with
`bindingType="deployment"`, tests for boundary values.
