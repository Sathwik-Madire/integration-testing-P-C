# Pega → Camunda DMN migration skills

## Contents

1. What is in this folder
2. How the four skills fit together (see the sections below)

This folder holds four skills that convert Pega decision rules into Camunda DMN. They support Camunda 7 and Camunda 8. This README explains, one Pega feature at a time, what each feature becomes in Camunda, why, and how confident we are in each mapping.

---

## 1. What is in this folder

| Skill | Converts this Pega rule | Into | For |
|---|---|---|---|
| `pega-decision-table-to-dmn-camunda8` | Decision Table (`Rule-Declare-DecisionTable`) | DMN decision table + DRD | Camunda 8 (Zeebe, Operate) |
| `pega-decision-table-to-dmn-camunda7` | Decision Table | DMN decision table + DRD | Camunda 7 (Camunda Platform, Cockpit) |
| `pega-decision-tree-to-dmn-camunda8` | Decision Tree (`Rule-Declare-DecisionTree`) | DMN decision table + DRD | Camunda 8 |
| `pega-decision-tree-to-dmn-camunda7` | Decision Tree | DMN decision table + DRD | Camunda 7 |

The Case Match skills (`pega-casematch-to-camunda7` / `-camunda8`) convert a duplicate-search rule (`Rule-Declare-CaseMatch`) into a BPMN process and, only when the rule needs one, a DMN. See [docs/pega-casematch-skill.md](../../docs/pega-casematch-skill.md). They share the exit-code contract below.

The Scorecard skills (`pega-scorecard-to-camunda7` / `-camunda8`) convert a scorecard (`Rule-Decision-Scorecard`) into a DMN only (predictor tables, a combiner and a segment table); a scorecard needs no BPMN. See [docs/pega-scorecard-skill.md](../../docs/pega-scorecard-skill.md).

Each skill contains:
- `SKILL.md`: instructions for the AI assistant (workflow, options, pitfalls).
- `scripts/convert_decision_*.py`: the converter. It is deterministic: the same input always gives the same output, with no AI guessing.
- `.claude/skills/orkest-core/scripts/pega_dmn_common.py`: shared helpers for reading Pega XML, translating to FEEL, writing and validating DMN. It is the one shared copy that every Pega DMN, scorecard and case match skill imports.
- `references/mapping.md`: the field-level mapping reference.

The Camunda 7 and Camunda 8 versions of a converter differ by **one line** (`TARGET = 'camunda7'` or `'camunda8'`). The business logic (conditions, rule order, results) converts identically for both. Only the platform-specific packaging differs (see §9).

---

## 2. How a migration runs

```
Pega RAP (.jar) ──pega_zip_parser.py──► rule XML ┐
Pega "View XML" copy ─────────────────────────────┴─► converter ──► .dmn file + JSON report
```

1. **Read.** The converter accepts both Pega's "View XML" output and the output of our RAP extractor (`pega_zip_parser.py`). Both are read into the same internal structure.
2. **Map.** Every Pega element is translated by a fixed rule (sections 4–8 below).
3. **Write.** The converter writes a DMN 1.3 file with a decision table and a DRD diagram, which opens in Camunda Modeler.
4. **Validate.** The converter checks the file it wrote: unique ids, a cell count in every row that matches the columns, a hit policy and data types the target supports, and the Camunda 7 attributes when targeting Camunda 7.
5. **Report.** It returns JSON that lists anything a person must review, the assumptions it made, and how to call the decision from a BPMN process.

```
python .claude/skills/pega-decision-table-to-dmn-camunda8/scripts/convert_decision_table.py RULE.xml -o OUT.dmn
python .claude/skills/pega-decision-tree-to-dmn-camunda7/scripts/convert_decision_tree.py  RULE.xml -o OUT.dmn
```

| Exit code | Meaning |
|---|---|
| 0 | Converted, nothing to review. |
| 2 | Needs human review. No file is written unless `--allow-review` is passed. |
| 3 | Nothing to convert (an empty or placeholder Pega rule). |
| 1 | Error, for example the wrong rule type or a Pega layout the converter does not recognise. |

**Design principle:** when the converter meets something it cannot map with certainty, it **stops or flags it**. It never silently guesses. Every flag names the row or column and the reason.

### 2.1 When each exit code happens

The JSON report always says why: `review` lists each flagged item for exit 2, and `error` gives the message for exit 1. The Camunda 7 and Camunda 8 skills give the same codes for the same input.

