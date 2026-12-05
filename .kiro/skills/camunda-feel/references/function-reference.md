# FEEL Built-in Function Reference

Built-in functions available in Camunda 8 FEEL expressions (Scala FEEL engine), organized by category as in the Camunda docs (`components/modeler/feel/builtin-functions/`). Functions marked *(Camunda extension)* are not part of the DMN standard. Every function and signature below was checked against the Camunda 8 docs; if a function is not listed here, verify it with `c8ctl feel evaluate` before using it.

## Contents

- Core Syntax Quick Reference
- String Functions
- Numeric Functions
- Boolean Functions
- List Functions
- Context Functions
- Conversion Functions
- Temporal Functions
- Range Functions
- Connector-only functions

## Core Syntax Quick Reference

**Data types**: numbers (`1`, `1.5`), strings (`"hello"`), booleans (`true`/`false`), `null`, dates (`date("2024-01-15")`), times (`time("14:30:00")`), date-times (`date and time("2024-01-15T14:30:00")`), durations (`duration("P1D")`), lists (`[1, 2, 3]`), contexts (`{name: "Alice"}`), ranges (`[1..10]`).

**Operators**: `+`, `-`, `*`, `/`, `**`, `=`, `!=`, `<`, `>`, `<=`, `>=`, `and`, `or`, `not()`, `between x and y`, `in`.

```feel
if score >= 80 then "A" else if score >= 60 then "B" else "C"
for x in [1, 2, 3] return x * 2
every x in items satisfies x.price > 0
some x in items satisfies x.status = "urgent"
```

**Lists**: 1-based indexing `list[1]`, negative `list[-1]`; filter `items[price > 100]`; projection `items.name` extracts `name` from each item.

**Contexts**: property access `customer.name`; `get value(ctx, "key")`, `get entries(ctx)`, `context put(ctx, "key", value)`, `context merge(ctx1, ctx2)`.

## String Functions

- `substring(string, start position, length?)` - Extract substring (1-based; negative start counts from the end). `substring("hello", 2, 3)` -> `"ell"`
- `string length(string)` - Length of string. `string length("hello")` -> `5`
- `upper case(string)` / `lower case(string)` - Change case. `upper case("hello")` -> `"HELLO"`
- `substring before(string, match)` - Part before the first occurrence. `substring before("hello world", " ")` -> `"hello"`
- `substring after(string, match)` - Part after the first occurrence. `substring after("hello world", " ")` -> `"world"`
- `contains(string, match)` - `contains("hello world", "world")` -> `true`
- `starts with(string, match)` - `starts with("hello", "hel")` -> `true`
- `ends with(string, match)` - `ends with("hello", "lo")` -> `true`
- `matches(input, pattern, flags?)` - Regex test. `matches("foobar", "^fo*b")` -> `true`
- `replace(input, pattern, replacement, flags?)` - Regex replace of all matches. `replace("hello", "l", "r")` -> `"herro"`
- `split(string, delimiter)` - Split by a regex delimiter. `split("a,b,c", ",")` -> `["a", "b", "c"]`
- `extract(string, pattern)` *(Camunda extension)* - All regex matches as a list
- `trim(string)` *(Camunda extension)* - Remove leading and trailing whitespace
- `uuid()` *(Camunda extension)* - Random 36-character UUID string
- `to base64(value)` / `from base64(value)` *(Camunda extension)* - Base64 encode / decode a string
- `is blank(string)` *(Camunda extension)* - `true` if empty or whitespace only

## Numeric Functions

