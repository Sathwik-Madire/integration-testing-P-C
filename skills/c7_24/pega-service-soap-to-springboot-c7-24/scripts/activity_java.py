#!/usr/bin/env python3
"""Pega activities -> Java (static methods on a PegaClipboard; for the Spring Boot service workers).

Copy of the activity converter for the Camunda 7.24 SOAP facade (kept in this skill so versions stay isolated). Only the worker side differs
from the Camunda 8 copy: a handler is an @ExternalTaskSubscription @Bean ExternalTaskHandler (official Camunda 7.24 external task client starter) that runs a plain activity method.

  activity_java.py integration-extract.json --out-dir src/main/java/<pkg path>/activity --java-package <pkg> [--activity NAME ...]

Writes Activities.java (one static method per activity, the activity and what it calls) and the runtime (Pega, PegaClipboard,
PegaStore + InMemoryPegaStore, PegaHooks, PegaHooksCustomizer, PegaConfig, ActivityExit, NotConverted, PegaActivity) into package
<pkg>.activity, plus activity-conversion.json. The decisions are those of activity_py.py (same converted / hook / not converted
steps); see that file. Library use: generate(activities, pkg) -> {file name: source}, report; worker_method(...) and worker_class(...) for the external task handlers.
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


def worker_method(activity, fn, primary_class, in_bindings, out_bindings, constants, when_vars, method_name, doc):
    """A worker method (registered by topic in the worker class) that runs the converted activity. in_bindings / out_bindings: [(variable, clipboard key)],
    constants: {name: text}, when_vars: [(variable, when rule name)] decided by registered when hooks."""
    L = ["PegaClipboard clip = new PegaClipboard(%s, new LinkedHashMap<>(), store, hooks);" % jstr(primary_class)]
    for var, key in in_bindings:
        L.append("if (variables.containsKey(%s)) {\n            clip.set(%s, variables.get(%s), null);\n        }" % (jstr(var), jstr(key), jstr(var)))
    for k, v in sorted(constants.items()):
        L.append("clip.params.putIfAbsent(%s, %s);" % (jstr(k), jstr(v)))
    L.append("Pega.run(Activities::%s, clip);" % fn)
    L.append("Map<String, Object> out = new LinkedHashMap<>();")
    for var, key in out_bindings:
        L.append("{\n            Object v = clip.get(%s, null);\n            if (v != null) {\n                out.put(%s, v);\n            }\n        }" % (jstr(key), jstr(var)))
    for var, rule in when_vars:
        L.append("if (hooks.hasWhen(%s)) {\n            out.put(%s, hooks.when(%s, clip, %s));\n        }" % (jstr(rule), jstr(var), jstr(rule), jstr("service response")))
    L.append("return out;")
    return '''
    /** %s */
    public Map<String, Object> %s(Map<String, Object> variables) {
        %s
    }
''' % (doc, method_name, "\n        ".join(L))


def worker_class_source(pkg, class_name, doc, methods, handlers, with_activities):
    """The official Camunda 7.24 pattern: a @Configuration whose @Bean methods are ExternalTaskHandlers annotated with @ExternalTaskSubscription(topic)
    (camunda-bpm-spring-boot-starter-external-task-client). with_activities: inject the Pega store and hooks the converted activities use."""
    L = ["package %s.worker;" % pkg, ""]
    if with_activities:
        L += ["import %s.activity.Activities;" % pkg, "import %s.activity.Pega;" % pkg, "import %s.activity.PegaClipboard;" % pkg,
              "import %s.activity.PegaHooks;" % pkg, "import %s.activity.PegaStore;" % pkg]
    L += ["import java.util.LinkedHashMap;", "import java.util.Map;", "import org.camunda.bpm.client.spring.annotation.ExternalTaskSubscription;",
          "import org.camunda.bpm.client.task.ExternalTaskHandler;", "import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;",
          "import org.springframework.context.annotation.Bean;", "import org.springframework.context.annotation.Configuration;", "",
          "/** %s */" % doc, "@Configuration(proxyBeanMethods = false)",
          '@ConditionalOnProperty(name = "pega.worker.enabled", havingValue = "true", matchIfMissing = true)', "public class %s {" % class_name,
          "    private final ActivityTaskRunner runner;"]
    if with_activities:
        L += ["    private final PegaStore store;", "    private final PegaHooks hooks;", "",
              "    public %s(ActivityTaskRunner runner, PegaStore store, PegaHooks hooks) {" % class_name, "        this.runner = runner;",
              "        this.store = store;", "        this.hooks = hooks;", "    }"]
    else:
        L += ["", "    public %s(ActivityTaskRunner runner) {" % class_name, "        this.runner = runner;", "    }"]
    for t, m in handlers:
        L += ["", "    /** External task handler (worker) of topic %s. */" % t, "    @Bean", "    @ExternalTaskSubscription(%s)" % jstr(t),
              "    public ExternalTaskHandler %sHandler() {" % m, "        return runner.handler(this::%s);" % m, "    }"]
    return "\n".join(L) + "\n" + "".join(methods) + "}\n"


class Provider:
    """Activity logic for the Spring Boot generators: built from an integration-extract.json that has activity_logic.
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

    def method(self, name, cls, in_b, out_b, constants, when_vars, method_name, doc):
        root = self.g.resolve(name, cls)
        return worker_method(name, self.g.fn[id(root)], cls or "", in_b, out_b, constants, when_vars, method_name, doc)

    def worker_class(self, class_name, doc, methods, handlers):
        """package ...worker configuration class with the store and hooks injected; handlers = [(topic, method name)]: each becomes an
        @ExternalTaskSubscription ExternalTaskHandler bean that runs the activity method through ActivityTaskRunner."""
        return worker_class_source(self.pkg, class_name, doc, methods, handlers, True)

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
