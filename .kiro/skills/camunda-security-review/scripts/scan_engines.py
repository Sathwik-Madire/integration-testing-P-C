#!/usr/bin/env python3
"""scan_engines.py - rules for what the Java scanner does not read: Camunda workers written in TypeScript, JavaScript, Python or Go.

Plain: Checks the same kind of code written in other languages (TypeScript, JavaScript, Python, Go) for the same risky habits.

Usage: python3 scan_engines.py <repo_dir> [findings-engines.json]
Python 3 stdlib only. Pattern search, not data-flow analysis: a hit is a candidate to triage, and `confidence` says how sure the
pattern is. Reuses the Java rule ids (JW-01 SQL, JW-02 commands, JW-03 expressions, JW-04 deserialization, JW-05 outbound URLs,
JW-11 TLS, JW-14 weak crypto) for the same weaknesses in other languages.
Test sources, browser apps and earlier reports are skipped.
"""
import re
import sys
from pathlib import Path

from _common import cli, finding, is_server_script, is_test, read, walk, write_findings

SCRIPT_SUFFIXES = {".py", ".go", ".ts", ".js", ".mjs", ".cjs"}
# The argument of a call is a constant when it is only a quoted string with nothing joined into it.
NOT_LITERAL = r"""(?!\s*(["'])[^"'`$\\]*\1\s*[),])"""
SQL = re.compile(r"(?i)\b(select\s.+\sfrom|insert\s+into|update\s+\w+\s+set|delete\s+from)\b")
GLUED = re.compile(r"""\$\{|["']\s*\+|\+\s*["']|\bf["'][^"']*\{|["']\s*%\s*[\w(]|\.format\(|Sprintf\(""")
OUTSIDE = re.compile(r"(?i)\b(url|uri|link|callback|webhook|endpoint|href|input|args|params|req|request|body|payload|event)\b")
TOKEN_CONTEXT = re.compile(r"(?i)token|otp|password|secret|nonce|salt|session")
OUTBOUND = re.compile(
    r"\b(?:fetch|axios(?:\.\w+)?|got(?:\.\w+)?|needle(?:\.\w+)?|https?\.(?:get|request)|"
    r"requests\.(?:get|post|put|patch|delete|head|request)|httpx\.(?:get|post|put|patch|delete|request)|urlopen|"
    r"http\.(?:Get|Post|NewRequest|NewRequestWithContext))\(\s*([^,)]*)")
findings = []
REPO = None


def add(rule, path, line, text, message, severity=None, confidence="medium"):
    findings.append(finding(rule, severity, REPO, path, line, text, message, confidence, "scan_engines"))


def comment(line):
    return line.lstrip().startswith(("//", "#", "*", "/*", "import ", "from "))


def constant(argument):
    """True when a call argument is only a quoted string with nothing joined into it."""
    return bool(re.fullmatch(r"""\s*(["'])[^"'`$\\]*\1\s*""", argument))


def scan_script(p, text):
    lines = text.splitlines()
    py, go = p.suffix == ".py", p.suffix == ".go"
    token_file = bool(TOKEN_CONTEXT.search(text))
    for i, line in enumerate(lines, 1):
        s = line.strip()
        if comment(line):
            continue
        if SQL.search(line) and GLUED.search(line):
            add("JW-01", p, i, s, "SQL text is joined or formatted from other values. Use bind parameters.", "Critical", "medium")
        if re.search(r"(?<![\w.])(execSync|exec)\(" + NOT_LITERAL + r"|child_process\.(exec|execSync)\(" + NOT_LITERAL, line) \
                and "child_process" in text \
                or re.search(r"\bshell\s*:\s*true|shell\s*=\s*True|os\.popen\(|os\.system\(" + NOT_LITERAL, line) \
                or (go and re.search(r'exec\.Command(Context)?\(\s*(ctx,\s*)?"(sh|bash|zsh|cmd|cmd\.exe|powershell)"', line)):
            add("JW-02", p, i, s, "Operating-system command made from variable data or run through a shell. Pass an argument "
                "list, no shell, allow-listed values.", "Critical", "high")
        if not go and re.search((r"(?<![\w.])(eval|exec)\(" + NOT_LITERAL) if py else
                                (r"(?<![\w.])eval\(" + NOT_LITERAL + r"|new Function\(|vm\.runIn\w+\("), line):
            add("JW-03", p, i, s, "Text that is not a constant is evaluated as code. Never evaluate variable content.",
                "Critical", "high")
        if re.search(r"pickle\.loads?\(|marshal\.loads?\(|jsonpickle\.decode\(|yaml\.unsafe_load\(|yaml\.load\((?![^)]*Safe)|"
                     r"node-serialize|\.unserialize\(", line):
            add("JW-04", p, i, s, "Unsafe deserialization of data that may come from outside. Use plain JSON into typed "
                "records or a safe loader.", "High", "high")
        m = OUTBOUND.search(line)
        if m and not constant(m.group(1)) and OUTSIDE.search(m.group(1)):
            add("JW-05", p, i, s, "Outbound request to an address built from input or event data. Allow-list hosts, block "
                "private ranges.", "High", "medium")
        if re.search(r"rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*[=:]\s*['\"]?0|verify\s*=\s*False|"
                     r"_create_unverified_context|CERT_NONE|InsecureSkipVerify\s*:\s*true", line):
            add("JW-11", p, i, s, "Certificate checks are switched off for an outgoing connection.", "High", "high")
        if re.search(r"createHash\(\s*['\"](md5|sha1)['\"]|hashlib\.(md5|sha1)\(", line) or (
                token_file and re.search(r"Math\.random\(\)|\brandom\.(random|randint|choice)\(", line)):
            add("JW-14", p, i, s, "Weak hash or predictable random value in code that handles secrets or tokens.", "Medium", "medium")


def scan(repo):
    global REPO
    REPO = Path(repo)
    for p in walk(repo, suffixes=SCRIPT_SUFFIXES):
        if not is_test(p, repo) and is_server_script(p, repo):
            scan_script(p, read(p))
    return findings


def main():
    repo, out = cli(sys.argv, "findings-engines.json")
    kept = write_findings(scan(repo), out)
    print("scan_engines: %d finding(s) -> %s" % (len(kept), out))


if __name__ == "__main__":
    main()
