# Pega template -> JSX conversion (scripts/pega_html.py)

| Pega source | Generated JSX | Notes |
|---|---|---|
| `<pega:reference name=".FirstName"/>` | `{fmt(get(d, "FirstName"))}` | value HTML-escaped by React |
| `<p:r n=".X"/>`, `<<.X>>`, `&lt;&lt;.X&gt;&gt;`, `{.X}` | same | older syntaxes normalised first |
| `.Page.Prop`, `.List(1).Prop` | `get(d, "Page.Prop")`, `get(d, "List.0.Prop")` | |
| `Param.X` | `get(params, "X")` | |
| `<pega:when test="WhenRule">A</pega:when><pega:otherwise>B</pega:otherwise>` | `{when("WhenRule", d, params) ? (<>A</>) : (<>B</>)}` | When rule -> `conditions.js` |
| `<pega:when test=".Prop">` | `{present(get(d,"Prop")) ? ... : null}` | property-exists form |
| `<pega:forEach name=".Items">... $this.X ...` | `{list(get(d,"Items")).map((item1, i1) => ...)}` | `$this.X` -> `get(item1,"X")` |
| `<pega:withEmbedded name=".Address"> .Street` | `{((page2) => ...)(get(d,"Address") \|\| {})}` | |
| `<pega:include name="Footer"/>` | `<FragFooter data={d} params={params} when={when} />` | from Rule-Corr-Fragment |
| `class`, `colspan`, `cellpadding`, `style="a:b"` | `className`, `colSpan`, `cellPadding`, `style={{ a: "b" }}` | unknown attrs passed through |
| `<style>css</style>` | `<style dangerouslySetInnerHTML={{ __html: "css" }} />` | CSS byte-exact |
| text | `{"text"}` when it has newlines/edge spaces/special chars | keeps whitespace exactly |
| `<!-- -->`, `<script>`, `onclick` | dropped | reported in issues.json |
| `mode=`/`format=` on reference | ignored | formatting centralised in `_helpers.js fmt()` |

Subjects: the activity's `Param.Subject` expression (resolved through earlier Property-Set steps under the same When)
-> JS template literal in `index.js` (`subjects[sendId]`). Recipients: `To` param resolved the same way
(`.EmailId` -> variable, `"a@b"` -> literal, `PartyRole` -> `pyWorkParty(<role>).pyEmail1`).

Known limits: Pega display formats (currency/date patterns) are not reproduced automatically - adjust `fmt()`;
`pega:when java="<%= ... %>"` needs a hand-written entry in `conditions.js` (reported).
