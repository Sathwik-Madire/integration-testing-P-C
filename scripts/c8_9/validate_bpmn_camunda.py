#!/usr/bin/env python3
"""Validate generated BPMN (e.g. map_connectors.py's connectors.bpmn) with Camunda's own Java libraries.

Downloads, for the chosen Camunda version, the Zeebe BPMN model and the FEEL engine that Zeebe itself uses
(plus their dependencies) from Maven Central, checks each jar against its published SHA-1, caches them, and
runs CamundaBpmnValidator.java (next to this file):
  1. schema + ZeebeDesignTimeValidators (the checks Zeebe applies when a process is deployed);
  2. every FEEL expression of every service task (inputs and '=' task headers) is parsed and evaluated;
     suppressed FEEL failures (unknown function, type mismatch: the value silently becomes null) are reported
     as FEEL WARNINGs (--strict: errors); unbound variables are only counted.

  Camunda   zeebe-bpmn-model   feel-engine (camunda/camunda parent/pom.xml version.feel-scala)
  8.9       8.9.29             1.21.1
  8.10      8.10.12            1.22.1

Usage:
  validate_bpmn_camunda.py FILE.bpmn... [--camunda 8.10|8.9] [--mapping connector-mapping.json] [--vars VARS.json]
                           [--strict] [--verbose] [--lib-dir DIR]
  validate_bpmn_camunda.py --self-test [--camunda 8.10|8.9]     known-bad BPMN/FEEL must be reported

--mapping: map_connectors.py's connector-mapping.json; sample values are generated for every process variable its
           items list under "variables" (works for any archive, nothing is hard-coded).
--vars: JSON object of process variables, applied over the generated ones (missing variables evaluate to null).
Needs Java 17+ on PATH and, on first use per version, network access to repo1.maven.org.
Exit codes: 0 valid | 1 BPMN or FEEL errors | 2 bad arguments | 3 Java missing or too old | 4 download/checksum failed
"""
import argparse
import atexit
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
VALIDATOR = os.path.join(HERE, "CamundaBpmnValidator.java")
MAVEN = "https://repo1.maven.org/maven2"
COMMON = [  # group, artifact, version (FEEL engine runtime dependencies; Jackson for the FEEL value mapper)
    ("org.scala-lang", "scala-library", "2.13.18"),
    ("com.lihaoyi", "fastparse_2.13", "3.1.1"),
    ("com.lihaoyi", "sourcecode_2.13", "0.4.2"),
    ("com.lihaoyi", "geny_2.13", "1.1.1"),
    ("org.slf4j", "slf4j-api", "2.0.17"),
    ("com.fasterxml.uuid", "java-uuid-generator", "5.2.0"),
    ("com.fasterxml.jackson.core", "jackson-databind", "2.18.2"),
    ("com.fasterxml.jackson.core", "jackson-core", "2.18.2"),
    ("com.fasterxml.jackson.core", "jackson-annotations", "2.18.2"),
    ("com.fasterxml.jackson.module", "jackson-module-scala_2.13", "2.18.2"),
    ("com.thoughtworks.paranamer", "paranamer", "2.8"),
]
VERSIONS = {
    "8.9": [("io.camunda", "zeebe-bpmn-model", "8.9.29"), ("org.camunda.bpm.model", "camunda-xml-model", "7.24.0"),
            ("org.camunda.feel", "feel-engine", "1.21.1")],
    "8.10": [("io.camunda", "zeebe-bpmn-model", "8.10.12"), ("org.camunda.bpm.model", "camunda-xml-model", "7.24.0"),
             ("org.camunda.feel", "feel-engine", "1.22.1")],
}


def default_lib_dir(version):
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "pega-to-camunda", "camunda-libs", version)


def fetch(url, attempts=3):
    """GET with retries (Maven Central occasionally times out)."""
    req = urllib.request.Request(url, headers={"User-Agent": "pega-to-camunda-validator"})
    for n in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read()
        except Exception as e:  # timeout, reset, 5xx
            if n == attempts or getattr(e, "code", 500) == 404:
                raise
            print("retrying %s (%s)" % (url.rsplit("/", 1)[-1], e), file=sys.stderr)
            time.sleep(2 * n)