#### Exit 2: converted, but a person must review it

The DMN file is written only with `--allow-review`. Fix the flagged cells in the DMN afterwards.

| # | Situation | Converter | Example | What the person does |
|---|---|---|---|---|
| R1 | A cell, result or column header uses a **Pega function** (`@...`) or a Java-style method call | table, tree | `@String.contains(.Name, "X")` | Write the FEEL equivalent (FEEL built-ins). |
| R2 | A cell or result uses a **ternary** `cond ? a : b` | table, tree | `.Amount > 5 ? "Y" : "N"` | Rewrite as `if … then … else …`. |
| R3 | A column header uses **`<current-value>`** | table | `<current-value> > .Limit` | Rewrite as a FEEL unary test using `?`. |
| R4 | A Return or Otherwise cell is **`Call OtherTable`** | table | `Call EscalationTable` | Convert the called table and replace the placeholder decision. |
| R5 | A tree branch action is **Call Decision Tree / Call Decision Table / Call Map Value** | tree | Call `IndiaRiskTable` | Same as R4. Map values must be converted by hand. |
| R6 | An action cell uses **shorthand** `+=`, `-=`, `*=`, `/=`, `%=` | table | `+= 1` | Confirm that the current value is passed in as an input (`Priority + 1`). |
| R7 | **Unquoted text where a number, boolean or date is expected** | table, tree | `High` in a number column | Correct the value or the column type. |
| R8 | A column carries an **unknown per-row list** (a Pega layout the converter has not seen) | table | an extra value list inside a condition column | Inspect it with `pega_dmn_common.py inspect` and report it so the mapping can be added. |
| R9 | A tree branch condition is **not a simple comparison** (a function from the allowed list, a when rule, CompareTwoValues) | tree | `.Score > .Threshold` | Check the generated boolean column's FEEL expression. |
| R10 | The tree's **Evaluate property** is an expression with a function or ternary | tree | Evaluate `@toUpperCase(.Country)` | Write the FEEL expression. |
| R11 | A **property-set entry has an unknown layout** | tree | a property set without a name field | Inspect and report it. |
| R12 | The tree has **`pyDefaultFunction`** set | tree | a default function configured on the tree | Decide how its effect should be expressed in DMN. |

#### Exit 3: nothing to convert

No DMN file is written. This is not an error.

| # | Situation | Converter | Example |
|---|---|---|---|
| E1 | The table has **no rows with content and no Otherwise value** | table | The Pega-supplied `pyGetActionFromIVAConfig` placeholders in our exports |
| E2 | The tree has **no branch that returns anything and no Otherwise value** | tree | A newly created, empty tree |

#### Exit 1: error, no DMN produced

| # | Situation | Converter | What to do |
|---|---|---|---|
| X1 | The file is **not readable Pega XML** (no `<pagedata>` or `<pegaRule>`, or malformed XML) | table, tree | Export the rule again, or re-run `pega_zip_parser.py`. |
| X2 | **Wrong rule type**, e.g. a tree passed to the table converter | table, tree | Use the other skill. |
| X3 | A condition column has **cell values but no property or expression** in its header | table | Fix the rule in Pega; the column has no subject to test. |
| X4 | A property-set (Actions) column has **values but no target property** | table | Fix the rule in Pega. |
| X5 | A **"Use range" column whose range-end list cannot be identified** | table | Pass `--range-end-property <name>` (find the name with `inspect`). |
| X6 | The table **returns no value and sets no property** | table | Nothing to output; check the rule in Pega. |
| X7 | **Two outputs get the same name** after cleaning (e.g. `.A.B` and `.A_B`) | table, tree | Pass `--output-name`. |
| X8 | An **unsupported hit policy** was requested (PRIORITY, OUTPUT ORDER or an unknown name) | table | Use UNIQUE, FIRST, ANY, RULE ORDER or COLLECT. |
| X9 | **`--aggregation` without `--hit-policy COLLECT`**, or with more than one output column | table | Correct the options. |
| X10 | A tree branch uses an **unsupported action** (an action name the converter does not know) | tree | Report the action name so it can be added. |
| X11 | **Evaluate** action without a property, or a **Call…** action without a target rule | tree | Fix the rule in Pega. |
| X12 | Tree **nesting deeper than 50 levels** | tree | Split the tree. |
| X13 | Flattening produces **more than 500 rules** (`--max-rules`) | tree | Raise `--max-rules`, or split the tree into several decisions linked in the DRD. |
| X14 | The **generated DMN fails its own validation** (should not happen) | table, tree | Report it as a converter bug, with the input file. |

