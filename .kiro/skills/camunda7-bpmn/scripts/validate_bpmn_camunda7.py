#!/usr/bin/env python3
"""Run generated Camunda 7 BPMN (c7_map_connectors.py's connectors-c7.bpmn) on a real Camunda 7.24 engine.

Camunda 7 only. Starts camunda7/C7RuntimeValidator.java: an embedded Camunda 7.24 engine (H2 in memory, Connect
plugin, Groovy, camunda-platform-7-mail) with a local HTTP stub and SMTP stub, executes every service task once
and reports what it did. This wrapper:
  * resolves the classpath with Maven from camunda7/pom.xml (cached), for both ways Connect ships:
      plain  camunda-connect-http-client/soap-http-client (embedded, Spring Boot)
      all    camunda-connect-connectors-all with relocated HttpClient classes (pre-packaged distributions)
  * points every http(s) URL in a `url` input parameter at the HTTP stub (path and query kept), sets the
    credential environment variables listed in the mapping to test values, the GenAI endpoint to the stub, and
    MAIL_CONFIG to an SMTP configuration for the SMTP stub;
  * starts every instance with sample variables generated from the mapping's per-item "variables" lists
    (email -> sample@example.com, json -> {"sample": true}, text -> "sample-<name>"; --vars overrides them);
  * checks the report: the BPMN must pass the BPMN/Camunda XSD, every Groovy script in it must compile (also
    scripts a run never reaches), and it must deploy; every task whose mapping item is complete must succeed (with
    --mapping; without it every task must succeed); incomplete items may fail and are listed as expected.

Usage:
  validate_bpmn_camunda7.py connectors-c7.bpmn [--mapping c7-connector-mapping.json] [--vars VARS.json]
                            [--packaging plain|all|both] [--report-dir DIR] [--verbose]

Needs Java 17+ and Maven on PATH (first run downloads the Camunda 7.24 jars into ~/.m2).
Exit codes: 0 all checks passed | 1 a check failed | 2 bad arguments | 3 Java or Maven missing / classpath failed
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = os.path.dirname(os.path.abspath(__file__))
C7 = os.path.join(HERE, "camunda7")
POM = str(_SKILLS / "camunda7-bpmn" / "scripts" / "runtime-validator" / "pom.xml")
VALIDATOR = str(_SKILLS / "camunda7-bpmn" / "scripts" / "runtime-validator" / "C7RuntimeValidator.java")
PROFILES = {"plain": "connect-plain", "all": "connect-all"}
URL_PARAM = re.compile(r'(<camunda:inputParameter name="url">)(.*?)(</camunda:inputParameter>)', re.S)


def cache_dir():
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    d = os.path.join(base, "pega-to-camunda", "camunda7")
    os.makedirs(d, exist_ok=True)
    return d


def classpath(profile):
    """Classpath of the profile, resolved by Maven once per pom.xml content."""
    digest = hashlib.sha1(open(POM, "rb").read()).hexdigest()[:12]
    out = os.path.join(cache_dir(), "classpath-%s-%s.txt" % (profile, digest))
    if not os.path.isfile(out):
        mvn = shutil.which("mvn") or shutil.which("mvn.cmd")
        if not mvn:
            raise RuntimeError("Maven (mvn) not found on PATH")
        r = subprocess.run([mvn, "-q", "-B", "-f", POM, "dependency:build-classpath", "-P" + profile,
                            "-Dmdep.outputFile=" + out], capture_output=True, text=True)
        if r.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("mvn dependency:build-classpath failed:\n" + (r.stdout + r.stderr)[-2000:])
    return open(out, encoding="utf-8").read().strip()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def redirect_urls(xml, base):
    """Point every absolute http(s) URL inside url input parameters at the stub (path and query kept)."""
    return URL_PARAM.sub(lambda m: m.group(1) + re.sub(r"https?://[^/\s'\"<&]+", base, m.group(2)) + m.group(3), xml)


def env_for(mapping, http_base, mail_cfg, unset=()):
    env = dict(os.environ)
    names = set()
    if mapping:
        names = {e.split(" ")[0] for e in mapping["summary"].get("environment_variables", [])}
    for n in sorted(names):
        if n.endswith("_*"):
            continue
        env[n] = http_base if n.endswith("_ENDPOINT") else "test-" + n.lower()
    env["MAIL_CONFIG"] = mail_cfg
    for n in unset:  # to test the "environment variable ... is not set" path
        env.pop(n, None)
    return env


def sample_variables(mapping):
    """Sample process variables from a Camunda 7 mapping's per-item "variables" (nothing archive-specific)."""
    out = {}
    for it in (mapping or {}).get("items", []):
        for v in it.get("variables", []):
            parts = v["name"].split(".")
            val = {"email": "sample@example.com", "json": {"sample": True}}.get(v.get("kind"), "sample-" + v["name"])
            d = out
            for p in parts[:-1]:
                if not isinstance(d.get(p), dict):
                    d[p] = {}
                d = d[p]
            d.setdefault(parts[-1], val)
    return out


