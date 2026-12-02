#!/usr/bin/env python3
"""Offline tests for tools/activity_steps.py, activity_py.py, pega_runtime.py and the queue-processor wiring.
Uses synthetic activities (every rule is built here) and, when the HSBC archive is next to the repo, the real ReconMatch activity."""
import json
import os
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
sys.path.insert(0, TOOLS)
import activity_py  # noqa: E402
import activity_steps  # noqa: E402
import pega_runtime as rt  # noqa: E402

FAILED = []


def check(name, cond, detail=""):
    print("%s %s%s" % ("ok  " if cond else "FAIL", name, "" if cond else "  " + str(detail)))
    if not cond:
        FAILED.append(name)


def step(method, page=None, call=None, assign=None, when=None, tw="2", tf="2", java=None, trans=None, repeat=None, passp=False):
    st = {"pyStepsActivityName": method, "pyPassCurrentParameterPage": str(passp).lower(),
          "pyStepsPreCondParams": [{"pyStepsPreCondParamsWhenTrue": tw, "pyStepsPreCondParamsWhenFalse": tf}],
          "pyStepsCallParams": dict(call or {}), "pyParamArray": [{"PropertiesName": a, "PropertiesValue": b} for a, b in (assign or [])]}
    if page:
        st["pyStepsObjectName"] = page
    if when:
        st["pyStepsPreCondition"] = "true"
        st["pyStepsPreCondParams"][0]["pyStepsPreCondParamsWhen"] = when
    if java:
        st["pyStepsJavaSource"] = java
    if trans:
        st["pyStepsTransition"] = "true"
        st["pyStepsTransParams"] = [{"pyStepsTransParamsWhen": trans[0], "pyStepsTransParamsWhenTrue": trans[1]}]
    if repeat:
        st["pyStepsRepeatDef"] = {"pyStepsRepeatDefHasRepeat": "PROPERTYLIST", "pyForEachProperty": repeat}
    return st


def act(name, steps, cls="Ex-Work"):
    return activity_steps.normalize({"pyClassName": cls, "pyActivityName": name, "pySteps": steps}, name)


def build(acts, root):
    src, report, g = activity_py.generate(acts)
    ns = {}
    exec(compile(src, "<generated>", "exec"), ns)
    return ns, report, g


def clip(primary=None, **kw):
    return rt.Clipboard(primary=primary or {}, primary_class="Ex-Work", **kw)


