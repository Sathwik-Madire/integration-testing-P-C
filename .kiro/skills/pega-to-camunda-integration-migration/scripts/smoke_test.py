#!/usr/bin/env python3
"""End-to-end smoke test using SYNTHETIC archives (no customer data).

1. Builds a RAP-like zip whose rules jar holds a real-format instances_00000.bin (strict PR7d layout:
   P/S/L/M/H sections, nested page, page list, string arrays, an array whose stored count disagrees, a secret),
   then runs .claude/skills/pega-to-camunda-integration-migration/scripts/parser_integration.py, .claude/skills/pega-to-camunda-integration-migration/scripts/extract_rap_inventory.py, plan_camunda_migration.py, locate_tools.py and the four generators.
2. Asserts on decoded values, redaction, the contents.txt cross-check, error exit codes and generator output.

Usage: smoke_test.py          Exit codes: 0 pass | 1 failure
"""
import io
from pathlib import Path
import json
import os
import struct
import subprocess
import sys
import tempfile
import zipfile

__test__ = False  # a standalone script (run it directly), not a pytest module
HERE = os.path.dirname(os.path.abspath(__file__))
SK = str(Path(__file__).resolve().parents[2])  # the .claude/skills folder
EX = SK + "/pega-to-camunda-integration-migration/scripts/"
TOOLS = HERE.replace(os.sep, "/") + "/"  # the scripts sit in this folder
PY = [sys.executable, "-I"]
NULL = 0xFFFFFFFF
EMPTY_WORD = 0xFFFFFFFE


def run(args, stdin=None, expect=0):
    r = subprocess.run(PY + args, input=stdin, capture_output=True, text=True)
    assert r.returncode == expect, "%s exit %s (wanted %s): %s" % (args, r.returncode, expect, r.stderr)
    return r.stdout


# ---------------------------------------------------------------------------------------------
# Synthetic RAP binary writer (mirrors the layout documented in references/rap-binary-format.md)
# ---------------------------------------------------------------------------------------------
def build_record(pages, lists=(), arrays=()):
    """pages: list of pages; page = list of (name, descriptor, value).
    value: None | 'EMPTY' | ('s', text) | ('l', array_index) | ('P', page_index) | ('L', list_index).
    arrays: list of (items, stored_count_or_None)."""
    parts, addr = [], {}

    def enc(p):
        if p[0] == "s":
            t = p[1].encode("utf-16-be")
            return struct.pack(">Ii", len(t), -1) + t
        _, items, stored = p
        payload = struct.pack(">I", len(items) if stored is None else stored) + b"".join(struct.pack(">I", addr[x]) for x in items)
        return struct.pack(">I", 0x100000000 - len(payload)) + payload

    def size():
        return sum(len(enc(p)) for p in parts)

    def add(txt):
        if txt not in addr:
            addr[txt] = size()
            parts.append(("s", txt))

    for pg in pages:
        for name, desc, val in pg:
            add(name)
            add(desc)
            if isinstance(val, tuple) and val[0] == "s":
                add(val[1])
    for items, _ in arrays:
        for x in items:
            add(x)
    arr_addr = []
    for items, stored in arrays:
        arr_addr.append(size())
        parts.append(("a", items, stored))
    s_body = b"".join(enc(p) for p in parts)
    s_sec = struct.pack(">II", 8 + len(s_body), len(parts)) + s_body

    page_bytes = []
    for pg in pages:
        ents = b""
        for name, desc, val in pg:
            if val is None:
                v = NULL
            elif val == "EMPTY":
                v = EMPTY_WORD
            elif val[0] == "s":
                v = addr[val[1]]
            elif val[0] == "l":
                v = arr_addr[val[1]]
            else:  # 'P' page index or 'L' list index
                v = val[1]
            ents += struct.pack(">IIII", NULL, addr[name], v, addr[desc])
        page_bytes.append(b"Y\x00" + struct.pack(">IIII", NULL, len(pg), NULL, 0) + ents)
    offs, o = [], 0
    for pb in page_bytes:
        offs.append(o)
        o += len(pb)
    p_sec = (struct.pack(">I", 9 + 4 * len(pages) + o) + b"\x00" + struct.pack(">I", len(pages))
             + b"".join(struct.pack(">I", x) for x in offs) + b"".join(page_bytes))

    lbody, loffs, o = b"", [], 0
    for ls in lists:
        loffs.append(o)
        item = struct.pack(">I", len(ls)) + b"".join(struct.pack(">I", i) for i in ls)
        lbody += item
        o += len(item)
    l_sec = (struct.pack(">II", 8 + 4 * len(lists) + len(lbody), len(lists))
             + b"".join(struct.pack(">I", x) for x in loffs) + lbody)
    m_sec = struct.pack(">II", 8, 0)
    h_sec = struct.pack(">II", 8, 0)

    pos_p = 8 + 5 * 5
    pos_s = pos_p + len(p_sec)
    pos_l = pos_s + len(s_sec)
    pos_m = pos_l + len(l_sec)
    pos_h = pos_m + len(m_sec)
    table = b"".join(t + struct.pack(">I", p) for t, p in
                     ((b"P", pos_p), (b"S", pos_s), (b"L", pos_l), (b"M", pos_m), (b"H", pos_h)))
    return b"PR7d" + struct.pack(">I", 5) + table + p_sec + s_sec + l_sec + m_sec + h_sec


