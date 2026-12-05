#!/usr/bin/env python3
"""
generate_app.py -- Stage 5 scaffold: create/refresh projects/<slug>/app (Camunda 8 Spring Boot app).

    python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug> [--group-id <id>] [--package <pkg>]

* pom.xml, Application.java (@Deployment of src/main/resources/camunda/**), application.yaml from
  .claude/skills/c8-worker-app/references templates (only if absent).
* copies projects/<slug>/resources/* to app/src/main/resources/camunda/ (always refreshed).
* one worker STUB per job type in jobTypeBindings[] whose status is `planned` (stub = completes the
  job and returns bindings stubOutputs[jobType] as variables, TODO for business logic); sets status `stub`.
  Job types already implemented (a @JobWorker exists in app/src/main/java) are left untouched.
Never overwrites an existing worker class.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))
from c7c8.common import DEFAULT_TARGET, Project, app_stack, now_iso, read_json, write_json  # noqa: E402

REF = _SKILLS / "c8-worker-app" / "references"


def pascal(s: str) -> str:
    parts = re.split(r"[^A-Za-z0-9]+", s)
    return "".join(p[:1].upper() + p[1:] for p in parts if p)


def java_identifier(s: str, default: str = "Unnamed") -> str:
    """A legal ASCII Java identifier built from ``s`` (never empty, never starts with a digit)."""
    ident = pascal(str(s))
    if not ident:
        ident = default
    if ident[0].isdigit():
        ident = "J" + ident
    return ident


def java_string(s: str) -> str:
    r"""The body of a Java string literal (without quotes) for any text.

    Backslash and quote are escaped; control and non-ASCII characters become backslash-u escapes (UTF-16 units). A backslash in the
    input is doubled, so text such as backslash-u000a stays inert: javac translates unicode escapes before lexing, but not one whose
    backslash is itself escaped.
    """
    bs = chr(92)
    out = []
    for ch in str(s):
        o = ord(ch)
        if ch == bs:
            out.append(bs + bs)
        elif ch == '"':
            out.append(bs + '"')
        elif ch == chr(10):
            out.append(bs + "n")
        elif ch == chr(13):
            out.append(bs + "r")
        elif ch == chr(9):
            out.append(bs + "t")
        elif 0x20 <= o < 0x7F:
            out.append(ch)
        elif o > 0xFFFF:
            o -= 0x10000
            out.append(f"{bs}u{0xD800 + (o >> 10):04x}{bs}u{0xDC00 + (o & 0x3FF):04x}")
        else:
            out.append(f"{bs}u{o:04x}")
    return "".join(out)


def java_comment(s: str, limit: int = 200) -> str:
    """Text that is safe inside a Java comment: one line of printable ASCII, no comment delimiters, no backslash (javac translates
    unicode escapes even inside comments), no markup."""
    text = "".join(ch if 0x20 <= ord(ch) < 0x7F else "?" for ch in str(s))
    text = text.replace(chr(92), "/").replace("*/", "* /").replace("/*", "/ *").replace("<", "(").replace(">", ")")
    return text[:limit]


def java_literal(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v) + ("L" if isinstance(v, int) and abs(v) > 2**31 else "")
    return '"' + java_string(v) + '"'


def render_stub_worker(pkg: str, name: str, ref: str, outputs: dict) -> tuple[str, str]:
    """(class name, Java source) of the stub worker for job type ``name``; every interpolated value is escaped for its place."""
    cls = f"{java_identifier(name)}Worker"
    body = ", ".join(f'"{java_string(k)}", {java_literal(v)}' for k, v in outputs.items())
    lit, note, c_ref = java_string(name), java_comment(name), java_comment(ref)
    return cls, f"""package {pkg}.worker;

import io.camunda.client.annotation.JobWorker;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * STUB for job type "{note}" (Camunda 7: {c_ref}).
 * TODO: port the business logic. Workers run at-least-once: make the side effect idempotent.
 */
@Component
public class {cls} {{

  private static final Logger LOG = LoggerFactory.getLogger({cls}.class);