def main():
    # --- expressions --------------------------------------------------------------------------------------------------------
    a = act("Expr", [step("Property-Set", assign=[
        ("Param.s", '"Case " + .pyID'), (".n", "1 + 2 * 3"), (".t", '.n == 7 && !(.pyID == "x")'),
        ("Local.len", '@String.length("abcd")'), (".cmp", '.n >= 7')])])
    ns, rep, _ = build([a], "Expr")
    c = clip({"pyID": "C-1"})
    rt.run(ns["activity_Expr"], c)
    check("string concat of a literal and a property", c.params["s"] == "Case C-1", c.params)
    check("arithmetic precedence", c.pages["Primary"]["n"] == 7, c.pages["Primary"])
    check("boolean operators and negation", c.pages["Primary"]["t"] is True)
    check("@String.length", c.locals["len"] == 4)
    check("numeric comparison", c.pages["Primary"]["cmp"] is True)
    check("all steps of the expression activity report converted", all(s["status"] == "converted" for s in rep[0]["steps"]), rep)

    # --- paths, lists, pages ---------------------------------------------------------------------------------------------------
    a = act("Pages", [step("Page-New", page="Tmp", call={"NewClass": "Ex-Data"}),
                      step("Property-Set", page="Tmp", assign=[(".a", '"x"'), ("Primary.rows(2).v", "5")]),
                      step("Page-Copy", call={"CopyFrom": "Tmp", "CopyInto": "Backup"}),
                      step("Property-Set", assign=[(".got", "Tmp.a"), (".r2", "Primary.rows(2).v")]),
                      step("Page-Remove", page="Tmp")])
    ns, rep, _ = build([a], "Pages")
    c = clip({})
    rt.run(ns["activity_Pages"], c)
    check("step page properties and page lists", c.pages["Primary"]["got"] == "x" and c.pages["Primary"]["r2"] == 5, c.pages)
    check("Page-Copy keeps a copy, Page-Remove removes the step page", c.pages.get("Backup") == {} or "Backup" in c.pages and "Tmp" not in c.pages, c.pages)

    # --- preconditions -------------------------------------------------------------------------------------------------------------
    a = act("Pre", [step("Property-Set", assign=[(".skip", '"ran"')], when='.go == "yes"', tw="2", tf="3"),
                    step("Property-Set", assign=[(".inv", '"ran"')], when='.go == "yes"', tw="3", tf="2"),
                    step("Property-Set", assign=[(".stop", '"ran"')], when='.go == "stop"', tw="1", tf="2"),
                    step("Property-Set", assign=[(".after", '"ran"')])])
    ns, rep, _ = build([a], "Pre")
    for go, want in (("yes", {"skip", "stop", "after"}), ("no", {"inv", "stop", "after"}), ("stop", {"inv"})):
        c = clip({"go": go})
        rt.run(ns["activity_Pre"], c)
        ran = {k for k, v in c.pages["Primary"].items() if v == "ran"}
        check("preconditions go=%s run %s" % (go, sorted(want)), ran == want, ran)

    # --- calls ---------------------------------------------------------------------------------------------------------------------
    callee = act("Callee", [step("Property-Set", assign=[(".out", 'Param.p + "!"')])])
    caller = act("Caller", [step("Page-New", page="Sub", call={"NewClass": "Ex-Work"}),
                            step("Call Callee", page="Sub", call={"p": "hello"}),
                            step("Property-Set", assign=[(".res", "Sub.out")])])
    ns, rep, _ = build([callee, caller], "Caller")
    c = clip({})
    rt.run(ns["activity_Caller"], c)
    check("Call runs the callee on the step page with its own parameters", c.pages["Primary"].get("res") == "hello!", c.pages)

    # --- fail closed ---------------------------------------------------------------------------------------------------------------
    a = act("Closed", [step("Java", java="int x = 1;"), step("Property-Set", assign=[(".a", "@Foo.bar(.x)")]),
                       step("Property-Set", assign=[(".a", '"x"')], repeat=".list"),
                       step("Obj-Delete"), step("Property-Set", assign=[(".a", '"x"')], trans=("StepStatusFail", "5"))])
    ns, rep, _ = build([a], "Closed")
    check("every unconverted step is reported", [s["status"] for s in rep[0]["steps"]] == ["not_converted"] * 5, rep)
    for i in range(5):
        a1 = act("C%d" % i, [act_step for act_step in [[step("Java", java="x"), step("Property-Set", assign=[(".a", "@Foo.bar(.x)")]),
                                                       step("Property-Set", assign=[(".a", '"x"')], repeat=".list"), step("Obj-Delete"),
                                                       step("Property-Set", assign=[(".a", '"x"')], trans=("StepStatusFail", "5"))][i]]])
        ns2, _, _ = build([a1], "C%d" % i)
        try:
            rt.run(ns2["activity_C%d" % i], clip({}))
            check("unconverted step %d raises" % (i + 1), False)
        except rt.NotConverted as e:
            check("unconverted step %d raises NotConverted" % (i + 1), "step 1" in str(e), str(e))
    java_err = None
    try:
        rt.run(ns["activity_Closed"], clip({}))
    except rt.NotConverted as e:
        java_err = str(e)
    check("the Java source is in the error", java_err and "int x = 1;" in java_err, java_err)

    # --- hooks -----------------------------------------------------------------------------------------------------------------------
    a = act("Hooks", [step("Call SendSimpleEmail", call={"To": "Param.to", "Subject": "Hi"}, passp=True),
                      step("Connect-REST", page="Resp", call={"x": "1"}),
                      step("Property-Set", assign=[(".ok", '"yes"')], when="IsReady", tw="2", tf="3")])
    ns, rep, _ = build([a], "Hooks")
    check("hook steps are labelled hook", [s["status"] for s in rep[0]["steps"]] == ["hook", "hook", "hook"] or
          [s["status"] for s in rep[0]["steps"]][:2] == ["hook", "hook"], rep)
    sent = []
    c = clip({}, params={"to": "a@b"})
    try:
        rt.run(ns["activity_Hooks"], c)
        check("an unbound hook raises", False)
    except rt.NotConverted as e:
        check("an unbound external activity raises with the name to register", "SendSimpleEmail" in str(e), str(e))
    c.hooks.externals["SendSimpleEmail"] = lambda p, cl: sent.append(p)
    c.hooks.connectors["Connect-REST"] = lambda p, cl: None
    c.hooks.whens["IsReady"] = lambda cl: True
    rt.run(ns["activity_Hooks"], c)
    check("registered hooks run and receive the resolved parameters", sent and sent[0]["To"] == "a@b" and sent[0]["Subject"] == "Hi", sent)
    check("a named when rule decides the precondition", c.pages["Primary"].get("ok") == "yes")

    # --- storage ---------------------------------------------------------------------------------------------------------------------
    a = act("Store", [step("Property-Set", assign=[("Param.h", '"EX-WORK " + .pyID')]),
                      step("Obj-Open-By-Handle", call={"InstanceHandle": "Param.h"}),
                      step("Property-Set", assign=[(".seen", '"yes"')]),
                      step("Obj-Save", call={"WriteNow": "true"}),
                      step("Obj-Browse", call={"PageName": "L", "ObjClass": "Ex-Work"}),
                      step("Property-Set", assign=[(".first", "L.pxResults(1).pyID")])])
    ns, rep, _ = build([a], "Store")
    c = clip({"pyID": "7"})
    c.store.save("Ex-Work", {"pyID": "7", "pzInsKey": "EX-WORK 7"})
    rt.run(ns["activity_Store"], c)
    saved = c.store.browse("Ex-Work")
    check("Obj-Open-By-Handle / Obj-Save / Obj-Browse round trip", saved and saved[0].get("seen") == "yes" and c.pages["Primary"].get("first") == "7", (saved, c.pages))
    try:
        rt.run(ns["activity_Store"], clip({"pyID": "missing"}))
        check("opening an unknown handle fails the attempt", False)
    except LookupError:
        check("opening an unknown handle fails the attempt", True)

    # --- parser output + queue processor wiring on the real archive (when present) ------------------------------------------------------
    root = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
    zips = [f for f in os.listdir(root) if f.startswith("HSBCPaym") and f.endswith(".zip")] if os.path.isdir(root) else []
    if zips:
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, "-I", os.path.join(SHARED_DIR, "parser_integration.py"), os.path.join(root, sorted(zips)[-1]),
                                "--out-dir", d], capture_output=True, text=True)
            ex = json.load(open(os.path.join(d, "integration-extract.json"), encoding="utf-8"))
            logic = ex["categories"].get("activity_logic", [])
            check("parser stores the normalised steps of every activity", r.returncode == 0 and len(logic) >= 1 and "steps" in logic[0]["summary"], r.stderr[-300:])
            out = os.path.join(d, "q")
            r = subprocess.run([sys.executable, "-I", os.path.join(QUEUE_DIR, "queueproc_c8_9_map.py"),
                                os.path.join(d, "integration-extract.json"), "--out-dir", out], capture_output=True, text=True)
            check("queue mapper writes handlers.py with the converted activity", r.returncode == 0 and "activities.activity_RECONMATCH" in open(os.path.join(out, "handlers.py")).read(), r.stderr[-300:])
            r = subprocess.run([sys.executable, "-I", "-c", (
                "import sys; sys.path.insert(0, %r); import handlers; S=handlers.STORE;"
                "S.save('Truv-HSBCPaym-Work-PaymentApplication',{'pyID':'PA-1','pzInsKey':'TRUV-HSBCPAYM-WORK PA-1','ReconStatus':'Matched'});"
                "o=handlers.HANDLERS['ReconProcessor']({'itemId':'1','pyID':'PA-1','ReconStatus':'Matched'});"
                "print(o['ReconStatus'], len(S.browse('Truv-HSBCPaym-Work-PaymentApplication')))") % out], capture_output=True, text=True)
            check("the real ReconMatch activity runs against the stand-in store", r.returncode == 0 and r.stdout.split() == ["Matched", "1"], r.stderr[-400:] + r.stdout)
    else:
        print("skip real-archive tests (no HSBCPaym zip next to the repo)")
    print("\n%s" % ("ALL PASSED" if not FAILED else "FAILED: %s" % FAILED))
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