def build_bin(records):
    body = b"".join(struct.pack(">I", len(r)) + r for r in records)
    return struct.pack(">II", 0, 8 + len(body)) + body + b"JAVA-TRAILER-NOT-PARSED"


def sc(name, text, desc="@Z:sTN:"):
    return (name, desc, ("s", text))


def demo_records():
    key = "RULE-ASYNC-JOBSCHEDULER DAILYJOB #20260101T010101.000 GMT"
    job = build_record(
        pages=[
            [sc("pxObjClass", "Rule-Async-JobScheduler", "@Z:sIN:"), sc("pzInsKey", key, "@Z:sIN:"),
             sc("pyActivityName", "DoWork"), sc("pyMode", "Daily"), sc("pyApplicableTo", "Associated node"),
             sc("pyIsEnabled", "true"), sc("pyClientSecret", "s3cr3t-value"), sc("pyTokenLifetime", "900", "@Z:sNN:"),
             ("pyRecurrencePattern", "@Z:S*NEmbed-Data-Event-Schedule-Pattern:", ("P", 1)),
             ("pyRules", "@Z:L*NEmbed-Reference-Rule:", ("L", 0)),
             ("pyEmpty", "@Z:sTN:", "EMPTY"), ("pyNothing", "@Z:sTN:", None)],
            [sc("pyStartTime", "063000", "@Z:sCN:"), sc("pyUseTimeZone", "Asia/Kolkata"), sc("pyDailyInterval", "1", "@Z:sNN:")],
            [sc("pyRuleName", "DoWork", "@Z:sTN255:")],
        ],
        lists=[[2]])
    gkey = "DATA-ADMIN-OPERATOR-ACCESSGROUP DEMO:USERS"
    grp = build_record(
        pages=[[sc("pxObjClass", "Data-Admin-Operator-AccessGroup", "@Z:sIN:"), sc("pzInsKey", gkey, "@Z:sIN:"),
                ("pyUserRoles", "@Z:lTN:", ("l", 0)), ("pyUserWorkPools", "@Z:lTN:", ("l", 1))]],
        arrays=[(["Demo:Admin", "Demo:User", "Demo:Api"], 2), (["Demo-Work"], None)])  # first: stored count 2, 3 entries
    hkey = "HISTORY-RULE RULE-ASYNC-JOBSCHEDULER DAILYJOB #20260101T010101.000 GMT!20260102T000000.000 GMT"
    hist = build_record(pages=[[sc("pxObjClass", "History-Rule", "@Z:sIN:"), sc("pzInsKey", hkey, "@Z:sIN:")]])
    return [(job, key, "DemoApp:01-01-01"), (grp, gkey, "DemoApp"), (hist, hkey, "")]


def build_archive(td):
    recs = demo_records()
    contents = "Instance Key*RuleSet:Version*Rule Availability*Last Updated*Owning File\n" + "".join(
        "%s*%s**Thu Jan 01 01:01:01 GMT 2026*instances_00000.bin\n" % (k, rs) for _, k, rs in recs)
    app = {"pyRuleName": "DemoApp 01.01.01", "pyRuleSet": "DemoApp", "pyProductVersion": "01.01.01",
           "pyRuleSetList": ["DemoApp:01-01", "Framework:01-01"], "pyDependsOnList": [{"pyAppName": "Base"}]}
    jar = io.BytesIO()
    with zipfile.ZipFile(jar, "w") as z:
        z.writestr("META-INF/contents.txt", contents)
        z.writestr("META-INF/applications/DemoApp_01.01.01.json", json.dumps(app))
        z.writestr("instances_00000.bin", build_bin([r for r, _, _ in recs]))
    rap = os.path.join(td, "Demo_010101.zip")
    with zipfile.ZipFile(rap, "w") as z:
        z.writestr("Demo_010101_rules.jar", jar.getvalue())
        z.writestr("META-INF/MANIFEST.MF", "ArtifactName: Demo\nArtifactVersion: 01.01.01\nEngine-Version: 08-24-53\n")
    return rap


