# JUEL → FEEL: what the translator produces

Every row below is real output of `.claude/skills/migrate-pipeline/scripts/c7c8/juel.py` (`translate(...)`); `review` = the result carries `review=True` (a person checks it). Pairs for the first five also appear in `tests/test_juel.py`. "FEEL semantics" notes are UNVERIFIED against docs.camunda.io unless a URL is given: use the `camunda-feel` skill before relying on them.

| JUEL | FEEL | review |
|---|---|---|
| `${approved}` | `approved` | no |
| `${not approved}`, `${!approved}` | `not(approved)` | no |
| `${loanAmount > 1000 && status == "OPEN"}` | `loanAmount > 1000 and status = "OPEN"` | no |
| `${a eq b}`, `${a ne b}`, `${a lt b}`, `${a ge b}` | `a = b`, `a != b`, `a < b`, `a >= b` | no |
| `${approved ? 'yes' : 'no'}` | `if approved then "yes" else "no"` | no |
| `${empty comment}` | `comment = null or (if comment instance of string then comment = "" else if comment instance of list then count(comment) = 0 else false)` | no |
| `${items[0]}` | `items[1]` (FEEL lists are 1-based) | no |
| `${i % 2 == 0}`, `${x mod 2}` | `modulo(i, 2) = 0`, `modulo(x, 2)` | no |
| `${amount div 4}` | `amount / 4` | no |
| `${m['key']}` | `m.key` | no |
| `${'Order ' + id}` | `"Order " + string(id)` | yes |
| `Hello ${name}!` (text with embedded expression) | `"Hello " + string(name) + "!"` | n/a |
| `${name.toUpperCase()}` | `upper case(name)` | yes |
| `${name.length()}` | `string length(name)` | yes |
| `${name.contains('x')}` | `contains(name, "x")` | yes |
| `${name.startsWith('x')}` | `starts with(name, "x")` | yes |
| `${now()}` | `now()` | yes |
| `${amount * 2}`, `#{x}` | `amount * 2`, `x` | no |

Also mapped by the translator code (not exercised above): `trim`, `toLowerCase`, `endsWith`, `equals`, `size()` (see `.claude/skills/migrate-pipeline/scripts/c7c8/juel.py`, class `_Emitter`).

## Gotchas to check on every review row
- No implicit type coercion: numbers concatenated to strings need `string(x)` (the translator adds it).
- Lists are 1-based; a variable index `list[i]` needs `[i + 1]`: check by hand.
- `if` needs `else`.
- `${execution.processBusinessKey}` has no FEEL form (std §5.2): pass the key as a variable.
- Plain text without `${` is a literal: the translator returns `literal` and nothing is changed.
