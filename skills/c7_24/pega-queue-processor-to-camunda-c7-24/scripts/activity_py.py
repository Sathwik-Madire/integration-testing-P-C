#!/usr/bin/env python3
"""Pega activities -> Python (generated functions that run on pega_runtime.Clipboard).

  activity_py.py integration-extract.json --out-dir out [--activity NAME ...]

For every selected activity (default: all of category activity_logic) it writes `activities.py` (one function per
activity, one block per step) and `activity-conversion.json` (per step: converted / needs a hook / not converted, and why).

Converted by the tool: Property-Set (expressions: literals, property paths, + - * / comparisons && || !, a small set of
@String functions, PageExists), Page-New, Page-Remove, Page-Copy, Obj-Open-By-Handle, Obj-Browse, Obj-Save, Commit,
Call <activity of the archive>, Activity-Clear-Status, empty steps; preconditions (when expression or when-rule name with
continue / skip / exit actions) and the fail-fast transition.
Needs a hook you register (see pega_runtime.Hooks): Call <activity outside the archive>, Connect-*, Queue-For-Processing,
and when rules that are named (not an expression).
Not converted - the generated code raises NotConverted at that step, never skips it: Java steps, repeat (for each) steps,
blocks of sub-steps, jumps and other transitions, expressions outside the set above, Obj-Open (needs key properties),
Property-Set-Stream (correspondence), Property-Remove, every method not listed.
Exit codes: 0 ok | 2 bad input
"""
import argparse
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import activity_steps  # noqa: E402,F401
from activity_gen import (ExprError, Expr, PyR, closure, generate_with, load, summarize, Gen)  # noqa: E402,F401


def compile_expr(text, step_page):
    return Expr(text, step_page, PyR.E).parse()


def generate(activities):
    """(python source, report, Gen) for the activities, as run by pega_runtime.Clipboard."""
    R = PyR()
    parts, report, g = generate_with(activities, R)
    reg = R.registry([((a["name"], (a.get("class") or "")), g.fn[id(a)]) for a in activities])
    return R.header() + "".join(parts) + reg, report, g


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--activity", action="append", default=[], help="only this activity and the ones it calls (repeatable)")
    a = ap.parse_args(argv)
    try:
        ex = json.load(open(a.extract, encoding="utf-8"))
    except (OSError, ValueError) as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    acts = load(ex)
    if not acts:
        print("error: the extract has no activity_logic category (re-run parser_integration.py)", file=sys.stderr)
        return 2
    if a.activity:
        acts = closure(acts, a.activity)
    src, report, _ = generate(acts)
    os.makedirs(a.out_dir, exist_ok=True)
    open(os.path.join(a.out_dir, "activities.py"), "w", encoding="utf-8").write(src)
    shutil.copy(os.path.join(HERE, "pega_runtime.py"), os.path.join(a.out_dir, "pega_runtime.py"))
    json.dump(report, open(os.path.join(a.out_dir, "activity-conversion.json"), "w", encoding="utf-8"), indent=2)
    c = summarize(report)
    print("activities: %(activities)d  steps: %(steps)d  converted: %(converted)d  need a hook: %(need_a_hook)d  not converted: %(not_converted)d" % c)
    return 0


if __name__ == "__main__":
    sys.exit(main())