> **Note:** a mistyped command-line option (for example `--hit-polcy`) also ends with code **2**. This comes from Python's argument parser, not from a review. In that case there is a usage message on screen and no JSON report.

---

## 3. Two real examples

### 3.1 Decision table: `UrgencyByAmount` (real Pega rule)

**In Pega:**

| Amount (condition) | Return |
|---|---|
| = 100 | 10 |
| = 200 | 20 |
| = 500 | 30 |
| Otherwise | (blank) |

**In Camunda DMN** (hit policy **FIRST**):

| | Amount (input) | result (output) | Annotation |
|---|---|---|---|
| 1 | `100` | `10` | Pega row 1 |
| 2 | `200` | `20` | Pega row 2 |
| 3 | `500` | `30` | Pega row 3 |

- The blank Otherwise produces no catch-all rule. When nothing matches, both Pega and Camunda return null.
- The DRD shows an Input Data node `Amount` feeding the decision, plus a Knowledge Source that records the Pega ruleset, version and class.
- Data types: Camunda 8 types `Amount` and the result as `number`. Camunda 7 types `Amount` as `double` and the result as `integer`.

### 3.2 Decision tree: `ConvertBackgroundImageHeight` (real Pega rule)

**In Pega:** the tree evaluates its input parameter:
- if value is `null` → return `""`
- if value is `""` → return `""`
- otherwise → return `"height: " + param.DecisionTreeInput + "px;"`

**In Camunda DMN** (hit policy **FIRST**):

| | DecisionTreeInput | result |
|---|---|---|
| 1 | `null` | `""` |
| 2 | `""` | `""` |
| 3 | `-` (any) | `"height: " + DecisionTreeInput + "px;"` |

Both outputs are in `docs/examples/camunda7/` and `docs/examples/camunda8/`.

---

## 4. Decision table: one-to-one mapping

### 4.1 Structure

| Pega | Camunda DMN | Notes |
|---|---|---|
| Decision Table rule | `<decision>` with a `<decisionTable>` | The rule name becomes the decision id (letters, digits and `_` only). |
| Condition column (property such as `.Amount`) | Input column; its input expression is `Amount` | The Pega property prefixes `.`, `Param.` and `Primary.` are dropped. |
| Condition column header label | Input label | |
| Column data type | Input `typeRef` | See §7. |
| Each row | One DMN rule, in the same order | |
| Row number | Rule annotation ("Pega row 3") | Lets you trace every DMN rule back to Pega. |
| Return column | First output column (`result`, or the Pega allowed-results property name) | |
| "Set property" (Actions) columns | One extra output column per property | |
| Otherwise row | Last rule, with every input set to `-` (match anything) | Added only if Otherwise has a value. |
| Description / usage | Decision description | |
| Ruleset, version, class, instance key | DRD Knowledge Source (provenance) | Documentation only; it does not affect execution. |
| Blank rows | Dropped | Pega ignores them too. |
| Empty columns | Dropped | Listed in the report. |

### 4.2 Condition cells

FEEL is the expression language Camunda uses in DMN cells.

| Pega cell | DMN cell (FEEL) | Meaning |
|---|---|---|
| blank | `-` | Matches anything. |
| `100` | `100` | Equals. |
| `Gold` (unquoted text) | `"Gold"` | Pega allows text without quotes; FEEL needs quotes. |
| `"Gold"` | `"Gold"` | |
| `> 100`, `<= 5` (on the cell or as the column operator) | `> 100`, `<= 5` | A cell operator overrides the column operator, as in Pega. |
| `!= Gold` | `not("Gold")` | |
| `null` | `null` | |
| `.Limit` (compare to another property) | `Limit` | |
| `20260131` in a Date column | `date("2026-01-31")` (C8) / `date and time("2026-01-31T00:00:00")` (C7) | Pega stores dates as yyyymmdd. |
| **Range** ("Use range"), 18 to 65 inclusive | `[18..65]` | `(` and `)` mark exclusive ends; a one-sided range becomes `> 18` or `<= 65`. |
| **OR in a cell** (Silver OR Platinum) | `"Silver", "Platinum"` | A FEEL comma list means OR. |
| Pega function (`@String.contains(...)`), ternary `? :` | **Flagged for review** | There is no automatic FEEL equivalent; it must be rewritten by hand. |
| Column header containing `<current-value>` | **Flagged for review** | Rewritten by hand as a FEEL test using `?`. |

