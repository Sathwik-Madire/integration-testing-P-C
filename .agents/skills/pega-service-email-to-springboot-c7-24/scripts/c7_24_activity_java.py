#!/usr/bin/env python3
"""Pega activities -> Java (static methods on a PegaClipboard) for the Camunda 7.24 external task workers of the email poller.

Copy of the activity converter of this repository, kept inside this skill (isolation rule); only the worker part differs from the
Camunda 8 version: the converted activity is the body of a plain Java method run(variables) that the external task handler calls.

  c7_24_activity_java.py integration-extract.json --out-dir src/main/java/<pkg path>/activity --java-package <pkg> [--activity NAME ...]

Writes Activities.java (one static method per activity, the activity and what it calls) and the runtime (Pega, PegaClipboard,
PegaStore + InMemoryPegaStore, PegaHooks, PegaHooksCustomizer, PegaConfig, ActivityExit, NotConverted, PegaActivity) into package
<pkg>.activity, plus activity-conversion.json. Steps are converted, need a hook, or are not converted (they throw NotConverted: the
worker fails closed). Library use: generate(activities, pkg) -> {file name: source}, report, Gen; Provider for the generator.
Exit codes: 0 ok | 2 bad input
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from activity_gen import Gen, JavaR, closure, generate_with, jstr, load, summarize, ident  # noqa: E402,F401

RUNTIME = ("Pega", "PegaClipboard", "PegaActivity", "ActivityExit", "NotConverted", "PegaStore", "InMemoryPegaStore", "PegaHooks",
           "PegaHooksCustomizer", "PegaConfig")


def generate(activities, pkg):
    """({file: source}, report, Gen); files are relative to the activity package directory."""
    R = JavaR()
    parts, report, g = generate_with(activities, R)
    files = {}
    for n in RUNTIME:
        files[n + ".java"] = open(os.path.join(HERE, "java_runtime", n + ".java.tmpl"), encoding="utf-8").read().replace("__PKG__", pkg + ".activity")
    files["Activities.java"] = ("package %s.activity;\n\n/** Generated from the Pega activities by c7_24_activity_java.py - regenerate, do not edit. Steps marked "
                                "not converted throw NotConverted at run time; hook steps need a PegaHooksCustomizer bean. */\n"
                                "public final class Activities {\n    private Activities() {\n    }\n%s}\n" % (pkg, "".join(parts)))
    return files, report, g


def run_method(fn, primary_class, in_bindings, constants, when_vars, skip_roots):
    """Body of `Map<String, Object> run(Map<String, Object> variables)`: runs the converted activity on a clipboard.
    in_bindings: [(variable, clipboard key)]; constants: {name: text} (activity parameters); when_vars: [(variable, when rule)] decided
    by registered when hooks; skip_roots: top-level pages of the input mapping, not returned as variables."""
    L = ["PegaClipboard clip = new PegaClipboard(%s, new LinkedHashMap<>(), store, hooks);" % jstr(primary_class)]
    for var, key in in_bindings:
        L.append("if (variables.containsKey(%s)) {\n            clip.set(%s, variables.get(%s), null);\n        }" % (jstr(var), jstr(key), jstr(var)))
    for k, v in sorted(constants.items()):
        L.append("clip.params.putIfAbsent(%s, %s);" % (jstr(k), jstr(v)))
    L.append("Pega.run(Activities::%s, clip);" % fn)
    L.append("Map<String, Object> out = new LinkedHashMap<>();")
    L.append("for (Map.Entry<String, Object> e : clip.primary().entrySet()) {\n            if (e.getValue() != null && !SKIP.contains(e.getKey())) {\n"
             "                out.put(e.getKey(), e.getValue());\n            }\n        }")
    for var, rule in when_vars:
        L.append("if (hooks.hasWhen(%s)) {\n            out.put(%s, hooks.when(%s, clip, %s));\n        }" % (jstr(rule), jstr(var), jstr(rule), jstr("service response")))
    L.append("return out;")
    return "        " + "\n        ".join(L), sorted(skip_roots)


class Provider:
    """Activity logic for the generator: built from an integration-extract.json that has activity_logic.
    `used` = [(activity name, activity class)] the services call. has(name) says whether the archive holds that activity."""

    def __init__(self, extract_path, pkg, used):
        ex = json.load(open(extract_path, encoding="utf-8"))
        every = load(ex)
        roots = sorted({n for n, _ in used if n})
        self.acts = closure(every, roots)
        self.pkg = pkg
        self.files, self.report, self.g = generate(self.acts, pkg) if self.acts else ({}, [], None)
        self.summary = summarize(self.report)

    def has(self, name, cls=None):
        return bool(self.g and self.g.resolve(name, cls))

    def run_method(self, name, cls, in_bindings, constants, when_vars, skip_roots):
        root = self.g.resolve(name, cls)
        return run_method(self.g.fn[id(root)], cls or "", in_bindings, constants, when_vars, skip_roots)

    def write(self, write_fn, root, base):
        for n, src in self.files.items():
            write_fn(root, "%s/activity/%s" % (base, n), src)
        write_fn(root, "activity-conversion.json", json.dumps(self.report, indent=2))

    def readme_lines(self):
        if not self.report:
            return []
        c = self.summary
        out = ["Activity logic: %(activities)d activities, %(steps)d steps: %(converted)d converted, %(need_a_hook)d need a hook, %(not_converted)d not converted "
               "(`activity-conversion.json`; hooks are registered with `PegaHooksCustomizer` beans in your code)." % c]
        for r in self.report:
            for s in r["steps"]:
                if s["status"] != "converted":
                    out.append("%s step %d (%s): %s - %s" % (r["activity"], s["n"], s["method"], s["status"], s["note"]))
        return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--java-package", default="com.example.pega")
    ap.add_argument("--activity", action="append", default=[])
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
    files, report, _ = generate(acts, a.java_package)
    os.makedirs(a.out_dir, exist_ok=True)
    for n, src in files.items():
        open(os.path.join(a.out_dir, n), "w", encoding="utf-8").write(src)
    json.dump(report, open(os.path.join(a.out_dir, "activity-conversion.json"), "w", encoding="utf-8"), indent=2)
    print("activities: %(activities)d  steps: %(steps)d  converted: %(converted)d  need a hook: %(need_a_hook)d  not converted: %(not_converted)d" % summarize(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
