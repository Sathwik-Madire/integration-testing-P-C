#!/usr/bin/env python3
"""sql_schema_gen.py - create the database a mapped Connect-SQL rule needs, as-is from the Pega schema.

A Connect-SQL rule runs against a Pega database. The Camunda SQL Database (JDBC) connector needs a database to run
against, so this tool rebuilds the tables the rules use from the RAP's own schema export (<app>_schema.jar: one XML file per
table with every column, type, size, scale, NOT NULL and primary key, plus ClassTableMap.properties: Pega class -> table).
Table and column names are kept exactly as in Pega (quoted, so their case survives), so the Pega SQL statements run unchanged.

Which tables: those named in the rule's SQL (FROM / JOIN / INTO / UPDATE / DELETE FROM, also {Class: X} through the class
map, and the rule's own class). With --all-tables every table in the schema export.
What it does NOT do: copy rows (only the structure is in a RAP), recreate indexes or views (not in the export), or touch a
server. It writes DDL for the chosen dialect and, with --sqlite FILE, creates a real SQLite database with the standard library.
For PostgreSQL / MySQL / SQL Server / Oracle run the generated .sql with your own client.

Usage:
  sql_schema_gen.py SCHEMA --extract integration-extract.json --out-dir DIR [--dialect postgresql|mysql|sqlserver|oracle|sqlite|ansi]
                    [--sqlite FILE] [--all-tables]
  SCHEMA = the RAP .zip, the *_schema.jar, or the extracted schema folder.
Outputs in DIR: schema-<dialect>.sql, database-mapping.json (tables, columns, which rule uses which table, unmapped types).
Exit codes: 0 ok | 2 bad input | 3 no table found for the rules (nothing written)
Standard library only. Python 3.9+.
"""
import argparse
import io
import json
import os
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from connector_map_sql import STATEMENT_PROPS  # noqa: E402

DIALECTS = ("postgresql", "mysql", "sqlserver", "oracle", "sqlite", "ansi")
# JDBC type name (the schema export's `type`) -> per dialect type; {s} size, {p} scale
TYPES = {
    "VARCHAR": {"*": "VARCHAR({s})", "oracle": "VARCHAR2({s})", "sqlserver": "NVARCHAR({s})"},
    "CHAR": {"*": "CHAR({s})"},
    "LONGVARCHAR": {"*": "TEXT", "oracle": "CLOB", "sqlserver": "NVARCHAR(MAX)"},
    "CLOB": {"*": "TEXT", "oracle": "CLOB", "sqlserver": "NVARCHAR(MAX)"},
    "NUMERIC": {"*": "NUMERIC({s},{p})", "oracle": "NUMBER({s},{p})", "sqlite": "NUMERIC"},
    "DECIMAL": {"*": "NUMERIC({s},{p})", "oracle": "NUMBER({s},{p})", "sqlite": "NUMERIC"},
    "INTEGER": {"*": "INTEGER", "oracle": "NUMBER(10)"},
    "SMALLINT": {"*": "SMALLINT", "oracle": "NUMBER(5)"},
    "BIGINT": {"*": "BIGINT", "oracle": "NUMBER(19)", "sqlite": "INTEGER"},
    "DOUBLE": {"*": "DOUBLE PRECISION", "mysql": "DOUBLE", "sqlserver": "FLOAT", "oracle": "BINARY_DOUBLE"},
    "FLOAT": {"*": "DOUBLE PRECISION", "mysql": "DOUBLE", "sqlserver": "FLOAT", "oracle": "BINARY_DOUBLE"},
    "REAL": {"*": "REAL", "oracle": "BINARY_FLOAT"},
    "TIMESTAMP": {"*": "TIMESTAMP", "sqlserver": "DATETIME2", "mysql": "DATETIME(6)", "sqlite": "TIMESTAMP"},
    "DATE": {"*": "DATE", "oracle": "DATE"},
    "TIME": {"*": "TIME", "oracle": "DATE"},
    "BIT": {"*": "BOOLEAN", "sqlserver": "BIT", "oracle": "NUMBER(1)"},
    "BOOLEAN": {"*": "BOOLEAN", "sqlserver": "BIT", "oracle": "NUMBER(1)"},
    "BLOB": {"*": "BLOB", "postgresql": "BYTEA", "sqlserver": "VARBINARY(MAX)"},
    "LONGVARBINARY": {"*": "BLOB", "postgresql": "BYTEA", "sqlserver": "VARBINARY(MAX)"},
    "VARBINARY": {"*": "BLOB", "postgresql": "BYTEA", "sqlserver": "VARBINARY(MAX)"},
    "BINARY": {"*": "BLOB", "postgresql": "BYTEA", "sqlserver": "VARBINARY(MAX)"},
}
SQL_TABLE_RE = re.compile(r"\b(?:FROM|JOIN|INTO|UPDATE)\s+([\w.\"{}:\s]+?)(?=[\s,;()]|$)", re.I)
CLASS_TOKEN_RE = re.compile(r"\{\s*(?:Class|Table)\s*:\s*([\w-]+)\s*\}", re.I)


