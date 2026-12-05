"""connector_map_sql.py - Rule-Connect-SQL -> Camunda 8 SQL Database connector.

Template io.camunda.connectors.Jdbc.v1, job type io.camunda:connector-jdbc:1. One task per SQL statement
(tab of the Pega rule; the activity method named after the tab runs it: Open -> RDB-Open, Browse -> RDB-List,
Save -> RDB-Save, Delete -> RDB-Delete).

Pega field                     -> JDBC connector input
  statement text                  data.query     (Pega SQL notation translated, see below)
  {.Prop} / {page.Prop} refs      ? positional parameters + data.variables =[Prop, ...]
  Browse / SELECT                 data.returnResults true
  Data-Admin-DB-Name              database + connection.uri secret (unresolved: not part of the rule)

Pega SQL notation (Pega help "Connect SQL rules - Data mapping"), translated exactly or reported:
  {.Prop} {page.Prop}, optional type Decimal|Double|Integer|DateTime, optional "in"  -> ? + variable (exact)
  {Prop out} / {Prop in out} (stored procedure output)                              -> unresolved
  {Asis: Prop} / {Asis: "text"} (raw text inserted at runtime, dynamic SQL)         -> unresolved
  {Class: X} / {Table: X} (table name resolved through Data-Admin-DB-Table)        -> unresolved
  {all} (every mapped column), {resultset} / {multiset} (stored procedure results)  -> unresolved
  {SQLPage: name} (Pega diagnostics page only)                                      -> dropped
  /* comments */ (Pega strips them before sending)                                  -> dropped
  SELECT col AS ".prop" (result column -> property)                                 -> AS "prop" (row key)
  SELECT col AS "page.prop"                                                         -> unresolved
  EXECUTE / CALL (stored procedure)                                                 -> unresolved
The reference archives hold no Connect-SQL rule, so the statement property names are candidates.
"""
import re

from connector_map_common import camel, ident, pega_ref_to_feel, secret, secret_name, short_name

STATEMENT_PROPS = (("Open", "pyOpenSQL"), ("Save", "pySaveSQL"), ("Delete", "pyDeleteSQL"), ("Browse", "pyBrowseSQL"),
                   ("Open", "pySQLOpen"), ("Save", "pySQLSave"), ("Delete", "pySQLDelete"), ("Browse", "pySQLBrowse"))
TAB_METHOD = {"Open": "RDB-Open", "Browse": "RDB-List", "Save": "RDB-Save", "Delete": "RDB-Delete"}

TOKEN_RE = re.compile(r"\{((?:[^{}]|\{[^{}]*\})*)\}")  # one level of nesting: {Class: {page.prop}}
REF_RE = re.compile(r"^\s*(Param\.[A-Za-z_]\w*|\.?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)"
                    r"(?:\s+(Decimal|Double|Integer|DateTime))?(?:\s+(in\s+out|in|out))?\s*$", re.I)
ALIAS_RE = re.compile(r'\bAS\s+"(\.?)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)"', re.I)