### 4.3 Results and actions

| Pega | DMN | Notes |
|---|---|---|
| Return a constant (`"Approve"`, `10`, `true`) | Output `"Approve"`, `10`, `true` | |
| Return a property (`.Score`) | Output `Score` | The value must be supplied as process data. |
| Return an expression (`"a" + .B`) | Translated FEEL (`"a" + B`) | See §8. |
| Return `Call OtherTable` | Output references decision `OtherTable`, plus a DRD **required decision** link and a placeholder decision | Flagged: convert `OtherTable` as well, then replace the placeholder. |
| Action cell sets a property to a value | Value in that property's output column | |
| Action shorthand `+= 1`, `-= n`, `*=`, `/=`, `%=` | `Priority + 1`, … | Flagged: DMN cannot update a variable in place, so the current value must be passed in as an input. |
| Allowed results list | `outputValues` on the result column | Camunda then rejects any other result value. |
| Property sets attached to an allowed result | Filled in on every row that returns that result | |
| Preset properties (set before rows run) | Used in any row that leaves that property empty | |
| "Allowed to return values" switched off | No result column, only the property outputs | |

### 4.4 Hit policy: the most important decision

| Pega behaviour | DMN hit policy | Why |
|---|---|---|
| Default: check rows top to bottom, stop at the first match | **FIRST** | This is exactly Pega's behaviour. **UNIQUE is not used**, because Pega rows may overlap and UNIQUE would fail at runtime when two rows match. |
| "Evaluate all rows" (actions only, no return value) | **RULE ORDER** | Every matching row applies, in order. In Pega later rows overwrite earlier ones, so the process takes the last list element. |
| The author really means "add up / min / max / count the matches" | **COLLECT** + SUM / MIN / MAX / COUNT | Only on explicit request (`--hit-policy COLLECT --aggregation SUM`); allowed with one output only. |
| Rows proven never to overlap | UNIQUE / ANY | Only on explicit request; never inferred. |
| — | PRIORITY, OUTPUT ORDER | Never generated: neither the Camunda 7 nor the Camunda 8 docs list them as supported. |

---

## 5. Decision tree: one-to-one mapping

### 5.1 Strategy: flatten the tree into an ordered table

A Pega tree is a nested set of if/else branches. DMN has no tree, so **every path from the root to a result becomes one row**, kept in Pega's top-to-bottom order, with hit policy **FIRST**.

Example:

```
Pega tree                                   DMN rows (FIRST)
if Country = "US"                           1  Country="US", Amount>1000 → "High"
    if Amount > 1000  → return "High"       2  Country="US", Amount -    → "Low"
    otherwise         → return "Low"        3  Country="IN"              → "Medium"
if Country = "IN"     → return "Medium"     4  (anything)                → "Unknown"
otherwise             → return "Unknown"
```

This is equivalent to Pega's behaviour because:
- a child row repeats every condition of its parent, so it only fires when the parent would have been entered;
- rows are in Pega order and FIRST stops at the first match;
- a branch with no matching child falls through to the next sibling and finally the Otherwise, exactly as in Pega.

### 5.2 Mapping table

| Pega tree element | DMN | Notes |
|---|---|---|
| Tree rule | `<decision>` with a `<decisionTable hitPolicy="FIRST">` | Always FIRST. UNIQUE or ANY would break the parent/child overlap. |
| Configuration "Evaluate property" | First input column | |
| No Evaluate property (the tree tests its input parameter) | Input `DecisionTreeInput`, typed from Pega's input type | Rename with `--input-name`. |
| Branch test `value is null`, `= ""`, `= "US"` | `null`, `""`, `"US"` | |
| Branch test `> 1000`, `!= "London"` | `> 1000`, `not("London")` | |
| Branch condition that is a function, a when rule, or a comparison of two values | Extra boolean input column holding the translated expression; the cell is `true` | Flagged so a person can verify the expression. |
| **Return** | A row's output | |
| **Continue** (nested branch) | Child rows inherit the parent's condition | |
| **Evaluate** (switch to testing another property) | Child rows test a new input column | |
| **Otherwise** inside a branch | A row with only the branch's conditions | |
| **Otherwise** at the bottom | Last row, all inputs `-` | |
| **Call Decision Tree / Table / Map Value** | DRD required decision + placeholder; the row output references it | Flagged: convert the called rule as well. |
| **Take Action** | Output `""` plus the property outputs | Pega's Take Action also returns `""`. |
| Property sets on a branch | One extra output column per property | |
| Same value tested twice on one path | A second column, e.g. `Country (2)` | A DMN cell holds one test per column. |
| Very large trees | Stops above 500 rows (`--max-rules`) | Recommended fix: split big branches into separate decisions linked in the DRD. |

