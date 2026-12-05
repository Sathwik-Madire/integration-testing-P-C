"""set_env_value cannot be made to write a second line, never echoes a value, replaces in place and writes atomically."""
from __future__ import annotations

import os
import re
from pathlib import Path

import pytest

import envfile

SECRET = "s3cr3t-VALUE-9f2"


@pytest.fixture(autouse=True)
def clean_environment():
    before = dict(os.environ)
    yield
    for key in list(os.environ):
        if key.startswith("P2C_ENV_") and key not in before:
            del os.environ[key]


@pytest.mark.parametrize("char", [
    "\n", "\r", "\x00", "\x0b", "\x0c", "\x1c", "\x1d", "\x1e", "\x85", " ", " ", "\x1b", "\x7f",
], ids=lambda c: f"U+{ord(c):04X}")
def test_every_line_breaking_or_control_character_is_refused_and_nothing_is_written(tmp_path, char):
    target = tmp_path / ".env"
    target.write_text("KEEP=1\n", encoding="utf-8")
    with pytest.raises(ValueError) as error:
        envfile.set_env_value("P2C_ENV_A", f"{SECRET}{char}EVIL=1", target)
    assert SECRET not in str(error.value) and "EVIL" not in str(error.value)
    assert target.read_text(encoding="utf-8") == "KEEP=1\n"
    assert "P2C_ENV_A" not in os.environ


def test_a_value_that_looks_like_a_second_assignment_is_one_line_when_it_has_no_break(tmp_path):
    target = tmp_path / ".env"
    envfile.set_env_value("P2C_ENV_A", "x EVIL=1 # not a comment break", target)
    assert target.read_text(encoding="utf-8") == "P2C_ENV_A=x EVIL=1 # not a comment break\n"
    assert re.findall(r"(?m)^[A-Za-z_]\w*=", target.read_text(encoding="utf-8")) == ["P2C_ENV_A="]


def test_a_tab_and_unicode_text_are_allowed(tmp_path):
    target = tmp_path / ".env"
    envfile.set_env_value("P2C_ENV_A", "a\tb é中", target)
    assert target.read_text(encoding="utf-8") == "P2C_ENV_A=a\tb é中\n"


@pytest.mark.parametrize("key", ["", "1ABC", "A=B", "A B", "A\nB", "A B", "A-B", "A.B", "../X", " A", "A ", "é"])
def test_invalid_key_names_are_refused_without_naming_the_key_or_value(tmp_path, key):
    target = tmp_path / ".env"
    with pytest.raises(ValueError) as error:
        envfile.set_env_value(key, SECRET, target)
    assert SECRET not in str(error.value)
    assert not target.exists()


@pytest.mark.parametrize("key,value", [(None, "v"), (7, "v"), ("P2C_ENV_A", None), ("P2C_ENV_A", 5), ("P2C_ENV_A", b"bytes")])
def test_non_text_arguments_are_refused(tmp_path, key, value):
    with pytest.raises(ValueError):
        envfile.set_env_value(key, value, tmp_path / ".env")
    assert not (tmp_path / ".env").exists()


def test_a_very_long_value_is_refused_before_anything_is_written_and_a_long_one_within_the_limit_works(tmp_path):
    target = tmp_path / ".env"
    target.write_text("KEEP=1\n", encoding="utf-8")
    with pytest.raises(ValueError) as error:
        envfile.set_env_value("P2C_ENV_A", "x" * (envfile.MAX_VALUE_LENGTH + 1), target)
    assert "longer than" in str(error.value) and "xxxx" not in str(error.value)
    assert target.read_text(encoding="utf-8") == "KEEP=1\n" and "P2C_ENV_A" not in os.environ
    envfile.set_env_value("P2C_ENV_A", "y" * envfile.MAX_VALUE_LENGTH, target)
    assert os.environ["P2C_ENV_A"] == "y" * envfile.MAX_VALUE_LENGTH


def test_an_existing_key_is_replaced_in_place_and_comments_other_keys_and_order_are_kept(tmp_path):
    target = tmp_path / ".env"
    target.write_text("# header\nFIRST=1\n  P2C_ENV_A = old\n# P2C_ENV_A=commented\nLAST=9\n", encoding="utf-8")
    envfile.set_env_value("P2C_ENV_A", "new", target)
    assert target.read_text(encoding="utf-8") == "# header\nFIRST=1\nP2C_ENV_A=new\n# P2C_ENV_A=commented\nLAST=9\n"


