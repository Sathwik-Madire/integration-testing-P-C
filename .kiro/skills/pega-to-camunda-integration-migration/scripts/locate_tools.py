#!/usr/bin/env python3
"""Find the Pega RAP tools folder (tools/) from inside an installed skill.

The tools (parser_integration.py, extract_pega_rap.py, extract_rap_inventory.py) live in the package-level
tools/ folder, next to skills/. Skills may be installed on their own (for example under ~/.claude/skills), so this
script searches the usual places and prints the absolute paths and a ready-to-run command as JSON.

Search order:
  1. --tools-dir PATH argument
  2. PEGA_CAMUNDA_TOOLS environment variable
  3. this skill's own scripts/ folder  (the parser and decoder are shipped here)
  3b. <this skill>/../../../../tools   (older package layout with a package-level tools/)
  4. ~/.claude/tools/pega-to-camunda, ~/.claude/tools, ./tools and up to 3 parent folders' tools/
A folder counts only if it holds parser_integration.py AND extract_pega_rap.py (the parser imports the decoder).

Usage:
  locate_tools.py [--tools-dir PATH] [--rap PATH] [--out-dir PATH]

Output (stdout, JSON): found, tools_dir, parser, decoder, inventory, mapper (Pega -> Camunda 8 connector mapping,
map_connectors.py), mapper_c7 (Pega -> Camunda 7.24, c7_24_map_connectors.py), command, searched[].
Exit codes: 0 found | 1 not found (instructions on stderr) | 2 bad arguments
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REQUIRED = ("parser_integration.py", "extract_pega_rap.py")


def candidates(explicit):
    out = []
    if explicit:
        out.append(explicit)
    if os.environ.get("PEGA_CAMUNDA_TOOLS"):
        out.append(os.environ["PEGA_CAMUNDA_TOOLS"])
    out.append(HERE)
    out.append(os.path.normpath(os.path.join(HERE, "..", "..", "..", "..", "tools")))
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


def mapper(tools_dir, version, skill, script):
    """The connector mapper script: in the connector skill of this package when present, else next to the parser (older layout)."""
    skills = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
    p = os.path.join(skills, version, skill, "scripts", script)
    return p if os.path.isfile(p) else os.path.join(tools_dir, script)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tools-dir", help="check this folder first")
    ap.add_argument("--rap", help="RAP zip path, only used to print a ready-to-run command")
    ap.add_argument("--out-dir", default="parsed", help="output folder for the printed command (default: parsed)")
    args = ap.parse_args(argv)

    searched = candidates(args.tools_dir)
    for c in searched:
        if all(os.path.isfile(os.path.join(c, f)) for f in REQUIRED):
            py = sys.executable or "python"
            parser = os.path.join(c, "parser_integration.py")
            rap = args.rap or "<RAP.zip>"
            print(json.dumps({
                "found": True, "tools_dir": c, "parser": parser,
                "decoder": os.path.join(c, "extract_pega_rap.py"),
                "inventory": os.path.join(c, "extract_rap_inventory.py"),
                "mapper": mapper(c, "c8_9", "pega-connector-to-camunda-c8-9", "map_connectors.py"),
                "mapper_c7": mapper(c, "c7_24", "pega-connector-to-camunda-c7-24", "c7_24_map_connectors.py"),
                "command": '"%s" -I "%s" "%s" --out-dir "%s" --strict' % (py, parser, rap, args.out_dir),
                "searched": searched}, indent=2))
            return 0
    print("error: tools folder not found (needs parser_integration.py and extract_pega_rap.py).\n"
          "Fix: copy the package's tools/ folder next to skills/, or to ~/.claude/tools/pega-to-camunda, "
          "or set PEGA_CAMUNDA_TOOLS to its path, or pass --tools-dir.\nSearched:\n  " + "\n  ".join(searched),
          file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
