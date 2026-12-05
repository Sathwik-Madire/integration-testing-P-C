"""The whole pipeline on real exports, in ONE process: migrated projects, then the integration, DMN and UI conversions.

Several writers share the process-wide ElementTree namespace registry (``ET.register_namespace``). A writer that relies on a prefix
registered earlier by another one produces XML with an unbound prefix. So after a run every generated ``.bpmn``, ``.dmn`` and ``.xml``
file is parsed, and each conversion must have run without error. Skipped when no export zip is available.

``PEGA_TEST_EXPORTS`` (default ``S:\\projects``) holds the zips; only those up to ``PEGA_TEST_EXPORTS_MAX_MB`` (default 3) are used,
because decoding a large export takes minutes. Set ``PEGA_TEST_EXPORTS_MAX_MB=100`` to run all of them.
"""
import asyncio
import json
import os
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

import conversions
from migration.targets.common import long_path
from projects import ProjectEntry

EXPORTS = Path(os.environ.get("PEGA_TEST_EXPORTS", r"S:\projects"))
MAX_BYTES = float(os.environ.get("PEGA_TEST_EXPORTS_MAX_MB", "3")) * 1024 * 1024
ZIPS = sorted(p for p in EXPORTS.glob("*.zip") if p.stat().st_size <= MAX_BYTES) if EXPORTS.is_dir() else []
NOT_GENERATED = {"xml", "source", "scan", "parsed"}  # the decoded rule XML and the inputs are not generated output


def generated_xml_problems(output: Path) -> tuple[int, list[tuple[str, str]]]:
    """(files parsed, [(file, error)]) for every .bpmn/.dmn/.xml a run generated."""
    total, bad = 0, []
    base = Path(long_path(output))
    for top in sorted(p for p in base.iterdir() if p.is_dir() and p.name not in NOT_GENERATED):
        for path in top.rglob("*"):
            if path.is_file() and path.suffix.lower() in {".bpmn", ".dmn", ".xml"}:
                total += 1
                try:
                    ET.parse(str(path))
                except (ET.ParseError, OSError) as error:  # an unbound prefix is a ParseError
                    bad.append((path.relative_to(base).as_posix(), str(error)[:100]))
    return total, bad


@pytest.mark.skipif(not ZIPS, reason="no Pega export zips found (set PEGA_TEST_EXPORTS / PEGA_TEST_EXPORTS_MAX_MB)")
@pytest.mark.parametrize("zip_path", ZIPS, ids=[z.stem[:24] for z in ZIPS])
def test_a_real_export_runs_through_every_stage_and_all_generated_xml_is_well_formed(zip_path, tmp_path):
    import pipeline_runner
    entry = ProjectEntry(name=zip_path.name, stem=zip_path.stem, path=zip_path, is_zip=True, mtime=zip_path.stat().st_mtime)
    out = tmp_path / "out"
    stages = []
    asyncio.run(pipeline_runner.run_pipeline(entry, out, force=True, progress=lambda s, m: stages.append(s)))
    assert stages.index("migrate") < stages.index("convert") < stages.index("verify")

    summary = json.loads((out / "conversions" / "summary.json").read_text(encoding="utf-8"))["kinds"]
    assert set(summary) == {"integrations", "dmn", "ui"}
    errors = {k: v for k, v in summary.items() if v["status"] == "error"}
    # ui_migration exits 1 for an export with records it cannot convert (BankProc); the others must not error.
    assert not {k for k in errors} - {"ui"}, errors

    parsed, bad = generated_xml_problems(out)
    assert parsed > 0
    assert not bad, bad


@pytest.mark.skipif(not ZIPS, reason="no Pega export zips found")
def test_the_writers_do_not_depend_on_the_order_they_run_in(tmp_path):
    """Run the migrated projects after the conversions, in the same process: the files must still parse."""
    import pipeline_runner
    zip_path = ZIPS[0]
    entry = ProjectEntry(name=zip_path.name, stem=zip_path.stem, path=zip_path, is_zip=True, mtime=zip_path.stat().st_mtime)
    out = tmp_path / "out"
    asyncio.run(pipeline_runner.run_pipeline(entry, out, force=True, progress=lambda s, m: None))
    from migration.generate import generate_projects
    conversions.run_conversions(out)                                   # conversions first ...
    generate_projects(out / "analysis" / "analysis_results.json", out / "projects")  # ... then the projects again
    conversions.run_conversions(out, ("integrations",))                # ... and an integration run after them
    _, bad = generated_xml_problems(out)
    assert not bad, bad