- `decimal(n, scale)` - Round at the given scale (half-even). `decimal(1/3, 2)` -> `.33`, `decimal(1.5, 0)` -> `2`
- `floor(n, scale?)` - Round down. `floor(1.5)` -> `1`, `floor(-1.5)` -> `-2`
- `ceiling(n, scale?)` - Round up. `ceiling(1.5)` -> `2`, `ceiling(-1.5)` -> `-1`
- `round up(n, scale)` - Round away from zero. `round up(1.121, 2)` -> `1.13`
- `round down(n, scale)` - Round toward zero. `round down(1.121, 2)` -> `1.12`
- `round half up(n, scale)` - `round half up(5.5, 0)` -> `6`
- `round half down(n, scale)` - `round half down(5.5, 0)` -> `5`
- `abs(number)` - `abs(-5)` -> `5`
- `modulo(dividend, divisor)` - `modulo(10, 3)` -> `1`
- `sqrt(number)` - `sqrt(16)` -> `4`
- `log(number)` - Natural logarithm
- `exp(number)` - e raised to the power
- `odd(number)` / `even(number)` - `odd(3)` -> `true`, `even(4)` -> `true`
- `random number()` *(Camunda extension)* - Random number between 0 and 1

## Boolean Functions

- `not(negand)` - `not(true)` -> `false`
- `is defined(value)` *(Camunda extension)* - `false` if the value is `null` (or the variable does not exist)
- `get or else(value, default)` *(Camunda extension)* - `get or else(null, "fallback")` -> `"fallback"`
- `assert(value, condition, cause?)` *(Camunda extension)* - Returns `value` if `condition` is true, otherwise fails the evaluation (creates an incident) with `cause`. `assert(x, x != null, "x required")`

## List Functions

- `list contains(list, element)` - `list contains([1, 2, 3], 2)` -> `true`
- `count(list)` - `count([1, 2, 3])` -> `3`
- `min(list)` / `max(list)` - `min([5, 3, 9])` -> `3`
- `sum(list)` / `product(list)` - `sum([1, 2, 3])` -> `6`, `product([2, 3, 4])` -> `24`
- `mean(list)` - `mean([1, 2, 3])` -> `2`
- `median(list)` / `stddev(list)`
- `mode(list)` - Most frequent values, as a list. `mode([6, 1, 9, 6, 1])` -> `[1, 6]`
- `all(list)` / `any(list)` - `all([true, false])` -> `false`, `any([true, false])` -> `true`
- `sublist(list, start position, length?)` - 1-based. `sublist([1, 2, 3], 1, 2)` -> `[1, 2]`
- `append(list, items...)` - `append([1, 2], 3)` -> `[1, 2, 3]`
- `concatenate(lists...)` - `concatenate([1, 2], [3, 4])` -> `[1, 2, 3, 4]`
- `insert before(list, position, newItem)` - 1-based position
- `remove(list, position)` - 1-based position
- `reverse(list)` - `reverse([1, 2, 3])` -> `[3, 2, 1]`
- `index of(list, match)` - All matching positions. `index of([1, 2, 3, 2], 2)` -> `[2, 4]`
- `union(lists...)` - Merge lists without duplicates. `union([1, 2], [2, 3])` -> `[1, 2, 3]`
- `distinct values(list)` - `distinct values([1, 2, 2, 3])` -> `[1, 2, 3]`
- `duplicate values(list)` *(Camunda extension)* - Values that occur more than once
- `flatten(list)` - `flatten([[1, 2], [3, [4]]])` -> `[1, 2, 3, 4]`
- `sort(list, precedes)` - `sort([3, 1, 2], function(x, y) x < y)` -> `[1, 2, 3]`
- `string join(list, delimiter?, prefix?, suffix?)` *(the delimiter variants are Camunda extensions)* - `string join(["a", "b", "c"], ",")` -> `"a,b,c"`; `null` items are ignored
- `is empty(list)` *(Camunda extension)* - `is empty([])` -> `true`
- `partition(list, size)` *(Camunda extension)* - Consecutive sublists of `size`

There is no `intersection()`, `first()` or `last()` function. Use a filter (`list[item = x]`), `list[1]` / `list[-1]`, or `some`/`every` instead.

## Context Functions

- `get value(context, key)` / `get value(context, keys)` - `get value({a: 1}, "a")` -> `1`; `keys` is a path list for nested contexts
- `get entries(context)` - `get entries({a: 1, b: 2})` -> `[{key: "a", value: 1}, {key: "b", value: 2}]`
- `context put(context, key, value)` / `context put(context, keys, value)` - `context put({a: 1}, "b", 2)` -> `{a: 1, b: 2}`
- `context merge(contexts)` - Takes a **list** of contexts; later entries win. `context merge([{a: 1}, {b: 2}])` -> `{a: 1, b: 2}`
- `context(entries)` - Build a context from a list of `{key, value}` contexts (inverse of `get entries`)