def test_parser(td, rap):
    out = os.path.join(td, "parsed")
    run([TOOLS + "parser_integration.py", rap, "--out-dir", out, "--strict"])
    d = json.load(open(out + "/integration-extract.json"))
    rep = json.load(open(out + "/parse-report.json"))
    assert rep["totals"]["failed"] == 0 and rep["totals"]["records_decoded"] == 3, rep["totals"]
    cc = list(rep["contents_check"].values())[0]
    assert cc["expected"] == 3 and cc["missing"] == 0 and cc["extra"] == 0, cc
    job = d["categories"]["job_schedulers"][0]
    P, S = job["properties"], job["summary"]
    assert P["pyActivityName"] == "DoWork" and S["activity"] == "DoWork"
    assert P["pyClientSecret"] == "***REDACTED***", "secret must be redacted"
    assert P["pyTokenLifetime"] == "900", "token lifetime is not a secret"
    assert "pyEmpty" not in P and "pyNothing" not in P and "pxObjClass" in P
    assert P["pyRecurrencePattern"]["pyStartTime"] == "063000", "nested page must decode"
    assert P["pyRules"] == [{"pyRuleName": "DoWork"}], "page list must decode: %r" % P.get("pyRules")
    assert S["start_time"] == "06:30" and S["time_zone"] == "Asia/Kolkata", S
    assert set(d["categories"]) == {"job_schedulers", "access_groups"}, "history rows must be skipped"
    grp = d["categories"]["access_groups"][0]["summary"]
    assert grp["roles"] == ["Demo:Admin", "Demo:User", "Demo:Api"], grp
    assert "differs" in grp["roles_note"], "count mismatch must be flagged: %r" % grp
    assert grp["work_pools"] == ["Demo-Work"]
    sch = json.load(open(out + "/specs/schedulers.json"))[0]
    assert sch["args"] == {"kind": "daily", "time": "06:30", "time_zone": "Asia/Kolkata", "run_on": "one-node"}, sch
    acc = json.load(open(out + "/specs/access.json"))
    assert acc["accessGroups"][0]["rolesNote"], acc
    assert "s3cr3t" not in open(out + "/integration-extract.json").read() + open(out + "/details.json").read()
    return out