def ensure_jars(version, lib_dir):
    os.makedirs(lib_dir, exist_ok=True)
    for g, a, v in COMMON + VERSIONS[version]:
        name = "%s-%s.jar" % (a, v)
        path = os.path.join(lib_dir, name)
        if os.path.isfile(path):
            continue
        url = "%s/%s/%s/%s/%s" % (MAVEN, g.replace(".", "/"), a, v, name)
        try:
            data = fetch(url)
            want = fetch(url + ".sha1").decode("ascii").split()[0].strip().lower()
        except Exception as e:  # network or HTTP error
            raise RuntimeError("cannot download %s: %s" % (url, e))
        got = hashlib.sha1(data).hexdigest()
        if got != want:
            raise RuntimeError("checksum mismatch for %s (sha1 %s, expected %s)" % (url, got, want))
        tmp = path + ".part"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
        print("downloaded %s" % name, file=sys.stderr)


def java_ok():
    java = shutil.which("java")
    if not java:
        return None, "java not found on PATH (Java 17+ needed)"
    r = subprocess.run([java, "-version"], capture_output=True, text=True)
    m = re.search(r'version "(\d+)', r.stderr + r.stdout)
    if not m or int(m.group(1)) < 17:
        return None, "Java 17+ needed, found: %s" % ((r.stderr or r.stdout).splitlines() or ["?"])[0]
    return java, None


SELF_TEST = {  # name -> (service task XML, expected exit code, text the report must contain)
    "good": ('<bpmn:serviceTask id="T"><bpmn:extensionElements><zeebe:taskDefinition type="io.camunda:http-json:1"/>'
             '<zeebe:ioMapping><zeebe:input source="=&quot;a&quot; + string(1)" target="x"/></zeebe:ioMapping>'
             '</bpmn:extensionElements>{flow}</bpmn:serviceTask>', 0, "errors=0"),
    "bad-feel": ('<bpmn:serviceTask id="T"><bpmn:extensionElements><zeebe:taskDefinition type="t"/><zeebe:ioMapping>'
                 '<zeebe:input source="={{ broken" target="x"/></zeebe:ioMapping></bpmn:extensionElements>{flow}'
                 '</bpmn:serviceTask>', 1, "FEEL ERROR"),
    "no-job-type": ('<bpmn:serviceTask id="T">{flow}</bpmn:serviceTask>', 1, "BPMN ERROR"),
    "bad-xml": ('<bpmn:serviceTask id="T">{flow}', 1, "schema"),
    # FEEL yields null for these (suppressed failures), like Zeebe at runtime: a warning, an error with --strict
    "feel-null": ('<bpmn:serviceTask id="T"><bpmn:extensionElements><zeebe:taskDefinition type="t"/><zeebe:ioMapping>'
                  '<zeebe:input source="=unknownFunction(1)" target="x"/></zeebe:ioMapping>'
                  '</bpmn:extensionElements>{flow}</bpmn:serviceTask>', 0, "FEEL WARNING"),
    "feel-null-strict": ('<bpmn:serviceTask id="T"><bpmn:extensionElements><zeebe:taskDefinition type="t"/><zeebe:ioMapping>'
                         '<zeebe:input source="=1 + &quot;a&quot;" target="x"/></zeebe:ioMapping>'
                         '</bpmn:extensionElements>{flow}</bpmn:serviceTask>', 1, "FEEL WARNING"),
    "unbound-var": ('<bpmn:serviceTask id="T"><bpmn:extensionElements><zeebe:taskDefinition type="t"/><zeebe:ioMapping>'
                    '<zeebe:input source="=notProvided" target="x"/></zeebe:ioMapping>'
                    '</bpmn:extensionElements>{flow}</bpmn:serviceTask>', 0, "unbound_variables=1"),
}