def sql_parameters(sql):
    """Translate Pega SQL notation. Returns (sql, [FEEL variable names], [unresolved], [notes]).
    Every {..} token is either translated exactly, dropped because Pega drops it too, or reported."""
    refs, issues, notes = [], [], []
    sql = sql.replace("\\{", "\x00").replace("\\}", "\x01")  # \{ \} are literal braces (e.g. \{call proc(..)\})
    out, pos = [], 0
    for m in TOKEN_RE.finditer(sql):
        out.append(re.sub(r"/\*.*?\*/", "", sql[pos:m.start()], flags=re.S))
        pos = m.end()
        body = m.group(1).strip()
        head = body.split(":", 1)[0].strip().lower() if ":" in body else body.lower()
        ref = REF_RE.match(body)
        if ref and ":" not in body and head not in ("all", "resultset", "multiset"):
            name, _type, direction = ref.groups()
            if direction and direction.lower() != "in":
                issues.append("stored procedure output parameter {%s}: the SQL Database connector does not return "
                              "OUT parameters; use a job worker" % body)
                out.append(m.group(0))
                continue
            refs.append(pega_ref_to_feel(name) or ident(name))
            out.append("?")
        elif head == "sqlpage":
            notes.append("{%s} only names a Pega diagnostics page; dropped" % body)
        elif head == "asis":
            issues.append("{%s} inserts text into the SQL at runtime (dynamic SQL): build data.query by hand" % body)
            out.append(m.group(0))
        elif head in ("class", "table"):
            issues.append("{%s}: Pega resolves the table name through a Database Table instance (not in the rule); "
                          "write the table name" % body)
            out.append(m.group(0))
        elif head == "all":
            issues.append("{all}: Pega expands it to every mapped column of the class; list the columns")
            out.append(m.group(0))
        elif head in ("resultset", "multiset"):
            issues.append("{%s}: stored procedure result set; the SQL Database connector does not call stored "
                          "procedures this way: use a job worker" % body)
            out.append(m.group(0))
        else:
            issues.append("Pega SQL token {%s} is not known: check the rule" % body)
            out.append(m.group(0))
    out.append(re.sub(r"/\*.*?\*/", "", sql[pos:], flags=re.S))
    query = re.sub(r"[ \t]+\n", "\n", "".join(out)).strip().replace("\x00", "{").replace("\x01", "}")

    def alias(m):
        if m.group(1) == "." and "." not in m.group(2):
            notes.append('result column alias ".%s" -> row key "%s"' % (m.group(2), m.group(2)))
            return 'AS "%s"' % m.group(2)
        issues.append('result column alias "%s%s" writes to another page: map it in resultExpression'
                      % (m.group(1), m.group(2)))
        return m.group(0)
    query = ALIAS_RE.sub(alias, query)
    if re.match(r"^\s*(\{?\s*call|exec(ute)?)\b", query, re.I):
        issues.append("stored procedure call (EXECUTE / CALL): check that the database driver accepts it through the "
                      "SQL Database connector, or use a job worker")
    return query, refs, issues, notes


def map_sql(ctx, c, match):
    P, name = c["properties"], short_name(c)
    stmts = [(op, P[k]) for op, k in STATEMENT_PROPS if isinstance(P.get(k), str) and P[k].strip()]
    for op, sql in (stmts or [("SQL", None)]):
        it, t = ctx.new_item(ctx.pega_ref(c), "jdbc", match, "%s %s" % (name, op), "%s_%s" % (name, op))
        if not it["camunda"]:
            ctx.finish(it, t)
            continue
        it["notes"].append("Connect-SQL property names are unverified (no SQL connector in the reference archives).")
        if op in TAB_METHOD:
            it["notes"].append("Pega runs this tab with %s." % TAB_METHOD[op])
        ctx.unresolved(it, t, "database type and connection: Pega uses a Data-Admin-DB-Name; set database "
                              "(MARIADB | MSSQL | MYSQL | POSTGRESQL | ORACLE) and the connection.uri secret")
        t.open.add("database")  # no template default (POSTGRESQL): the database type is unknown
        t.inp("connection.authType", "uri")
        t.inp("connection.uri", secret("DB", name, "URI"))
        it["secrets"].append(secret_name("DB", name, "URI"))
        if sql:
            query, refs, issues, notes = sql_parameters(sql)
            t.inp("data.query", query)
            if refs:
                t.inp("data.variables", "=[" + ", ".join(refs) + "]")
                for r in refs:
                    ctx.need(it, r)
            for x in issues:
                ctx.unresolved(it, t, x)
            it["notes"].extend(notes)
            returns = op in ("Browse", "Open") or query.lstrip().lower().startswith("select")
            t.inp("data.returnResults", "true" if returns else "false")
            ctx.field(it, "%s SQL" % op, sql, "data.query", query, "Pega SQL notation -> ? parameters + data.variables")
            if op == "Open":
                it["notes"].append("RDB-Open expects exactly one row and fails on zero or several; the connector "
                                   "returns a list: check its size after the task.")
        else:
            ctx.unresolved(it, t, "SQL statement not found in the rule")
        t.headers["resultVariable"] = camel(name) + op + "Result"
        it["invoked_by"] = ctx.invoked_by(c)
        ctx.finish(it, t)