# ---------------------------------------------------------------------------------------------------------
def read_schema(path):
    """({table name lower: table dict}, {Pega class: table name}) from a RAP .zip, a schema .jar or an extracted folder."""
    blobs = {}  # file name -> bytes

    def from_zip(z):
        for n in z.namelist():
            if n.endswith(".jar") and "schema" in n.lower():
                from_zip(zipfile.ZipFile(io.BytesIO(z.read(n))))
            elif n.endswith(".xml") or n.endswith("ClassTableMap.properties"):
                blobs[n] = z.read(n)
    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in files:
                if f.endswith(".xml") or f == "ClassTableMap.properties":
                    blobs[os.path.join(root, f)] = open(os.path.join(root, f), "rb").read()
    else:
        from_zip(zipfile.ZipFile(path))
    tables, classes = {}, {}
    for n, data in blobs.items():
        if n.endswith("ClassTableMap.properties"):
            for line in data.decode("utf-8", "replace").splitlines():
                m = re.match(r"^\s*([^:#]+?)\s*:\s*([^,]*),[^,]*,[^,]*,\s*([^,]+?)\s*,", line)
                if m:
                    classes[m.group(1).upper()] = m.group(3)
            continue
        try:
            root = ET.fromstring(data)
        except ET.ParseError:
            continue
        for t in root.iter("table"):
            cols = [{k: c.get(k) for k in ("name", "type", "dbtypename", "size", "scale", "primarykey", "required", "pkname")}
                    for c in t.iter("column")]
            tables[t.get("name").lower()] = {"name": t.get("name"), "database": root.get("databaseName"), "columns": cols}
    return tables, classes


def referenced_tables(cats, tables, classes):
    """{table key: [rules that use it]} from the SQL of every Connect-SQL rule (plus its own class)."""
    use = {}

    def add(name, rule):
        key = str(name).strip('"').split(".")[-1].strip('"').lower()
        if key in tables:
            use.setdefault(key, set()).add(rule)
    for c in cats.get("connectors", []):
        if (c.get("class") or "").upper() != "RULE-CONNECT-SQL":
            continue
        rule = c["key"]
        P = c.get("properties") or {}
        cls = (c.get("summary") or {}).get("class")
        if cls and cls.upper() in classes:
            add(classes[cls.upper()], rule)
        for _, k in STATEMENT_PROPS:
            sql = P.get(k)
            if not isinstance(sql, str):
                continue
            for m in CLASS_TOKEN_RE.finditer(sql):
                if m.group(1).upper() in classes:
                    add(classes[m.group(1).upper()], rule)
            for m in SQL_TABLE_RE.finditer(CLASS_TOKEN_RE.sub("", sql)):
                add(m.group(1).split()[0] if m.group(1).split() else "", rule)
    return {k: sorted(v) for k, v in use.items()}