## Conversion Functions

- `string(from)` - `string(123)` -> `"123"`
- `number(from, grouping separator?, decimal separator?)` - `number("1 500.5", " ", ".")` -> `1500.5`
- `date(from)` / `date(year, month, day)` - `date("2024-01-15")`, `date(2024, 1, 15)`
- `time(from)` / `time(hour, minute, second, offset?)` - `time("14:30:00")`
- `date and time(from)` - `date and time("2024-01-15T14:30:00")`
- `date and time(date, time)` - Combine a date (or date-time) with a time
- `date and time(date, timezone)` *(Camunda extension)* - Convert to the given timezone. `date and time(now(), "Z")`
- `duration(from)` - `duration("P1D")`, `duration("PT2H30M")`
- `years and months duration(from, to)` - `years and months duration(date("2011-12-22"), date("2013-08-24"))` -> `duration("P1Y8M")`
- `from json(value)` / `to json(value)` *(Camunda extension)* - Parse / serialize a JSON string

These are **required, not optional**, when combining values across types — FEEL does not auto-coerce in arithmetic. `"user-" + userId` (number) silently evaluates to `null` with a `Can't add 'N' to 'Y'` warning. See `common-patterns.md` § Type Coercion Pitfalls.

## Temporal Functions

- `now()` - Current date-time (cluster default timezone)
- `today()` - Current date
- `day of week(date)` - English day name. `day of week(date("2019-09-17"))` -> `"Tuesday"`
- `day of year(date)` - `day of year(date("2019-09-17"))` -> `260`
- `week of year(date)` - ISO 8601 week. `week of year(date("2019-09-17"))` -> `38`
- `month of year(date)` - English month name. `month of year(date("2019-09-17"))` -> `"September"`
- `last day of month(date)` *(Camunda extension)* - `last day of month(date("2022-10-01"))` -> `date("2022-10-31")`
- `abs(duration)` - `abs(duration("-PT5H"))` -> `duration("PT5H")`

### Temporal properties (not functions)

FEEL has **no** `year()`, `month()`, `day()`, `hour()`, `minute()` or `second()` functions. Read components with property access instead:

| Property | Applies to | Result |
|---|---|---|
| `.year`, `.month` (1-12), `.day` (1-31) | date, date-time | number |
| `.weekday` (1-7, 1 = Monday) | date, date-time | number |
| `.hour` (0-23), `.minute`, `.second` | time, date-time | number |
| `.time offset`, `.timezone` | time, date-time | duration / string or `null` |
| `.days`, `.hours`, `.minutes`, `.seconds` | days-time duration | number |
| `.years`, `.months` | years-months duration | number |

```feel
date("2020-04-06").year                 // 2020
date("2020-04-06").weekday              // 1
time("08:00:00").hour                   // 8
duration("PT2H30M").minutes             // 30
years and months duration(date(birthday), today()).years
```

## Range Functions

All accept points and/or ranges (e.g. `[1..10]`, `(date("2024-01-01")..date("2024-12-31")]`):

- `before(a, b)`, `after(a, b)`
- `meets(range1, range2)`, `met by(range1, range2)`
- `overlaps(range1, range2)`, `overlaps before(range1, range2)`, `overlaps after(range1, range2)`
- `finishes(point|range, range)`, `finished by(range, point|range)`
- `includes(range, point|range)`, `during(point|range, range)`
- `starts(point|range, range)`, `started by(range, point|range)`
- `coincides(a, b)`

## Connector-only functions

`bpmnError(code, message, variables?)` and `jobError(message, variables?, retries?, timeout?)` are available only inside connector **error expressions**, not in general FEEL. `fromAi(...)` exists only for AI agent tool parameters (see `camunda-ai-agents`).