def self_test(run):
    """Validate known-good and known-bad BPMN: proves the validator detects errors, not only that output passes."""
    head = ('<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"'
            ' xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D" targetNamespace="t"><bpmn:process id="P" '
            'isExecutable="true"><bpmn:startEvent id="S"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>')
    tail = ('<bpmn:endEvent id="E"><bpmn:incoming>F2</bpmn:incoming></bpmn:endEvent>'
            '<bpmn:sequenceFlow id="F1" sourceRef="S" targetRef="T"/><bpmn:sequenceFlow id="F2" sourceRef="T" '
            'targetRef="E"/></bpmn:process></bpmn:definitions>')
    flow = "<bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing>"
    failed = 0
    with tempfile.TemporaryDirectory() as d:
        for name, (task, want_code, want_text) in SELF_TEST.items():
            path = os.path.join(d, name + ".bpmn")
            with open(path, "w", encoding="utf-8") as f:
                f.write(head + task.replace("{flow}", flow) + tail)
            code, out = run([path], strict=name.endswith("-strict"))
            ok = code == want_code and want_text in out
            failed += not ok
            print("self-test %-12s %s (exit %s, expected %s, %r %s)" % (
                name, "ok" if ok else "FAILED", code, want_code, want_text, "found" if want_text in out else "missing"))
    return 0 if not failed else 1


def sample_variables(mapping):
    """Sample process variables derived from a mapping's per-item "variables" lists (nothing archive-specific):
    email -> sample@example.com, json -> {"sample": true}, text -> "sample-<name>"; dotted names become nested maps."""
    out = {}
    for it in mapping.get("items", []):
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


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("bpmn", nargs="*", help="BPMN file(s) to validate")
    ap.add_argument("--camunda", default="8.10", choices=sorted(VERSIONS), help="Camunda version of the libraries")
    ap.add_argument("--mapping", help="connector-mapping.json: generate sample variables from its items")
    ap.add_argument("--vars", help="JSON object of variables for FEEL evaluation (over the generated ones)")
    ap.add_argument("--verbose", action="store_true", help="print every FEEL result")
    ap.add_argument("--lib-dir", help="jar cache (default ~/.cache/pega-to-camunda/camunda-libs/<version>)")
    ap.add_argument("--strict", action="store_true",
                    help="treat FEEL warnings (unknown function, type mismatch -> null) as errors")
    ap.add_argument("--self-test", action="store_true", help="check that known-bad BPMN/FEEL is reported (no files needed)")
    a = ap.parse_args(argv)
    if not a.bpmn and not a.self_test:
        ap.error("give BPMN file(s) or --self-test")
    for f in a.bpmn + [x for x in (a.vars, a.mapping) if x]:
        if not os.path.isfile(f):
            print("error: not a file: %s" % f, file=sys.stderr)
            return 2
    java, err = java_ok()
    if not java:
        print("error: " + err, file=sys.stderr)
        return 3
    lib = a.lib_dir or default_lib_dir(a.camunda)
    try:
        ensure_jars(a.camunda, lib)
    except RuntimeError as e:
        print("error: %s" % e, file=sys.stderr)
        return 4
    cp = os.pathsep.join(os.path.join(lib, "%s-%s.jar" % (art, ver)) for _, art, ver in COMMON + VERSIONS[a.camunda])

    vars_file = None
    if a.mapping or a.vars:
        merged = sample_variables(json.load(open(a.mapping, encoding="utf-8"))) if a.mapping else {}
        if a.vars:
            merged.update(json.load(open(a.vars, encoding="utf-8")))
        fd, vars_file = tempfile.mkstemp(suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(merged, f)
        atexit.register(os.unlink, vars_file)

    def run(files, strict=False):
        cmd = [java, "-cp", cp, VALIDATOR] + (["--verbose"] if a.verbose else []) + \
              (["--strict"] if strict else []) + \
              (["--vars", vars_file] if vars_file else []) + [os.path.abspath(f) for f in files]
        r = subprocess.run(cmd, capture_output=True, text=True)
        err = "\n".join(x for x in r.stderr.splitlines() if not x.startswith("SLF4J"))  # drop SLF4J provider noise
        return r.returncode, r.stdout + err

    if a.self_test:
        rc = self_test(run)
        if rc or not a.bpmn:
            return rc
    code, out = run(a.bpmn, a.strict)
    print(out.rstrip())
    if code not in (0, 1):
        return 2
    r = subprocess.CompletedProcess([], code)
    print("Camunda %s libraries (zeebe-bpmn-model %s, feel-engine %s): %s" % (
        a.camunda, VERSIONS[a.camunda][0][2], VERSIONS[a.camunda][2][2], "VALID" if r.returncode == 0 else "ERRORS"),
        file=sys.stderr)
    return r.returncode


if __name__ == "__main__":
    sys.exit(main())
