# Activity conversion model

Tags: [export] seen in a real archive (HSBC and BankProc RAPs); [doc] Pega help; [inferred] derived from export values, not documented; [choice] a decision of the converter.

## Contents
1. Where the steps are stored
2. Step fields the converter reads
3. Method by method
4. Expressions
5. Runtime model
6. Not converted

## 1. Where the steps are stored
`Rule-Obj-Activity` -> `pySteps` (list of `Embed-ActivitySteps`). [export] The parser keeps every activity's normalised steps in the category `activity_logic`
(`name`, `class`, `ruleset`, `steps`); the old `integration_activities` category still lists only the activities that call integrations.

## 2. Step fields the converter reads
| Field | Meaning |
|---|---|
| `pyStepsActivityName` | method (`Property-Set`, `Obj-Save`, `Call <Activity>`, `Connect-REST`, `Java`) [export] |
| `pyStepsObjectName` | step page (empty = primary) [export] |
| `pyStepsCallParams` | method parameters (minus UI metadata) [export] |
| `pyParamArray` rows `PropertiesName` / `PropertiesValue` | Property-Set assignments [export] |
| `pyStepsPreCondition` + `pyStepsPreCondParams` (`...When`, `...WhenTrue`, `...WhenFalse`) | precondition: when expression or when-rule name, actions per branch [export]; `1` exit, `2` continue, `3` skip [inferred] |
| `pyStepsTransition` + `pyStepsTransParams` | transition; `StepStatusFail` -> `1` is the only one converted [export / inferred] |
| `pyStepsRepeatDef` | for-each (`PROPERTYLIST`, `EMBEDDED`) [export] |
| `pyStepsJavaSource` | the Java of a Java step [export] |
| `pySteps` inside a step | block of sub-steps [export] |
| `pyPassCurrentParameterPage` | the call passes the current parameter page [export] |

## 3. Method by method
| Method | Python |
|---|---|
| Property-Set | `clip.set(target, value, step_page)` per row; targets `.prop`, `Param.X`, `Local.X`, `Primary.a(2).b`, `<Page>.prop` |
| Page-New / Page-Remove / Page-Copy | `clip.page_new(name, NewClass)`, `page_remove`, `page_copy(CopyFrom, CopyInto)` |
| Obj-Open-By-Handle | `store.open_by_handle(handle)` onto the step page (primary when none); not found raises `LookupError` |
| Obj-Browse | `store.browse(ObjClass, MaxRecords)` into `<PageName>.pxResults(n)` |
| Obj-Save / Commit | `store.save(class, page, now=WriteNow)` / `store.commit()`; class from Page-New/open or the Clipboard's primary class |
| Call X | X in the archive: `clip.call(activity_X, step_page, params, pass_params)`; otherwise `hooks.externals["X"]` |
| Connect-* | `hooks.connectors[method]` |
| Queue-For-Processing | `hooks.queue` (bound by `handlers.py` to `queueproc_c7_24_worker.enqueue`) |

Call parameters are text; a value written as a path (`Param.x`, `.x`, `Page.x(1).y`) is a reference when it starts with `.`, `Param.`, `Local.`, `Primary.` or an existing page name, otherwise it is the literal text. [choice]

## 4. Expressions
Literals (`"text"`, numbers, true/false/null), property paths, `+` (text concatenation when either side is text), `- * /`, `== != < > <= >=`, `&& || !`, parentheses,
`@String.equals/equalsIgnoreCase/length/trim/toUpperCase/toLowerCase/contains`, `PageExists("Page")`. A bare name in a precondition (`Valid`) is a when-rule name (hook).
Anything else (for example `@pzSplit`, `@(Lib:Class).method`, `[WorkStatus:Param.x]`) makes the step NotConverted with the text in the message.

## 5. Runtime model
`pega_runtime.Clipboard(primary, primary_class, params, store, hooks)`: pages are dicts; page lists and value lists are Python lists indexed from 1 in paths.
`Store` is an SQLite table of JSON documents (class, `pzInsKey`) - a stand-in for the Pega database. `Hooks` holds your callables. `run(fn, clip)` ends an activity on `ActivityExit`.

## 6. Not converted (the generated code raises `NotConverted`)
Java steps (source shown), for-each repeats, step blocks, jumps and other transitions, other expressions and functions, Obj-Open (key properties are set on the step page and the
rule does not store them), Property-Remove (the rule does not store which property), Property-Set-Stream (correspondence), every other method.
