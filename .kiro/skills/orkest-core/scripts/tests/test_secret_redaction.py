"""Secrets in an uploaded file: found, listed in plain words with a masked sample, replaced by an example of the same shape, and never found again."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))
import document_guard as guard  # noqa: E402

RULES = guard.load_rules()
GUARD = TOOLS / "document_guard.py"

# Built from pieces so that this file itself holds no secret-looking text.
AWS = "AKIA" + "ABCDEFGHIJKLMNOP"
GITHUB = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
PASSWORD = "Summer2024" + "!x"
PEM_HEAD = "-----BEGIN RSA " + "PRIVATE KEY-----"
PEM_FOOT = "-----END RSA " + "PRIVATE KEY-----"
BRD = ("# Business requirements\n\nThe purpose of this document is to describe the scope and the requirements of the process.\n\n"
       "## Requirements\n- The system shall let a clerk approve a request.\n\n")


def text_with(*lines: str) -> str:
    return BRD + "\n".join(lines) + "\n"


def write(tmp_path: Path, name: str, text: str) -> Path:
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return path


def test_every_secret_is_replaced_by_an_example_and_listed_with_its_line_and_a_masked_sample():
    text = text_with(f"key {AWS}", f"token {GITHUB}", f"password = {PASSWORD}", PEM_HEAD, "MIIEvQIBADANBg", PEM_FOOT)
    cleaned, changes = guard.redact_text(text, RULES)
    for secret in (AWS, GITHUB, PASSWORD, "MIIEvQIBADANBg", PEM_HEAD):
        assert secret not in cleaned
    assert "AKIAIOSFODNN7EXAMPLE" in cleaned and "password = <YOUR_PASSWORD_EXAMPLE>" in cleaned and "-----BEGIN EXAMPLE PRIVATE KEY-----" in cleaned
    assert [c["kind"] for c in changes] == ["cloud access key", "GitHub token", "password, secret or key value", "private key"]
    assert [c["line"] for c in changes][:3] == [text.split("\n").index(f"key {AWS}") + 1, text.split("\n").index(f"token {GITHUB}") + 1, text.split("\n").index(f"password = {PASSWORD}") + 1]
    assert all("becomes" in c and "masked" in c for c in changes)


def test_the_list_never_holds_the_secret_itself_not_even_a_long_fragment():
    text = text_with(f"key {AWS}", f"token {GITHUB}", f"password = {PASSWORD}")
    _, changes = guard.redact_text(text, RULES)
    out = json.dumps(changes)
    for secret in (AWS, GITHUB, PASSWORD):
        for i in range(len(secret) - 5):
            assert secret[i:i + 6] not in out, secret[i:i + 6]


def test_a_cleaned_text_has_no_secret_left_and_the_checker_no_longer_warns():
    text = text_with(f"key {AWS}", f"password = {PASSWORD}", PEM_HEAD, "MIIEvQIBADANBg", PEM_FOOT)
    cleaned, _ = guard.redact_text(text, RULES)
    assert guard.redact_text(cleaned, RULES)[1] == []


def test_an_example_from_a_vendors_own_documentation_is_not_a_secret():
    assert guard.redact_text("the key AKIAIOSFODNN7EXAMPLE is only an example", RULES)[1] == []


def test_the_replacement_names_the_kind_of_value_the_document_needs():
    cleaned, _ = guard.redact_text('api_key: "' + "Zx9" + 'q8W7e6R5t4Y3"\nauth-token = ' + "Ab1!" + "Cd2@Ef3#", RULES)
    assert "<YOUR_API_KEY_EXAMPLE>" in cleaned and "<YOUR_AUTH_TOKEN_EXAMPLE>" in cleaned


def test_the_check_reports_the_changes_and_whether_the_file_can_be_cleaned_here(tmp_path):
    report = guard.check_file(write(tmp_path, "brd.md", text_with(f"key {AWS}", f"key {AWS}")), "requirements")
    finding = next(f for f in report["findings"] if f["id"] == "secret-aws-key")
    assert finding["severity"] == "warn" and finding["redactable"] is True
    assert [c["line"] is not None for c in finding["changes"]] == [True, True]
    assert AWS not in json.dumps(report)


def test_a_word_file_is_reported_as_cleanable_and_without_line_numbers(tmp_path):
    docx_lib = pytest.importorskip("docx")
    docx = tmp_path / "brd.docx"
    document = docx_lib.Document()
    document.add_paragraph("Business requirements. The purpose of this document is to describe the scope and the requirements of the process.")
    document.add_paragraph(f"key {AWS}")
    document.save(docx)
    finding = next((f for f in guard.check_file(docx, "requirements")["findings"] if f["id"] == "secret-aws-key"), None)
    assert finding is not None and finding["redactable"] is True  # a Word file is cleaned in place
    assert all(c["line"] is None for c in finding["changes"])  # a Word file has no line numbers


def run_cli(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(GUARD), *args], capture_output=True, text=True)


def test_the_command_writes_a_cleaned_copy_and_says_what_changed(tmp_path):
    source = write(tmp_path, "brd.md", text_with(f"key {AWS}"))
    out = tmp_path / "clean.md"
    done = run_cli("--file", str(source), "--redact-to", str(out))
    assert done.returncode == 0, done.stderr
    result = json.loads(done.stdout)
    assert result["redacted"] is True and result["changes"][0]["kind"] == "cloud access key"
    assert AWS not in out.read_text(encoding="utf-8") and "AKIAIOSFODNN7EXAMPLE" in out.read_text(encoding="utf-8")
    assert AWS in source.read_text(encoding="utf-8"), "the original is never changed"
    assert AWS not in done.stdout


def test_the_command_keeps_line_endings_and_the_encoding(tmp_path):
    source = tmp_path / "crlf.txt"
    source.write_bytes(f"a\r\nkey {AWS}\r\nb\r\n".encode("utf-8"))
    out = tmp_path / "out.txt"
    assert run_cli("--file", str(source), "--redact-to", str(out)).returncode == 0
    assert out.read_bytes() == b"a\r\nkey AKIAIOSFODNN7EXAMPLE\r\nb\r\n"
    wide = tmp_path / "wide.txt"
    wide.write_bytes(f"key {AWS}".encode("utf-16"))
    out2 = tmp_path / "out2.txt"
    assert run_cli("--file", str(wide), "--redact-to", str(out2)).returncode == 0
    assert out2.read_bytes().decode("utf-16") == "key AKIAIOSFODNN7EXAMPLE"


def test_the_command_refuses_a_file_that_is_not_plain_text_and_writes_nothing(tmp_path):
    binary = tmp_path / "x.bin"
    binary.write_bytes(b"\x00\x01\x02" * 50)
    out = tmp_path / "out.bin"
    done = run_cli("--file", str(binary), "--redact-to", str(out))
    assert json.loads(done.stdout) == {"redacted": False, "changes": []}
    assert not out.exists()


@pytest.mark.parametrize("entry", RULES["secrets"], ids=lambda e: e["id"])
def test_every_rule_has_a_plain_name_and_an_example_the_detector_skips(entry):
    assert entry["kind"].strip() and entry["example"].strip()
    assert RULES["limits"]["secretExampleMarker"].upper() in entry["example"].upper()
    assert guard.redact_text(entry["example"].replace("{KEY}", "PASSWORD"), RULES)[1] == []


# ------------------------------------------------------------------ a zip (a Pega export)
def make_zip(path: Path) -> bytes:
    import zipfile
    blob = bytes(range(256)) * 4
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
        z.writestr("rules/", b"")
        z.writestr("rules/auth.xml", f"<auth><key>{AWS}</key><note>keep me</note></auth>")
        z.writestr("rules/flow.json", '{"name": "Approve"}')
        z.writestr("rules/logo.bin", blob)
        z.writestr("notes.txt", f"password = {PASSWORD}\n")
    return blob


def test_a_zip_is_rewritten_with_the_secrets_in_its_text_files_replaced_and_everything_else_kept(tmp_path):
    import zipfile
    source = tmp_path / "export.zip"
    blob = make_zip(source)
    out = tmp_path / "clean.zip"
    done = run_cli("--file", str(source), "--redact-to", str(out))
    result = json.loads(done.stdout)
    assert result["redacted"] is True
    assert sorted((c["file"], c["kind"]) for c in result["changes"]) == [("notes.txt", "password, secret or key value"), ("rules/auth.xml", "cloud access key")]
    assert AWS not in done.stdout and PASSWORD not in done.stdout
    with zipfile.ZipFile(source) as a, zipfile.ZipFile(out) as b:
        assert b.namelist() == a.namelist()
        assert b.read("rules/logo.bin") == blob and b.read("rules/flow.json") == a.read("rules/flow.json")
        xml = b.read("rules/auth.xml").decode("utf-8")
        assert AWS not in xml and "AKIAIOSFODNN7EXAMPLE" in xml and "<note>keep me</note>" in xml
        assert b.read("notes.txt").decode("utf-8") == "password = <YOUR_PASSWORD_EXAMPLE>\n"
        assert [i.date_time for i in b.infolist()] == [i.date_time for i in a.infolist()]
    assert zipfile.ZipFile(source).read("rules/auth.xml").decode("utf-8").count(AWS) == 1, "the original is never changed"


def test_a_zip_without_secrets_comes_back_with_no_changes(tmp_path):
    import zipfile
    source = tmp_path / "clean-export.zip"
    with zipfile.ZipFile(source, "w") as z:
        z.writestr("a.xml", "<a>nothing here</a>")
    done = run_cli("--file", str(source), "--redact-to", str(tmp_path / "out.zip"))
    assert json.loads(done.stdout) == {"redacted": True, "changes": []}


def test_a_damaged_zip_is_refused_so_it_is_never_taken_for_clean(tmp_path):
    source = tmp_path / "broken.zip"
    source.write_bytes(b"PK\x03\x04" + b"not really a zip" * 20)
    done = run_cli("--file", str(source), "--redact-to", str(tmp_path / "out.zip"))
    assert json.loads(done.stdout) == {"redacted": False, "changes": []}


def test_a_word_file_is_cleaned_as_a_word_file_not_rewritten_as_a_zip(tmp_path):
    docx_lib = pytest.importorskip("docx")
    path = tmp_path / "brd.docx"
    document = docx_lib.Document()
    document.add_paragraph(f"key {AWS}")
    document.save(path)
    done = run_cli("--file", str(path), "--redact-to", str(tmp_path / "out.docx"))
    result = json.loads(done.stdout)
    assert result["redacted"] is True and result["changes"]
    cleaned = docx_lib.Document(str(tmp_path / "out.docx"))  # still opens as a Word file
    assert AWS not in " ".join(p.text for p in cleaned.paragraphs)
