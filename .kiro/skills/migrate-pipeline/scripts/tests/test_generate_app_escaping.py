"""PEGA-09: a Camunda 7 topic or implementation reference must never become code in the generated Java."""
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
import generate_app as g  # noqa: E402

BS = chr(92)
HOSTILE = [
    'x"); Runtime.getRuntime().exec("calc"); //',
    "*/ static { Runtime.getRuntime().exec(\"calc\"); } /*",
    "line1\nline2\r\nline3",
    "a" + BS + "u000a" + "static{}",
    "a" + BS + BS + "u000a",
    "a" + BS,
    "café     \U0001F600",
    "\u0000\u0007",
    "",
    "   ",
    "7-seven",
]


def strip_literals_and_comments(src: str) -> str:
    """The Java source with string literals and comments removed (a tiny lexer; unicode escapes are translated first, as javac does)."""
    # javac turns an unescaped-backslash-u sequence into its character before anything else
    src = re.sub(r"(?<!\\)((?:\\\\)*)\\u([0-9a-fA-F]{4})", lambda m: m.group(1) + chr(int(m.group(2), 16)), src)
    out, i, n = [], 0, len(src)
    while i < n:
        if src.startswith("//", i):
            while i < n and src[i] != "\n":
                i += 1
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            assert j != -1, "unterminated comment"
            i = j + 2
        elif src[i] == '"':
            i += 1
            while src[i] != '"':
                assert src[i] != "\n", "newline inside a string literal"
                i += 2 if src[i] == "\\" else 1
            i += 1
            out.append('""')
        else:
            out.append(src[i])
            i += 1
    return "".join(out)


@pytest.mark.parametrize("hostile", HOSTILE)
def test_hostile_topic_and_reference_stay_inert(hostile):
    cls, src = g.render_stub_worker("demo", hostile, hostile, {hostile: hostile})
    assert re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*Worker", cls)
    code = strip_literals_and_comments(src)
    # the code skeleton is the same as for a harmless topic (injection would add statements or members)
    _, benign = g.render_stub_worker("demo", "ok", "ok", {"k": "v"})
    assert code.replace(cls, "X") == strip_literals_and_comments(benign).replace("OkWorker", "X")
    assert BS not in src.split("/**", 1)[1].split("*/", 1)[0]


def test_string_escaper_cases():
    assert g.java_string('a"b') == 'a' + BS + '"b'
    assert g.java_string(BS + "u000a") == BS * 2 + "u000a"
    assert g.java_string("\n") == BS + "n"
    assert g.java_string(" ") == BS + "u2028"
    assert g.java_string("\U0001F600") == BS + "ud83d" + BS + "ude00"
    assert g.java_string("") == ""


def test_comment_sanitiser():
    c = g.java_comment("a*/b/*c" + BS + "u000a\ndé")
    assert "*/" not in c and "/*" not in c and BS not in c and "\n" not in c and c.isascii()


def test_identifier_sanitiser():
    assert g.java_identifier("") == "Unnamed"
    assert g.java_identifier("9lives") == "J9lives"
    assert g.java_identifier('x"); evil();//') == "XEvil"
    assert g.java_identifier("café") == "Caf"


@pytest.mark.skipif(shutil.which("javac") is None, reason="javac not on PATH")
@pytest.mark.parametrize("hostile", HOSTILE[:8])
def test_generated_java_compiles_without_injection(hostile, tmp_path):
    cls, src = g.render_stub_worker("demo", hostile, hostile, {"k": hostile})
    stubs = tmp_path / "stubs"
    for rel, body in {
        "io/camunda/client/annotation/JobWorker.java": "package io.camunda.client.annotation; public @interface JobWorker { String type(); }",
        "org/slf4j/Logger.java": "package org.slf4j; public interface Logger { void info(String f, Object o); }",
        "org/slf4j/LoggerFactory.java": "package org.slf4j; public class LoggerFactory { public static Logger getLogger(Class<?> c){return null;} }",
        "org/springframework/stereotype/Component.java": "package org.springframework.stereotype; public @interface Component {}",
    }.items():
        (stubs / rel).parent.mkdir(parents=True, exist_ok=True)
        (stubs / rel).write_text(body, encoding="utf-8")
    target = tmp_path / "demo" / "worker" / f"{cls}.java"
    target.parent.mkdir(parents=True)
    target.write_text(src, encoding="utf-8")
    files = [str(p) for p in stubs.rglob("*.java")] + [str(target)]
    done = subprocess.run(["javac", "-encoding", "UTF-8", "-d", str(tmp_path / "out")] + files, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr


def test_end_to_end_hostile_binding_generates_inert_worker(workspace):
    import json
    from mfixtures import run_tool
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    path = next((workspace / "migration").glob("*-migration-bindings.json"))
    data = json.loads(path.read_text(encoding="utf8"))
    evil = 'x"); Runtime.getRuntime().exec("calc"); //'
    data["jobTypeBindings"][0].update(jobType=evil, c7Reference="*/ static{ evil(); } /*", c7Implementation="*/ static{ evil(); } /*")
    path.write_text(json.dumps(data), encoding="utf8")
    done = run_tool("generate_app.py", "--project", str(workspace))
    assert done.returncode == 0, done.stdout + done.stderr
    workers = list((workspace / "app").rglob("worker/*.java"))
    hit = [w for w in workers if "calc" in w.read_text(encoding="utf8")]
    assert len(hit) == 1
    src = hit[0].read_text(encoding="utf8")
    assert 'type = "x\\"); Runtime' in src
    assert "*/ static" not in src
    assert "exec" not in strip_literals_and_comments(src) and "evil" not in strip_literals_and_comments(src)