---

## 6. DRD (Decision Requirements Diagram)

Each output file contains a diagram, not just a table.

| DRD element | Created from | Purpose |
|---|---|---|
| **Decision** | The converted table or tree | Executes. |
| **Input Data** | Every input that is a plain variable name (`Amount`, `Customer.Age`) | Shows which process data the decision needs. Documentation only. |
| **Required decision** link | `Call X` in a table, Call… actions in a tree | Camunda evaluates X first and makes its result available. |
| **Knowledge Source** | Pega ruleset, version, class, instance key | Audit trail back to the Pega source. Documentation only. |
| Business Knowledge Model | Not generated | Add by hand if a Pega function or when rule is shared by many decisions. |

---

## 7. Data types

| Pega type | Camunda 8 `typeRef` | Camunda 7 `typeRef` |
|---|---|---|
| Text, Identifier, Password | `string` | `string` |
| Integer, Decimal, Double | `number` | input: `double`; output: `integer`, `long` or `double`, chosen from the values in that column |
| TrueFalse | `boolean` | `boolean` |
| Date | `date` | `date` (in Camunda 7 this type holds date **and** time) |
| DateTime | `dateTime` | `date` |
| TimeOfDay | `time` | no type (untyped) |
| Page or unknown | `Any` | no type (untyped) |
| (Pega has no duration type) | `dayTimeDuration` / `yearMonthDuration` only by hand | not available |

Output types are inferred from the values: all numbers → number, all true/false → boolean, otherwise string.

---

## 8. Expression translation (Pega → FEEL)

| Pega | FEEL |
|---|---|
| `.Prop`, `.Page.Prop` | `Prop`, `Page.Prop` |
| `Param.x`, `Primary.x` | `x` |
| `&&`, `\|\|` | `and`, `or` |
| `==` | `=` |
| `!x`, `!(a)` | `not(x)`, `not(a)` |
| `"a" + .B` | `"a" + B` |
| `@Function(...)`, Java method calls, `cond ? a : b` | **Flagged**: rewrite by hand with FEEL built-ins or `if … then … else …` |

Text inside quotes is never changed by the translation.

---

## 9. Camunda 7 vs Camunda 8: what changes in the output

The business logic is identical. Only these platform details differ:

| Topic | Camunda 7 output | Camunda 8 output |
|---|---|---|
| Expression language | Every output entry is marked `expressionLanguage="feel"`, because Camunda 7 reads output entries as JUEL by default | FEEL only; nothing to mark |
| Data types | `integer`, `long`, `double`, `date`, … (see §7) | `number`, `date`, `dateTime`, `time`, … |
| Date literals | `date and time("2026-01-31T00:00:00")` | `date("2026-01-31")` |
| History retention | `camunda:historyTimeToLive="180"` on every decision (mandatory since 7.20; change with `--history-ttl`) | Not applicable |
| Modeler platform stamp | `Camunda Platform` 7.20.0 | `Camunda Cloud` 8.6.0 |
| Calling from a BPMN Business Rule Task | `camunda:decisionRef`, `camunda:resultVariable`, `camunda:mapDecisionResult` | `zeebe:calledDecision` (`decisionId`, `resultVariable`) |
| JUEL / Groovy / Java beans | Never generated, so a Camunda 7 migration can later move to Camunda 8 unchanged in logic | Not available |

The full 21-point comparison is in `docs/camunda7-vs-camunda8-dmn.md`.

---

## 10. Calling the migrated decision from a process

Every conversion report contains a `processBinding` block, so the BPMN task can be wired without guesswork.

**Camunda 7:** the report names the correct result mapper.

| Converted decision | `camunda:mapDecisionResult` | The process variable holds |
|---|---|---|
| FIRST / UNIQUE / ANY, one output | `singleEntry` | the value |
| FIRST / UNIQUE / ANY, several outputs | `singleResult` | a map of output name → value |
| RULE ORDER / COLLECT, one output | `collectEntries` | a list of values |
| RULE ORDER / COLLECT, several outputs | `resultList` | a list of maps |
| COLLECT with an aggregation | `singleEntry` | the number |

