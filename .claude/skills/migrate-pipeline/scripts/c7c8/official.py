"""Official Camunda Diagram Converter CLI integration (downloaded at run time, never vendored).

The CLI is Camunda software under its own license; this module only downloads the released JAR
from GitHub into <tools_home>/diagram-converter/<version>/ and runs it as an external process.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import urllib.request
from pathlib import Path

from .common import app_stack, tools_home

RELEASES = "https://github.com/camunda/camunda-7-to-8-migration-tooling/releases/download"


def converter_version(target: str) -> str:
    """The Diagram Converter release for a target, as recorded in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json."""
    return app_stack(target)["diagramConverter"]

# official messageId -> our finding category (standard §7); unmapped ids become official-<id>
CATEGORY_MAP = {
    "delegate-expression-as-job-type": "job-type-derived", "delegate-expression-as-job-type-null": "job-type-collision",
    "class-as-job-type": "job-type-derived", "expression-method-as-job-type": "job-type-derived",
    "delegate-implementation-no-default-job-type": "job-type-collision", "topic": "job-type-derived",
    "expression": "juel-simple", "expression-method-not-possible": "juel-method-call",
    "expression-execution-not-available": "juel-execution-access",
    "internal-script": "script-feel", "script-job-type": "script-to-worker", "script-format": "script-to-worker",
    "camunda-script": "script-to-worker", "script-on-conditional-flow": "script-to-worker", "script-on-conditional-event": "script-to-worker",
    "input-output-parameter-is-no-expression": "input-output-complex", "field-content": "field-injection",
    "execution-listener-supported": "execution-listener", "execution-listener-on-start-event": "execution-listener-unsupported",
    "execution-listener-not-supported": "execution-listener-unsupported", "execution-listener-field": "field-injection",
    "task-listener-supported": "task-listener", "no-timeout-listener": "task-listener", "task-listener-not-supported": "task-listener",
    "attribute-removed": "attribute-removed", "element-not-supported-hint": "unsupported-element",
    "element-not-supported-prefix": "unsupported-element", "element-not-transformable": "unsupported-element",
    "collection": "multi-instance", "collection-hint": "multi-instance", "loop-cardinality": "loop-cardinality",
    "timer-expression-not-supported": "timer-unsupported", "correlation-key-hint": "message-correlation",
    "conditional-flow": "conditional-flow", "inclusive-gateway-join": "unsupported-element",
    "form-data": "form-generated", "form-key-embedded": "form-embedded", "form-key-camunda-form": "form-camunda",
    "form-key-external": "form-external", "form-key-expression": "form-expression",
    "in-out-business-key": "business-key", "in-out-business-key-not-supported": "business-key",
    "only-feel-supported": "dmn-expression-language", "input-variable": "dmn-input-variable",
    "type-ref": "dmn-type", "result-variable": "decision-result-mapping", "map-decision-result": "decision-result-mapping",
    "connector-id": "connector", "property": "attribute-removed", "failed-job-retry-time-cycle": "attribute-removed",
}


def java_major(java: str = "java") -> int | None:
    exe = shutil.which(java) or java
    try:
        out = subprocess.run([exe, "-version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = re.search(r'version "(\d+)(?:\.(\d+))?', out.stderr + out.stdout)
    if not m:
        return None
    major = int(m.group(1))
    return int(m.group(2)) if major == 1 and m.group(2) else major


def jar_path(version: str) -> Path:
    return tools_home() / "diagram-converter" / version / f"camunda-7-to-8-diagram-converter-cli-{version}.jar"


class ConverterNotDownloaded(OSError):
    """The official converter is not in the tools home. A run never downloads it: a person does, on purpose."""


def ensure_jar(version: str) -> Path:
    """The downloaded converter JAR, or ConverterNotDownloaded. Never touches the network."""
    path = jar_path(version)
    if path.is_file() and path.stat().st_size > 1_000_000:
        return path
    raise ConverterNotDownloaded(
        f"the official Diagram Converter {version} is not in {path.parent}. A person fetches it once, before the run: "
        f"python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target <target> --confirm-download")


def download_jar(version: str) -> Path:
    """Downloads the converter release from GitHub into the tools home (the only network call of the converter)."""
    path = jar_path(version)
    path.parent.mkdir(parents=True, exist_ok=True)
    url = f"{RELEASES}/{version}/camunda-7-to-8-diagram-converter-cli-{version}.jar"
    tmp = path.with_suffix(".part")
    print(f"Downloading official Diagram Converter CLI {version} ...")
    with urllib.request.urlopen(url, timeout=300) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out)
    tmp.replace(path)
    return path


def run(jar: Path, work_dir: Path, target: str, *, check: bool = False, extra: list[str] | None = None) -> tuple[list[dict], subprocess.CompletedProcess]:
    """Run the CLI on work_dir (files are converted next to the originals with prefix converted-c8-)."""
    cmd = ["java", "-Dfile.encoding=UTF-8", "-jar", str(jar), "local", ".", f"--platform-version={target}.0", "--json", "-o"]
    if check:
        cmd.append("--check")
    cmd += list(extra or [])  # e.g. --add-data-migration-execution-listener (the runtime Data Migrator's prerequisite)
    proc = subprocess.run(cmd, cwd=work_dir, capture_output=True, text=True, timeout=900)
    report = work_dir / "analysis-results.json"
    results = json.loads(report.read_text(encoding="utf-8")) if report.is_file() else []
    return results, proc


COMPONENTS = {  # release asset of github.com/camunda/camunda-7-to-8-migration-tooling (verified in the release 2026-11-10)
    "converter": "camunda-7-to-8-diagram-converter-cli-{v}.jar",
    "data-migrator": "camunda-7-to-8-data-migrator-{v}.zip",
    "recipes": "camunda-7-to-8-code-conversion-recipes-{v}.jar",
}


def component_dir(component: str, version: str) -> Path:
    return tools_home() / ("diagram-converter" if component == "converter" else component) / version


def download_component(component: str, version: str) -> Path:
    """Downloads one release asset into the tools home (a person runs this once, with --confirm-download). The data migrator
    zip is unpacked; a single top-level folder inside it is flattened so start.sh/start.bat sit directly in the target folder."""
    if component == "converter":
        return download_jar(version)
    import tempfile
    import zipfile
    name = COMPONENTS[component].format(v=version)
    dest = component_dir(component, version)
    dest.mkdir(parents=True, exist_ok=True)
    url = f"{RELEASES}/{version}/{name}"
    print(f"Downloading {name} ...")
    with tempfile.TemporaryDirectory() as tmp:
        part = Path(tmp) / name
        with urllib.request.urlopen(url, timeout=600) as resp, open(part, "wb") as out:
            shutil.copyfileobj(resp, out)
        if not name.endswith(".zip"):
            shutil.copy2(part, dest / name)
            return dest / name
        with zipfile.ZipFile(part) as z:
            for m in z.namelist():  # refuse path traversal in a downloaded archive
                if m.startswith(("/", "\\")) or ".." in Path(m).parts:
                    raise OSError(f"unsafe path in archive: {m}")
            z.extractall(Path(tmp) / "x")
        root = Path(tmp) / "x"
        tops = [c for c in root.iterdir()]
        src = tops[0] if len(tops) == 1 and tops[0].is_dir() else root
        for item in src.iterdir():
            target = dest / item.name
            if target.exists():
                shutil.rmtree(target) if target.is_dir() else target.unlink()
            shutil.move(str(item), str(target))
    return dest
