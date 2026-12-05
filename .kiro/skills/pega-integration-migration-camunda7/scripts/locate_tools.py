#!/usr/bin/env python3
"""Find the Pega RAP tools folder and Camunda 7.24 mappers from inside an installed skill.

Usage:
  locate_tools.py [--tools-dir PATH] [--rap PATH] [--out-dir PATH]

Output (stdout, JSON): found, tools_dir, parser, decoder, inventory, mapper_c7, command, searched[].
Exit codes: 0 found | 1 not found | 2 bad arguments
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REQUIRED = ("pega_zip_parser.py",)


def _sibling(tools_dir, name):
    own = os.path.join(tools_dir, name)
    if os.path.isfile(own):
        return own
    skills = os.path.dirname(os.path.dirname(HERE))
    return os.path.join(skills, "pega-connector-to-camunda7", "scripts", name)


def candidates(explicit):
    out = []
    if explicit:
        out.append(explicit)
    if os.environ.get("PEGA_CAMUNDA_TOOLS"):
        out.append(os.environ["PEGA_CAMUNDA_TOOLS"])
    out.append(os.path.normpath(os.path.join(HERE, "..", "..", "orkest-core", "scripts")))
    out.append(HERE)
    home = os.path.expanduser("~")
    out += [os.path.join(home, ".claude", "tools", "pega-to-camunda"), os.path.join(home, ".claude", "tools")]
    cwd = os.getcwd()
    for _ in range(4):
        out.append(os.path.join(cwd, "tools"))
        cwd = os.path.dirname(cwd)
    seen, uniq = set(), []
    for c in out:
        c = os.path.abspath(c)
        if c not in seen:
            seen.add(c)
            uniq.append(c)
    return uniq


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tools-dir", help="check this folder first")
    ap.add_argument("--rap", help="RAP zip path, only used to print a ready-to-run command")
    ap.add_argument("--out-dir", default="parsed", help="output folder for the printed command (default: parsed)")
    args = ap.parse_args(argv)

    searched = candidates(args.tools_dir)
    for c in searched:
        if all(os.path.isfile(os.path.join(c, f)) for f in REQUIRED):
            py = sys.executable or "python"
            parser = os.path.join(c, "pega_zip_parser.py")
            rap = args.rap or "<RAP.zip>"
            print(json.dumps({
                "found": True, "tools_dir": c, "parser": parser,
                "decoder": os.path.join(c, "pega_zip_parser.py"),
                "inventory": os.path.join(HERE, "extract_rap_inventory.py"),
                "mapper_c7": _sibling(c, "c7_map_connectors.py"),
                "command": '"%s" -I "%s" parse "%s" --out-dir "%s" --strict' % (py, parser, rap, args.out_dir),
                "searched": searched}, indent=2))
            return 0
    print("error: orkest-core tools folder not found (needs pega_zip_parser.py).\n"
          "Fix: set PEGA_CAMUNDA_TOOLS or pass --tools-dir.\nSearched:\n  " + "\n  ".join(searched),
          file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