**Camunda 8:** there is no mapper. The report states what `resultVariable` will contain: a value, an object, a list, or a number, depending on the same rules.

---

## 11. What is deliberately not migrated

| Pega feature | Why | What to do |
|---|---|---|
| Circumstancing ("Redirect this rule", circumstanced versions) | DMN has no rule variants by circumstance | Convert each circumstanced version as its own decision and choose between them in the process. |
| Delegation settings | A Pega authoring and UI concept | None needed. |
| Excel export / import | A Pega authoring feature | Camunda Modeler edits DMN directly. |
| Show Conflicts / Show Completeness | Pega design-time checks | Camunda's UNIQUE hit policy can surface overlaps at runtime if wanted. |
| Rule availability, ruleset versioning | Pega deployment concepts | Recorded in the DRD Knowledge Source; use Camunda deployment versioning. |
| Pega functions (`@...`) inside cells | No automatic equivalent | Flagged per cell; rewrite in FEEL. |

---

## 12. Confidence: what has been proven

| Area | Status |
|---|---|
| Single-condition decision table (`UrgencyByAmount`) | ✔ **Verified on a real Pega export**. The Pega View XML and the RAP extractor output produce identical DMN. |
| Decision tree with null / empty tests and an expression Otherwise (`ConvertBackgroundImageHeight`) | ✔ **Verified on a real Pega export** |
| Empty or stub Pega tables | ✔ Verified; correctly reported as "nothing to convert" |
| Ranges, OR cells, cell operators, Call, shorthand actions, Evaluate all rows, allowed results, presets | ◐ Built from Pega documentation and tested with sample files; **not yet seen in a real export** |
| Tree Continue, Evaluate, Call, Take Action, branch Otherwise | ◐ Same as above |
| Deployment to a real Camunda 7 / Camunda 8 engine | ✘ Not yet done; the files pass our own structural validation |

25 automated tests cover all of the above (`python -m unittest discover -s tests -v`).

**Recommended next step:** export real Pega rules that use the ◐ features, add them to the tests, and run the same inputs through Pega and Camunda to compare results side by side.

---

## 13. Questions a manager or client is likely to ask

**Is the conversion done by AI?**
No. The mapping is done by Python scripts with fixed rules, so the same Pega rule always produces the same DMN. The AI assistant only runs the script and helps a person resolve flagged items.

**How do we know the Camunda decision behaves like the Pega one?**
- **Rule order:** rows keep Pega's order, and FIRST reproduces Pega's "first match wins".
- **Traceability:** every DMN row carries a "Pega row N" annotation.
- **Validation and flags:** the file is validated after it is written, and anything that cannot be mapped exactly is flagged rather than guessed.
- **Final proof:** run identical inputs through both systems and compare the outputs.

**Why is the hit policy FIRST and not UNIQUE?**
Pega lets rows overlap and takes the first match. UNIQUE would throw a runtime error the moment two rows match, so FIRST is the only faithful choice.

**Why does a tree become a table?**
DMN has no tree element. A flattened table with FIRST order gives exactly the same answers, is easier to read in Camunda Modeler, and every row is traceable to a Pega branch.

**What happens when one Pega rule calls another?**
The call becomes a link in the DRD. The called rule is converted separately and plugged in, and the report lists every such call.

**What needs manual work?**
Only flagged items: Pega functions, `<current-value>` headers, shorthand actions such as `+= 1`, and calls to other rules. The report lists each one with its row and column.

**Can we switch from Camunda 7 to Camunda 8 later?**
Yes. The logic is identical. Re-run the Camunda 8 skill on the same Pega XML; no hand edits are needed.

**What is not migrated?**
Circumstancing, delegation, Excel import/export and Pega's conflict checks. These are authoring features with no DMN equivalent (§11).

---

## 14. Related documents

| Document | Content |
|---|---|
| `docs/pega-to-dmn-mapping.md` | Technical mapping reference (Pega XML field → DMN element) |
| `docs/camunda7-vs-camunda8-dmn.md` | Full Camunda 7 vs 8 comparison and how each difference is handled |
| `<skill>/references/mapping.md` | Per-skill mapping reference used by the AI assistant |
| `docs/examples/camunda7/`, `docs/examples/camunda8/` | DMN generated from the two real Pega rules |
| `tests/` | Automated tests and sample Pega rules |