def judge(report, mapping):
    """(ok, lines) for one packaging's report."""
    lines, ok = [], True
    if not report.get("schema_valid", True):
        ok = False
        lines.append("SCHEMA INVALID: " + " <- ".join(report.get("schema_error", []))[:600])
    for e in report.get("groovy_script_errors", []):
        ok = False
        lines.append("GROOVY DOES NOT COMPILE: " + e[:500])
    if not report.get("deployed"):
        return False, lines + ["DEPLOY FAILED: " + " <- ".join(report.get("deploy_error", []))]
    items = {i["element_id"]: i for i in (mapping or {}).get("items", [])}
    for t in report["tasks"]:
        it = items.get(t["id"])
        must = it["complete"] if it else not mapping
        calls = ["%s %s" % (h["method"], h["uri"]) for h in t.get("http", [])] + \
                ["SMTP to %s" % ",".join(s.get("to", [])) for s in t.get("smtp", [])] + \
                (["external task %s" % t["topic"]] if t.get("topic") else [])
        if t["ok"]:
            state = "ok"
        elif must:
            state, ok = "FAILED", False
        else:
            state = "failed (expected: item incomplete)"
        lines.append("%-34s %-36s %s" % (t["id"][:34], state, "; ".join(calls)))
        if not t["ok"]:
            lines.append("    error: " + " <- ".join(t.get("error", []))[:400])
            r = t.get("retry")
            if r:
                lines.append("    retries: %d attempt(s), retries left %s, next attempt after %ss, incidents %s" % (
                    r["attempts"], r["retries_left_after_each_failure"], r.get("next_attempt_in_seconds"),
                    [i["type"] for i in r["incidents"]]))
    return ok, lines


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("bpmn")
    ap.add_argument("--mapping", help="c7-connector-mapping.json (complete items must run; env names)")
    ap.add_argument("--vars", help="JSON object of process variables (over the ones generated from --mapping)")
    ap.add_argument("--packaging", choices=["plain", "all", "both"], default="both")
    ap.add_argument("--report-dir", help="keep the JSON reports here")
    ap.add_argument("--verbose", action="store_true", help="print the full report")
    ap.add_argument("--unset-env", action="append", default=[], help="leave this credential variable unset (testing)")
    a = ap.parse_args(argv)
    for f in [a.bpmn] + [x for x in (a.mapping, a.vars) if x]:
        if not os.path.isfile(f):
            print("error: not a file: %s" % f, file=sys.stderr)
            return 2
    java = shutil.which("java")
    if not java:
        print("error: java not found on PATH (Java 17+ needed)", file=sys.stderr)
        return 3
    mapping = json.load(open(a.mapping, encoding="utf-8")) if a.mapping else None
    packagings = ["plain", "all"] if a.packaging == "both" else [a.packaging]
    overall = True
    with tempfile.TemporaryDirectory() as tmp:
        for pk in packagings:
            try:
                cp = classpath(PROFILES[pk])
            except RuntimeError as e:
                print("error: %s" % e, file=sys.stderr)
                return 3
            http_port, smtp_port = free_port(), free_port()
            base = "http://127.0.0.1:%d" % http_port
            bpmn = os.path.join(tmp, "redirected-%s.bpmn" % pk)
            with open(a.bpmn, encoding="utf-8") as f:
                xml = redirect_urls(f.read(), base)
            with open(bpmn, "w", encoding="utf-8") as f:
                f.write(xml)
            mail_cfg = os.path.join(tmp, "mail-%s.properties" % pk)
            with open(mail_cfg, "w", encoding="utf-8") as f:
                f.write("mail.transport.protocol=smtp\nmail.smtp.host=127.0.0.1\nmail.smtp.port=%d\nmail.smtp.auth=false\n"
                        "mail.sender=validator@example.com\n" % smtp_port)
            report_path = os.path.join(a.report_dir or tmp, "c7-runtime-report-%s.json" % pk)
            if a.report_dir:
                os.makedirs(a.report_dir, exist_ok=True)
            cmd = [java, "-Dorg.slf4j.simpleLogger.defaultLogLevel=error", "-cp", cp, VALIDATOR, "--bpmn", bpmn,
                   "--report", report_path, "--http-port", str(http_port), "--smtp-port", str(smtp_port)]
            variables = sample_variables(mapping)
            if a.vars:
                variables.update(json.load(open(a.vars, encoding="utf-8")))
            vars_file = os.path.join(tmp, "vars-%s.json" % pk)
            with open(vars_file, "w", encoding="utf-8") as f:
                json.dump(variables, f)
            cmd += ["--vars", vars_file]
            r = subprocess.run(cmd, capture_output=True, text=True, env=env_for(mapping, base, mail_cfg, a.unset_env), timeout=900)
            if r.returncode not in (0, 3) or not os.path.isfile(report_path):
                print("error: validator crashed (exit %s):\n%s" % (r.returncode, (r.stdout + r.stderr)[-3000:]), file=sys.stderr)
                return 1
            report = json.load(open(report_path, encoding="utf-8"))
            ok, lines = judge(report, mapping)
            overall &= ok
            print("== Camunda %s, Connect packaging '%s' (%s): %s  [XSD %s, %d Groovy scripts compiled]" % (
                report.get("engine"), pk, report.get("connect_http_client"), "PASS" if ok else "FAIL",
                "ok" if report.get("schema_valid") else "INVALID", report.get("groovy_scripts_compiled", 0)))
            print("\n".join(lines))
            if a.verbose:
                print(json.dumps(report, indent=2)[:20000])
    return 0 if overall else 1


if __name__ == "__main__":
    sys.exit(main())