# ---------------------------------------------------------------------------------------------------------
def col_type(col, dialect, unmapped):
    t = (col.get("type") or "").upper()
    spec = TYPES.get(t)
    if spec is None:
        unmapped.append("%s (%s)" % (col["name"], col.get("type") or col.get("dbtypename")))
        return (col.get("dbtypename") or "VARCHAR(256)").upper()
    pat = spec.get(dialect) or spec["*"]
    return pat.format(s=col.get("size") or "255", p=col.get("scale") or "0")


def ddl(table, dialect, unmapped):
    q = '"' if dialect not in ("mysql", "sqlserver") else ("`" if dialect == "mysql" else '"')
    lines = []
    pk = [c["name"] for c in table["columns"] if c.get("primarykey") == "true"]
    for c in table["columns"]:
        lines.append("  %s%s%s %s%s" % (q, c["name"], q, col_type(c, dialect, unmapped),
                                       " NOT NULL" if c.get("required") == "true" or c["name"] in pk else ""))
    if pk:
        lines.append("  PRIMARY KEY (%s)" % ", ".join(q + n + q for n in pk))
    return "CREATE TABLE %s%s%s (\n%s\n);" % (q, table["name"], q, ",\n".join(lines))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("schema")
    ap.add_argument("--extract", help="integration-extract.json (to find the tables the Connect-SQL rules use)")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--dialect", default="postgresql", choices=DIALECTS)
    ap.add_argument("--sqlite", help="also create this SQLite database file from the DDL")
    ap.add_argument("--all-tables", action="store_true")
    a = ap.parse_args(argv)
    try:
        tables, classes = read_schema(a.schema)
        cats = json.load(open(a.extract, encoding="utf-8"))["categories"] if a.extract else {}
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as e:
        print("error: cannot read input: %s" % e, file=sys.stderr)
        return 2
    if not tables:
        print("error: no table definitions found in %s" % a.schema, file=sys.stderr)
        return 2
    use = referenced_tables(cats, tables, classes)
    chosen = sorted(tables) if a.all_tables else sorted(use)
    if not chosen:
        print("no table used by a Connect-SQL rule was found in the schema export (use --all-tables to create every table)",
              file=sys.stderr)
        return 3
    unmapped, stmts = [], []
    for k in chosen:
        stmts.append(ddl(tables[k], a.dialect if a.dialect != "ansi" else "postgresql", unmapped))
    os.makedirs(a.out_dir, exist_ok=True)
    sql_path = os.path.join(a.out_dir, "schema-%s.sql" % a.dialect)
    with open(sql_path, "w", encoding="utf-8") as f:
        f.write("-- Tables of the Pega database used by the migrated Connect-SQL rules, same names and columns as in Pega.\n"
                "-- Structure only: rows, indexes and views are not part of a RAP.\n\n" + "\n\n".join(stmts) + "\n")
    out = {"dialect": a.dialect, "tables": [
        {"table": tables[k]["name"], "pega_database": tables[k]["database"], "used_by": use.get(k, []),
         "pega_classes": sorted(c for c, t in classes.items() if t.lower() == k),
         "columns": [{"name": c["name"], "type": c["type"], "size": c.get("size"), "primary_key": c.get("primarykey") == "true"}
                     for c in tables[k]["columns"]]} for k in chosen],
        "unmapped_types": sorted(set(unmapped)), "sql_file": os.path.basename(sql_path)}
    if a.sqlite:
        sdd = []
        for k in chosen:
            sdd.append(ddl(tables[k], "sqlite", []))
        if os.path.exists(a.sqlite):
            print("error: %s already exists; it is not overwritten" % a.sqlite, file=sys.stderr)
            return 2
        con = sqlite3.connect(a.sqlite)
        try:
            con.executescript("\n".join(sdd))
            con.commit()
        finally:
            con.close()
        out["sqlite_database"] = os.path.abspath(a.sqlite)
    with open(os.path.join(a.out_dir, "database-mapping.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print("wrote %d table(s) for %s to %s%s" % (len(chosen), a.dialect, sql_path,
                                               "; created SQLite database " + a.sqlite if a.sqlite else ""), file=sys.stderr)
    for u in out["unmapped_types"]:
        print("warning: column type not mapped, dbtypename used: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