def test_lines_with_other_separators_inside_them_are_not_split_or_rewritten(tmp_path):
    target = tmp_path / ".env"
    original = "# note with a separator\nOTHER=a b\nKEEP=1\n"
    target.write_text(original, encoding="utf-8")
    envfile.set_env_value("P2C_ENV_A", "v", target)
    assert target.read_text(encoding="utf-8") == original + "P2C_ENV_A=v\n"


def test_a_windows_file_keeps_its_line_endings_on_replacement(tmp_path):
    target = tmp_path / ".env"
    target.write_bytes(b"A=1\r\nP2C_ENV_A=old\r\nB=2\r\n")
    envfile.set_env_value("P2C_ENV_A", "new", target)
    assert target.read_bytes() == b"A=1\r\nP2C_ENV_A=new\r\nB=2\r\n"


def test_a_missing_final_newline_and_a_missing_file_are_both_handled(tmp_path):
    target = tmp_path / "sub" / ".env"
    envfile.set_env_value("P2C_ENV_A", "1", target)
    assert target.read_text(encoding="utf-8") == "P2C_ENV_A=1\n"
    target.write_text("X=1", encoding="utf-8")
    envfile.set_env_value("P2C_ENV_A", "2", target)
    assert target.read_text(encoding="utf-8") == "X=1\nP2C_ENV_A=2\n"


def test_the_write_is_atomic_a_failed_move_leaves_the_original_and_no_temporary_file(tmp_path, monkeypatch):
    target = tmp_path / ".env"
    target.write_text("KEEP=1\n", encoding="utf-8")

    def boom(src, dst):
        raise OSError("disk says no")

    monkeypatch.setattr(envfile.os, "replace", boom)
    with pytest.raises(OSError):
        envfile.set_env_value("P2C_ENV_A", SECRET, target)
    assert target.read_text(encoding="utf-8") == "KEEP=1\n"
    assert [p.name for p in tmp_path.iterdir()] == [".env"]
    assert "P2C_ENV_A" not in os.environ


def test_the_environment_changes_only_after_the_file_was_written(tmp_path, monkeypatch):
    target = tmp_path / ".env"
    order: list[str] = []
    real_replace = envfile.os.replace

    def replace(src, dst):
        order.append("file")
        real_replace(src, dst)

    monkeypatch.setattr(envfile.os, "replace", replace)

    class Spy(dict):
        def __setitem__(self, key, value):
            order.append("environ")
            super().__setitem__(key, value)

    monkeypatch.setattr(envfile.os, "environ", Spy(os.environ))
    envfile.set_env_value("P2C_ENV_A", "1", target)
    assert order == ["file", "environ"]


def test_an_unreadable_existing_file_fails_without_echoing_the_value(tmp_path):
    target = tmp_path / ".env"
    target.write_bytes(b"\xff\xfe\x00bad")
    with pytest.raises(UnicodeDecodeError) as error:
        envfile.set_env_value("P2C_ENV_A", SECRET, target)
    assert SECRET not in str(error.value)


# ------------------------------------------------------------------ no other writer of a .env in the service
def _service_sources():
    root = Path(__file__).resolve().parents[1]
    return [p for p in root.rglob("*.py") if ".venv" not in p.parts and "tests" not in p.parts and "__pycache__" not in p.parts]


def test_only_envfile_writes_a_dotenv_and_its_only_caller_passes_a_file_stem():
    writers = []
    callers = []
    for source in _service_sources():
        text = source.read_text(encoding="utf-8", errors="replace")
        if re.search(r"""(open|Path)\([^)]*\.env['"]""", text) and re.search(r"write|\"w\"|'w'|\"a\"|'a'", text) and source.name != "envfile.py":
            writers.append(source.name)
        if "set_env_value(" in text and source.name != "envfile.py":
            callers.append((source.name, re.findall(r"set_env_value\(([^)]*)\)", text)))
    assert writers == []
    assert callers == [("pipeline_runner.py", ['"PROJECT_NAME", entry.stem'])]


def test_the_project_name_a_run_remembers_cannot_inject_a_line(tmp_path):
    # `entry.stem` is a file name: on a system that allows it, a name with a line break is refused, not written
    target = tmp_path / ".env"
    with pytest.raises(ValueError):
        envfile.set_env_value("PROJECT_NAME", "export\nINJECTED=1", target)
    assert not target.exists()
