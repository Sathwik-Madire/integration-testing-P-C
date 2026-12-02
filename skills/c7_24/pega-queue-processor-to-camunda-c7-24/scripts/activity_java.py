#!/usr/bin/env python3
"""Pega activities -> Java (static methods on a PegaClipboard; run by the external task handlers of the Spring Boot apps).

  activity_java.py integration-extract.json --out-dir src/main/java/<pkg path>/activity --java-package <pkg> [--activity NAME ...]

Writes Activities.java (one static method per activity, the activity and what it calls) and the runtime (Pega, PegaClipboard,
PegaStore + InMemoryPegaStore, PegaHooks, PegaHooksCustomizer, PegaConfig, ActivityExit, NotConverted, PegaActivity) into package
<pkg>.activity, plus activity-conversion.json. The decisions are those of activity_py.py (same converted / hook / not converted
steps); see that file. Library use: generate(activities, pkg) -> {file name: source}, report; worker_method(...) for the external task handler beans.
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
    files["Activities.java"] = ("package %s.activity;\n\n/** Generated from the Pega activities by tools/activity_java.py - regenerate, do not edit. Steps marked "
                                "not converted throw NotConverted at run time; hook steps need a PegaHooksCustomizer bean. */\n"
                                "public final class Activities {\n    private Activities() {\n    }\n%s}\n" % (pkg, "".join(parts)))
    return files, report, g


def worker_method(topic, primary_class, fn, retries, initial_seconds, factor, method_name, doc):
    """An external task handler (worker) bean method that runs the converted activity `fn` (a static method of Activities) on the
    item of the external task. The enclosing @Configuration class (queueproc_c7_24_app.ACTIVITY_HANDLERS) supplies handle(...), which
    maps the task variables onto the primary page, runs the activity, completes the task and, on failure, calls
    externalTaskService.handleFailure(task, message, details, retries-1, retryTimeout). The official starter subscribes the bean:
    @ExternalTaskSubscription(topic) on a bean method that returns an ExternalTaskHandler."""
    return '''
    /** %s */
    @Bean
    @ExternalTaskSubscription(%s)
    public ExternalTaskHandler %s() {
        return (task, service) -> handle(%s, Activities::%s, %d, %r, %r, task, service);
    }
''' % (doc, jstr(topic), method_name, jstr(primary_class), fn, retries, initial_seconds, factor)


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
