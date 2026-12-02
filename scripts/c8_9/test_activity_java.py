#!/usr/bin/env python3
"""Differential test of tools/activity_java.py: the same synthetic activities are converted to Python and to Java; the Java is compiled
with javac (runtime sources, no Spring) and run on the same inputs; the final clipboards must be identical.

Usage: test_activity_java.py          Exit codes: 0 pass | 1 failure | 3 no javac
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = ACT_DIR
sys.path.insert(0, HERE)
sys.path.insert(0, TOOLS)
import activity_java  # noqa: E402
import activity_py  # noqa: E402
import pega_runtime as rt  # noqa: E402
import test_activity_py as T  # noqa: E402

FAILED = []


def check(name, cond, detail=""):
    print("%s %s%s" % ("ok  " if cond else "FAIL", name, "" if cond else "  " + str(detail)))
    if not cond:
        FAILED.append(name)


def acts():
    a_expr = T.act("Expr", [T.step("Property-Set", assign=[
        ("Param.s", '"Case " + .pyID'), (".n", "1 + 2 * 3"), (".t", '.n == 7 && !(.pyID == "x")'), ("Local.len", '@String.length("abcd")'),
        (".cmp", ".n >= 7"), (".half", "7 / 2"), (".txt", '"n=" + (.n - 1)')])])
    a_pages = T.act("Pages", [T.step("Page-New", page="Tmp", call={"NewClass": "Ex-Data"}),
                              T.step("Property-Set", page="Tmp", assign=[(".a", '"x"'), ("Primary.rows(2).v", "5")]),
                              T.step("Page-Copy", call={"CopyFrom": "Tmp", "CopyInto": "Backup"}),
                              T.step("Property-Set", assign=[(".got", "Tmp.a"), (".r2", "Primary.rows(2).v"), (".ex", 'PageExists("Backup")')]),
                              T.step("Page-Remove", page="Tmp"),
                              T.step("Property-Set", assign=[(".gone", 'PageExists("Tmp")')])])
    a_pre = T.act("Pre", [T.step("Property-Set", assign=[(".skip", '"ran"')], when='.go == "yes"', tw="2", tf="3"),
                          T.step("Property-Set", assign=[(".inv", '"ran"')], when='.go == "yes"', tw="3", tf="2"),
                          T.step("Property-Set", assign=[(".stop", '"ran"')], when='.go == "stop"', tw="1", tf="2"),
                          T.step("Property-Set", assign=[(".after", '"ran"')])])
    callee = T.act("Callee", [T.step("Property-Set", assign=[(".out", 'Param.p + "!"')])])
    caller = T.act("Caller", [T.step("Page-New", page="Sub", call={"NewClass": "Ex-Work"}),
                              T.step("Call Callee", page="Sub", call={"p": "hello"}),
                              T.step("Property-Set", assign=[(".res", "Sub.out")])])
    a_hooks = T.act("Hooks", [T.step("Call SendSimpleEmail", call={"To": "Param.to", "Subject": "Hi"}, passp=True),
                              T.step("Connect-REST", page="Resp", call={"x": "1"}),
                              T.step("Property-Set", assign=[(".ok", '"yes"')], when="IsReady", tw="2", tf="3")])
    a_store = T.act("Store", [T.step("Property-Set", assign=[("Param.h", '"EX-WORK " + .pyID')]),
                              T.step("Obj-Open-By-Handle", call={"InstanceHandle": "Param.h"}),
                              T.step("Property-Set", assign=[(".seen", '"yes"')]),
                              T.step("Obj-Save", call={"WriteNow": "true"}),
                              T.step("Obj-Browse", call={"PageName": "L", "ObjClass": "Ex-Work"}),
                              T.step("Property-Set", assign=[(".first", "L.pxResults(1).pyID")])])
    closed = [T.act("Java1", [T.step("Java", java="int x = 1;")]),
              T.act("Fn", [T.step("Property-Set", assign=[(".a", "@Foo.bar(.x)")])]),
              T.act("Rep", [T.step("Property-Set", assign=[(".a", '"x"')], repeat=".list")]),
              T.act("Del", [T.step("Obj-Delete")]),
              T.act("Tr", [T.step("Property-Set", assign=[(".a", '"x"')], trans=("StepStatusFail", "5"))])]
    return [a_expr, a_pages, a_pre, callee, caller, a_hooks, a_store] + closed


HARNESS = '''package com.ex.activity;

import java.util.*;

public class Harness {
    static String json(Object o) {
        if (o == null) return "null";
        if (o instanceof Boolean || o instanceof Long || o instanceof Integer) return o.toString();
        if (o instanceof Double d) return d == Math.rint(d) ? Long.toString(d.longValue()) : d.toString();
        if (o instanceof Map<?, ?> m) {
            StringBuilder b = new StringBuilder("{");
            new TreeMap<>((Map<String, Object>) m).forEach((k, v) -> { if (b.length() > 1) b.append(","); b.append('"').append(k).append("\\":").append(json(v)); });
            return b.append("}").toString().replace("\\":", "\\":").replace("{\\"", "{\\"");
        }
        if (o instanceof List<?> l) {
            StringBuilder b = new StringBuilder("[");
            for (Object x : l) { if (b.length() > 1) b.append(","); b.append(json(x)); }
            return b.append("]").toString();
        }
        return "\\"" + o.toString().replace("\\\\", "\\\\\\\\").replace("\\"", "\\\\\\"") + "\\"";
    }

    static String run(PegaActivity fn, PegaClipboard c) {
        try {
            Pega.run(fn, c);
        } catch (NotConverted e) {
            return "NOTCONVERTED";
        } catch (NoSuchElementException e) {
            return "NOTFOUND";
        }
        Map<String, Object> all = new LinkedHashMap<>();
        all.put("pages", c.pages);
        all.put("params", c.params);
        all.put("locals", c.locals);
        return json(all);
    }

    static PegaClipboard clip(Map<String, Object> primary) {
        return new PegaClipboard("Ex-Work", primary, new InMemoryPegaStore(), new PegaHooks());
    }

    static Map<String, Object> m(Object... kv) { return Pega.map(kv); }

    public static void main(String[] a) {
        Map<String, String> out = new LinkedHashMap<>();
        out.put("expr", run(Activities::activity_Expr, clip(m("pyID", "C-1"))));
        out.put("pages", run(Activities::activity_Pages, clip(m())));
        for (String go : new String[] {"yes", "no", "stop"}) {
            out.put("pre-" + go, run(Activities::activity_Pre, clip(m("go", go))));
        }
        out.put("call", run(Activities::activity_Caller, clip(m())));
        PegaClipboard h = clip(m());
        h.params.put("to", "a@b");
        out.put("hooks-unbound", run(Activities::activity_Hooks, h));
        List<String> sent = new ArrayList<>();
        h = clip(m());
        h.params.put("to", "a@b");
        h.hooks.external("SendSimpleEmail", (p, c) -> sent.add(p.get("To") + "|" + p.get("Subject")));
        h.hooks.connector("Connect-REST", (p, c) -> { });
        h.hooks.when("IsReady", c -> true);
        out.put("hooks-bound", run(Activities::activity_Hooks, h) + " ## " + sent);
        PegaClipboard s = clip(m("pyID", "7"));
        s.store.save("Ex-Work", m("pyID", "7", "pzInsKey", "EX-WORK 7"), true);
        String r = run(Activities::activity_Store, s);
        out.put("store", r + " ## " + s.store.browse("Ex-Work", null).get(0).get("seen"));
        out.put("store-missing", run(Activities::activity_Store, clip(m("pyID", "missing"))));
        out.put("java", run(Activities::activity_Java1, clip(m())));
        out.put("fn", run(Activities::activity_Fn, clip(m())));
        out.put("rep", run(Activities::activity_Rep, clip(m())));
        out.put("del", run(Activities::activity_Del, clip(m())));
        out.put("tr", run(Activities::activity_Tr, clip(m())));
        out.forEach((k, v) -> System.out.println(k + "=" + v));
    }
}
'''


def snapshot(clip):
    return json.dumps({"pages": clip.pages, "params": clip.params, "locals": clip.locals}, sort_keys=True, separators=(",", ":"), default=str)


def py_results(activities):
    src, _, _ = activity_py.generate(activities)
    ns = {}
    exec(compile(src, "<generated>", "exec"), ns)

    def run(name, clip):
        try:
            rt.run(ns["activity_" + name], clip)
        except rt.NotConverted:
            return "NOTCONVERTED"
        except LookupError:
            return "NOTFOUND"
        return snapshot(clip)

    def clip(primary, params=None):
        return rt.Clipboard(primary=primary, primary_class="Ex-Work", params=params)
    out = {"expr": run("Expr", clip({"pyID": "C-1"})), "pages": run("Pages", clip({}))}
    for go in ("yes", "no", "stop"):
        out["pre-" + go] = run("Pre", clip({"go": go}))
    out["call"] = run("Caller", clip({}))
    out["hooks-unbound"] = run("Hooks", clip({}, {"to": "a@b"}))
    sent = []
    h = clip({}, {"to": "a@b"})
    h.hooks.externals["SendSimpleEmail"] = lambda p, c: sent.append("%s|%s" % (p["To"], p["Subject"]))
    h.hooks.connectors["Connect-REST"] = lambda p, c: None
    h.hooks.whens["IsReady"] = lambda c: True
    out["hooks-bound"] = run("Hooks", h) + " ## [%s]" % ", ".join(sent)
    s = clip({"pyID": "7"})
    s.store.save("Ex-Work", {"pyID": "7", "pzInsKey": "EX-WORK 7"})
    out["store"] = run("Store", s) + " ## " + str(s.store.browse("Ex-Work")[0].get("seen"))
    out["store-missing"] = run("Store", clip({"pyID": "missing"}))
    for k, n in (("java", "Java1"), ("fn", "Fn"), ("rep", "Rep"), ("del", "Del"), ("tr", "Tr")):
        out[k] = run(n, clip({}))
    return out


def main():
    javac = shutil.which("javac")
    java = shutil.which("java")
    if not javac or not java:
        print("skip: no JDK on PATH")
        return 3
    activities = acts()
    with tempfile.TemporaryDirectory() as d:
        src_dir = os.path.join(d, "src", "com", "ex", "activity")
        os.makedirs(src_dir)
        files, report, _ = activity_java.generate(activities, "com.ex")
        files.pop("PegaConfig.java")  # needs Spring: covered by the generated project's build
        for n, s in files.items():
            open(os.path.join(src_dir, n), "w", encoding="utf-8").write(s)
        open(os.path.join(src_dir, "Harness.java"), "w", encoding="utf-8").write(HARNESS)
        r = subprocess.run([javac, "-Xlint:-unchecked", "-d", os.path.join(d, "out")] + [os.path.join(src_dir, f) for f in os.listdir(src_dir)],
                           capture_output=True, text=True)
        check("the generated Java and the runtime compile (javac)", r.returncode == 0, r.stderr[:2000])
        if r.returncode:
            return 1
        r = subprocess.run([java, "-cp", os.path.join(d, "out"), "com.ex.activity.Harness"], capture_output=True, text=True)
        check("the Java harness runs", r.returncode == 0, r.stderr[:1500])
        got = dict(l.split("=", 1) for l in r.stdout.splitlines() if "=" in l)
    want = py_results(activities)
    for k in want:
        w, g = want[k], got.get(k)
        if w.startswith("{") and g and g.startswith("{"):
            wj, _, wt = w.partition(" ## ")
            gj, _, gt = g.partition(" ## ")
            check("java == python: %s" % k, json.loads(wj) == json.loads(gj) and wt == gt, "\n  py  %s\n  java %s" % (w, g))
        else:
            check("java == python: %s" % k, w == g, "\n  py  %r\n  java %r" % (w, g))
    steps = [s["status"] for r_ in report for s in r_["steps"]]
    check("the same steps are reported as hooks / not converted as in Python",
          [s["status"] for r_ in activity_py.generate(activities)[1] for s in r_["steps"]] == steps)
    print("\n%s" % ("ALL PASSED" if not FAILED else "FAILED: %s" % FAILED))
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