def main():
    with tempfile.TemporaryDirectory() as td:
        rap = build_archive(td)
        parsed = test_parser(td, rap)

        # errors and edge cases
        run([TOOLS + "parser_integration.py", "missing.zip", "--out-dir", td + "/x"], expect=2)
        empty = os.path.join(td, "empty.zip")
        with zipfile.ZipFile(empty, "w") as z:
            z.writestr("a.txt", "x")
        run([TOOLS + "parser_integration.py", empty, "--out-dir", td + "/x"], expect=3)
        # a record with a broken section table is reported, not hidden, and --strict fails
        recs = demo_records()
        bad = bytearray(recs[0][0])
        bad[4:8] = struct.pack(">I", 9)  # wrong section count
        jar = io.BytesIO()
        with zipfile.ZipFile(jar, "w") as z:
            z.writestr("META-INF/contents.txt", "h\n%s*DemoApp:01**d*instances_00000.bin\n" % recs[0][1])
            z.writestr("instances_00000.bin", build_bin([bytes(bad)]))
        badzip = os.path.join(td, "bad.zip")
        with zipfile.ZipFile(badzip, "w") as z:
            z.writestr("X_rules.jar", jar.getvalue())
        run([TOOLS + "parser_integration.py", badzip, "--out-dir", td + "/y", "--strict"], expect=4)
        assert json.load(open(td + "/y/parse-report.json"))["failures"], "failure must be listed"

        # inventory + plan, using the parser's details
        inv = os.path.join(td, "inv.json")
        run([TOOLS + "extract_rap_inventory.py", rap, "--out", inv])
        d = json.load(open(inv))
        assert len(d["instances"]) == 2 and d["skipped"] == {"HISTORY-*": 1}, d["skipped"]
        run([EX + "plan_camunda_migration.py", inv, "--out-dir", td + "/plan", "--details", parsed + "/details.json"])
        plan = json.load(open(td + "/plan/migration-plan.json"))
        by = {i["pega_class"]: i for i in plan["items"]}
        assert by["RULE-ASYNC-JOBSCHEDULER"]["status"] == "ready", by["RULE-ASYNC-JOBSCHEDULER"]["status"]
        run([TOOLS + "extract_rap_inventory.py", "missing.zip"], expect=2)

        # tool locator: package layout, separate install via env var, and a clear failure when absent
        loc = EX + "locate_tools.py"
        f = json.loads(run([loc, "--rap", "X.zip", "--out-dir", "o"]))
        assert f["found"] and os.path.samefile(f["tools_dir"], TOOLS), f
        assert os.path.isfile(f["parser"]) and "parser_integration.py" in f["command"], f
        lone = os.path.join(td, "lone", "skills", "s", "scripts")
        os.makedirs(lone)
        import shutil
        shutil.copy(loc, lone)
        env = dict(os.environ, HOME=td, USERPROFILE=td)
        env.pop("PEGA_CAMUNDA_TOOLS", None)
        r = subprocess.run(PY + [os.path.join(lone, "locate_tools.py")], capture_output=True, text=True, cwd=td, env=env)
        assert r.returncode == 1 and "PEGA_CAMUNDA_TOOLS" in r.stderr, (r.returncode, r.stderr)
        env["PEGA_CAMUNDA_TOOLS"] = TOOLS.rstrip("/")
        r = subprocess.run(PY + [os.path.join(lone, "locate_tools.py")], capture_output=True, text=True, cwd=td, env=env)
        assert r.returncode == 0 and json.loads(r.stdout)["found"], (r.returncode, r.stderr)
        # a tools folder without parser_integration.py must not be accepted
        half = os.path.join(td, "half")
        os.makedirs(half)
        shutil.copy(TOOLS + "extract_rap_inventory.py", half)
        env["PEGA_CAMUNDA_TOOLS"] = half
        r = subprocess.run(PY + [os.path.join(lone, "locate_tools.py"), "--tools-dir", half], capture_output=True, text=True,
                           cwd=td, env=dict(env, PEGA_CAMUNDA_TOOLS=half))
        assert r.returncode == 1, "folder without parser_integration.py must be rejected"

        # generators
        gen = SK + "/pega-job-scheduler-to-camunda/scripts/schedule_to_camunda.py"
        out = json.loads(run([gen, "--kind", "daily", "--time", "09:00"]))
        assert out["camunda8"]["cron_6_field"] == ["0 0 9 * * *"], out
        run([gen, "--kind", "weekly", "--time", "09:00"], expect=2)
        r = json.loads(run([gen, "--spec", parsed + "/specs/schedulers.json", "--name", "DAILYJOB"]))
        assert r["camunda8"]["cron_6_field"] == ["0 30 6 * * *"], r
        conn = SK + "/pega-connector-to-camunda/scripts/connector_to_bpmn.py"
        spec = json.dumps({"type": "rest", "name": "GetThing", "url": "https://x.invalid/t", "auth": "bearer"})
        c = json.loads(run([conn, "-"], stdin=spec))
        assert "io.camunda:http-json:1" in c["bpmn_fragment"] and "secrets." in c["bpmn_fragment"]
        lst = os.path.join(td, "conns.json")
        json.dump([{"type": "rest", "name": "A", "url": "https://x.invalid"}, {"type": "mq", "name": "B"}], open(lst, "w"))
        assert len(json.loads(run([conn, lst]))) == 2
        svc = SK + "/pega-service-to-camunda/scripts/service_to_bpmn.py"
        s = json.loads(run([svc, "-"], stdin=json.dumps({"type": "soap", "name": "DoIt"})))
        assert s["bpmn_fragment"] is None and "facade" in s["strategy"].lower()
        acc = SK + "/pega-access-to-camunda-authorizations/scripts/access_to_authorizations.py"
        a = json.loads(run([acc, parsed + "/specs/access.json"]))
        assert any("differs" in x for x in a["assumptions"]), a["assumptions"]
        a = json.loads(run([acc, "-"], stdin=json.dumps({"accessGroups": [{"name": "A:USERS", "roles": ["A:SYSADM"]}]})))
        assert a["roles"][0]["kind"] == "admin" and a["assumptions"]
    print("smoke test passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        print("FAILED:", e, file=sys.stderr)
        sys.exit(1)