  @JobWorker(type = "{lit}")
  public Map<String, Object> handle() {{
    LOG.info("stub worker completed: {{}}", "{lit}");
    return Map.of({body});
  }}
}}
"""


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--group-id")
    ap.add_argument("--package")
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    inv = read_json(project.inventory, "inventory")
    b = read_json(project.bindings, "bindings")
    slug = project.slug
    # The base package is the project name without hyphens, directly under src/main/java (no org/ or com/ folders), as for every other engine.
    pkg = a.package or re.sub(r"[^a-z0-9]", "", slug)
    if pkg.split(".")[-1][:1].isdigit():
        pkg = ".".join(pkg.split(".")[:-1] + ["p" + pkg.split(".")[-1]])
    app = project.app
    java = app / "src" / "main" / "java" / Path(*pkg.split("."))
    (java / "worker").mkdir(parents=True, exist_ok=True)
    (app / "src" / "main" / "resources" / "camunda").mkdir(parents=True, exist_ok=True)
    (app / "src" / "test" / "java" / Path(*pkg.split("."))).mkdir(parents=True, exist_ok=True)

    stack = app_stack(b.get("meta", {}).get("target") or DEFAULT_TARGET)
    subs = {"{{artifactId}}": f"{slug}-app", "{{groupId}}": a.group_id or pkg, "{{name}}": inv["meta"]["projectName"],
            "{{springBootVersion}}": stack["springBoot"], "{{javaVersion}}": stack["java"], "{{camundaVersion}}": stack["starterVersion"],
            "{{httpclient5Version}}": stack["httpclient5"], "{{httpcore5Version}}": stack["httpcore5"]}
    (app / "src" / "test" / "resources").mkdir(parents=True, exist_ok=True)
    for tpl, dest in (("pom-template.xml", app / "pom.xml"), ("application-template.yaml", app / "src/main/resources/application.yaml"),
                      ("application-cpt-template.yaml", app / "src/test/resources/application-cpt.yaml")):
        if not dest.exists():
            text = (REF / tpl).read_text(encoding="utf-8")
            for k, v in subs.items():
                text = text.replace(k, v)
            dest.write_text(text, encoding="utf-8")
    app_class = java / "Application.java"
    if not app_class.exists():
        app_class.write_text(f"""package {pkg};

import io.camunda.client.annotation.Deployment;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
@Deployment(resources = {{"classpath*:/camunda/*.bpmn", "classpath*:/camunda/*.dmn", "classpath*:/camunda/*.form"}})
public class Application {{
  public static void main(String[] args) {{
    SpringApplication.run(Application.class, args);
  }}
}}
""", encoding="utf-8")
    dst_res = app / "src" / "main" / "resources" / "camunda"
    for f in project.resources.iterdir():
        if f.is_file():
            shutil.copy2(f, dst_res / f.name)

    # a generated stub declares its @JobWorker too, but it is not an implementation
    sources = (p.read_text(encoding="utf-8", errors="replace") for p in (app / "src/main/java").rglob("*.java"))
    implemented = {jt for src in sources if "STUB for job type" not in src
                   for jt in re.findall(r'@JobWorker\s*\(\s*type\s*=\s*"([^"]+)"', src)}
    created = []
    stub_outputs = b.get("stubOutputs", {})
    for jt in b.get("jobTypeBindings", []):
        name = jt["jobType"]
        if name in implemented:
            if jt["status"] in ("planned", "stub"):
                jt["status"] = "implemented"
            continue
        if jt["status"] not in ("planned", "stub"):
            continue
        if not str(name).strip():
            print("skipped a job type binding with an empty name")
            continue
        outputs = stub_outputs.get(name, {})
        ref = jt.get("c7Reference") or jt.get("c7Implementation") or ""
        cls, source = render_stub_worker(pkg, name, ref, outputs)
        (java / "worker" / f"{cls}.java").write_text(source, encoding="utf-8")
        jt["status"] = "stub"
        jt["workerClass"] = f"{pkg}.worker.{cls}"
        jt["workerMethod"] = "handle"
        created.append(name)
    for jt in b.get("jobTypeBindings", []):
        if jt["jobType"] in implemented:
            jt["status"] = "implemented"
    b["meta"]["lastModified"] = now_iso()
    write_json(project.bindings, b)
    print(f"app at {app} (package {pkg}); resources copied: {len(list(dst_res.iterdir()))}; stub workers created: {created}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
