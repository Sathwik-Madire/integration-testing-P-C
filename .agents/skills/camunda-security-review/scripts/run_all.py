#!/usr/bin/env python3
"""run_all.py - run every deterministic step and write a first (untriaged) report.

Usage: python3 run_all.py <repo_dir> <out_dir> [--suppress f] [--baseline f] [--triage triage.json] [--no-optional]
                         [--network-tools] [--include-auth]
Authentication/authorization findings (login, roles, ownership, cluster credentials) are out of scope unless
--include-auth is given.

Steps: classify -> scan_models / scan_java / scan_engines / scan_config -> detect_controls -> optional tools found on PATH
(semgrep, gitleaks; osv-scanner and trivy only with --network-tools, because they look vulnerabilities up online)
-> merge_report (gate) -> build_report (md, html, pdf).
Re-run with --triage after the agent has written triage.json to produce the final report.
The scanned repository is only read. out_dir must be outside it. Exit code = gate (1 = BLOCK).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL = HERE.parent
PY = sys.executable or "python3"

# Tools that send package names to an online database; they run only when the person asks (--network-tools).
NETWORK_TOOLS = {"osv-scanner", "trivy"}
OPTIONAL = [
    ("semgrep", lambda r, o: ["semgrep", "--config", str(SKILL / "rules"), "--json", "-o", str(o / "semgrep.json"),
                              "--metrics=off", "--quiet", str(r)], "semgrep.json"),
    ("gitleaks", lambda r, o: ["gitleaks", "detect", "--no-banner", "--source", str(r), "--report-format", "json",
                               "--report-path", str(o / "gitleaks.json")], "gitleaks.json"),
    ("osv-scanner", lambda r, o: ["osv-scanner", "--format", "json", "--output", str(o / "osv.json"), "-r", str(r)], "osv.json"),
    ("trivy", lambda r, o: ["trivy", "fs", "--quiet", "--scanners", "vuln,misconfig", "--format", "json",
                            "--output", str(o / "trivy.json"), str(r)], "trivy.json"),
]


def step(args, timeout=600):
    # The scripts write no bytecode into the skill folder and always talk UTF-8, whatever the console uses.
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, env=env)
    if proc.stdout.strip():
        print(proc.stdout.strip())
    return proc



def describe_tool(name):
    """What a scanner script says about itself for a business reader: its `Plain: ` docstring line, else its first technical line, else its id."""
    import ast
    f = HERE / (name + ".py")
    try:
        doc = ast.get_docstring(ast.parse(f.read_text(encoding="utf-8"))) or ""
    except (OSError, SyntaxError):
        doc = ""
    for ln in doc.splitlines():
        if ln.startswith("Plain: ") and ln[7:].strip():
            return ln[7:].strip()
    line = doc.strip().splitlines()[0] if doc.strip() else ""
    return (line.split(" - ", 1)[-1] if " - " in line else line).strip() or name


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("repo")
    ap.add_argument("out_dir")
    ap.add_argument("--suppress")
    ap.add_argument("--baseline")
    ap.add_argument("--triage")
    ap.add_argument("--no-optional", action="store_true", help="do not run semgrep/gitleaks/osv-scanner/trivy")
    ap.add_argument("--network-tools", action="store_true",
                    help="also run osv-scanner and trivy when installed (they need internet access; off by default)")
    ap.add_argument("--include-auth", action="store_true",
                    help="also report authentication/authorization findings (out of scope by default)")
    a = ap.parse_args()
    repo, out = Path(a.repo).resolve(), Path(a.out_dir).resolve()
    opts = {"--suppress": a.suppress, "--baseline": a.baseline, "--triage": a.triage}
    if not repo.is_dir():
        raise SystemExit("not a directory: %s" % repo)
    if out == repo or repo in out.parents:
        raise SystemExit("out_dir must be outside the scanned repository (the repository is read-only)")
    out.mkdir(parents=True, exist_ok=True)
    inputs, failed = [], []
    cf = step([PY, str(HERE / "classify_files.py"), str(repo), str(out / "inventory.json")])
    if cf.returncode != 0:
        failed.append({"tool": "classify_files", "error": (cf.stderr.strip().splitlines() or ["no message"])[-1][:300]})
    for s in ("scan_models", "scan_java", "scan_engines", "scan_config"):
        f = out / ("findings-%s.json" % s.split("_")[1])
        p = step([PY, str(HERE / (s + ".py")), str(repo), str(f)])
        if p.returncode != 0:
            print("WARNING: %s failed: %s" % (s, p.stderr.strip()[-500:]))
            failed.append({"tool": s, "error": (p.stderr.strip().splitlines() or ["no message"])[-1][:300]})
        else:
            inputs.append(str(f))
    dc = step([PY, str(HERE / "detect_controls.py"), str(repo), str(out / "controls.json")])
    if dc.returncode != 0:
        failed.append({"tool": "detect_controls", "error": (dc.stderr.strip().splitlines() or ["no message"])[-1][:300]})
    ran, skipped, extra = [s for s in ("scan_models", "scan_java", "scan_engines", "scan_config", "detect_controls")
                           if s not in {f["tool"] for f in failed}], [], []
    for name, cmd, outfile in OPTIONAL:
        if a.no_optional:
            skipped.append({"tool": name, "reason": "disabled for this run"})
        elif name in NETWORK_TOOLS and not a.network_tools:
            skipped.append({"tool": name, "reason": "it looks things up online, so it only runs when the person allows internet use for the review"})
        elif not shutil.which(name):
            skipped.append({"tool": name, "reason": "not installed on this computer; installing it adds %s" % {
                "semgrep": "a deeper search of the code for risky habits", "gitleaks": "a search for passwords and keys left in files",
                "osv-scanner": "a check of every library used against lists of publicly known weaknesses",
                "trivy": "a check of libraries and container settings for known weaknesses"}[name]})
        else:
            try:
                step(cmd(repo, out), timeout=900)
                if (out / outfile).exists():
                    ran.append(name)
                    flag = {"semgrep": "--semgrep", "gitleaks": "--gitleaks", "osv-scanner": "--osv", "trivy": "--trivy"}[name]
                    extra += [flag, str(out / outfile)]
                else:
                    skipped.append({"tool": name, "reason": "ran but gave no result"})
            except subprocess.TimeoutExpired:
                skipped.append({"tool": name, "reason": "timed out"})
    # `details`: one plain line per check that ran, read from the check's own description (never typed here), so a
    # screen can say which security checks were performed and what each looked at; `ran` keeps the ids.
    details = [{"id": n, "what": describe_tool(n)} for n in ran]
    (out / "tools.json").write_text(json.dumps({"ran": ran, "details": details, "skipped": skipped, "failed": failed}, indent=2), encoding="utf-8")
    merge = [PY, str(HERE / "merge_report.py"), "--repo", str(repo), "--inputs"] + inputs + extra + \
            ["--out", str(out / "findings.json"), "--sarif", str(out / "results.sarif")]
    for k in ("--suppress", "--baseline", "--triage"):
        if opts.get(k):
            merge += [k, opts[k]]
    if a.include_auth:
        merge.append("--include-auth")
    gate = step(merge)
    if gate.stderr.strip():
        print(gate.stderr.strip()[-800:])
    step([PY, str(HERE / "build_report.py"), "--findings", str(out / "findings.json"), "--controls", str(out / "controls.json"),
          "--inventory", str(out / "inventory.json"), "--tools", str(out / "tools.json"), "--repo", str(repo),
          "--out-dir", str(out)])
    if failed:  # a crashed scanner means findings are missing: never report that as a clean run
        print("ERROR: %s did not finish; the report is incomplete." % ", ".join(f["tool"] for f in failed))
        raise SystemExit(3)
    raise SystemExit(gate.returncode)


if __name__ == "__main__":
    main()
