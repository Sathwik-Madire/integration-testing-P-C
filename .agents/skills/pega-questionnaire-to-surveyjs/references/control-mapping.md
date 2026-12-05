# Pega control -> SurveyJS mapping

Source of truth: `scripts/control_map.json`. `verified` = seen in a real export and rendered.

| Pega (Constellation / legacy / PegaQ) | SurveyJS | Notes |
|---|---|---|
| TextInput / pxTextInput / Freeform(Text) | `text` | `maxLength` from property |
| TextArea / pxTextArea / Freeform(TextArea) | `comment` | |
| RichText / pxRichTextEditor | `comment` | formatting not kept (add a rich-text widget if needed) |
| Email / pxEmail | `text` inputType email + email validator | also when property `pyEditValidate=ValidEmailAddress` |
| Phone, URL | `text` inputType tel / url | |
| Integer / pxInteger, Decimal / pxNumber, Currency, Percentage | `text` inputType number (`step` 1 / 0.01) | currency code -> description |
| Date / pxDateTime, DateTime, Time | `text` inputType date / datetime-local / time | |
| Checkbox / pxCheckbox / TrueFalse property | `boolean` | Pega stores "true"/"false" strings: conditions compare booleans |
| Dropdown / pxDropdown / Dropdown Menu, Picklist | `dropdown` | choices: property PromptList -> FieldValues -> data page (`choicesByUrl`) |
| RadioButtons / Radio Buttons | `radiogroup` | Pega Survey scores -> `pegaScores` (see `computeScore`) |
| AutoComplete | `dropdown` + `searchEnabled` | |
| MultiSelect | `tagbox` | |
| Check Boxes (PegaQ) | `checkbox` | |
| Slider, Rating, Attachment/File, Signature | `text` range, `rating`, `file`, `signaturepad` | |
| Show Display Text Only (PegaQ), paragraph | `html` | |
| Complex question: radio-button matrix | `matrix` (rows x columns) | |
| Complex question: table / dynamic rows | `matrixdynamic` / `paneldynamic` | |
| Embedded page view (`reference` + authorContext) | `panel`, names `Page.Prop` | runtime converts to nested Camunda variables |
| SimpleTableSelect read-only / repeat grid | `matrixdynamic` readOnly | rows from case list or data page |
| SimpleTableSelect single / multi | `dropdown` / `tagbox` + `choicesByUrl` | |
| Group / FieldGroup / Region with heading | `panel` | |
| FileUtility, Followers, Stakeholders, Pulse, Todo | not a field | case/portal widget (reported in forms.json) |

## Config -> SurveyJS
| Pega | SurveyJS |
|---|---|
| `required: true` / pyRequired | `isRequired` |
| `required: "@E ..."` / `"@W When"` | `requiredIf` |
| `visibility` / legacy visible-when | `visibleIf` |
| `readOnly: true` / pyEditOptions Read-only | `readOnly` |
| `readOnly`/`disabled` with condition | `enableIf: !(cond)` |
| `helperText`, `placeholder` | `description`, `placeholder` |
| `NumCols: 2` | `startWithNewLine` alternating |
| starts/ends-with conditions | `pegaStartsWith()` / `pegaEndsWith()` (registered by `surveyRuntime.js`) |

## Pega Survey alias tables
`convert_questionnaires.py` -> `PQ = dict(...)` lists candidate property names per concept (question text, answer mode,
answer property, answers, scores, columns...). Pega's docs describe the answer modes (Freeform with Text/TextArea/Date/
DateTime format, Radio Buttons, Dropdown Menu, Dynamic Dropdown Menu, Checkbox, File, Show Display Text Only, Custom
Section; complex: Free form, Check Boxes, Radio Buttons with header columns, Table) but not the stored property names.
When a real export arrives, `pegaq_discovery.json -> not_understood` tells you which names to add.
