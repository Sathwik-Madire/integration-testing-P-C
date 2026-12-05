"""Document guard: personal data is anonymized, secrets are replaced in every file type, pictures are read by OCR, and every file is virus scanned.

The scanners and the OCR program are faked here (a test never needs Defender, ClamAV or Tesseract); the PDF, Word and picture editing is real."""
import io
import json
import re
import sys
import zipfile
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))
import av_scan  # noqa: E402
import document_guard as guard  # noqa: E402

RULES = guard.load_rules()
CARD = "4111 1111 1111 1111"
IBAN = "GB82 WEST 1234 5698 7654 32"
SSN = "123-45-6789"
PAN = "ABCPE1234F"
EMAIL = "jane.doe@acme.test"
PHONE = "415-555-0134"


def aadhaar() -> str:
    base = "23412341234"
    digit = next(d for d in "0123456789" if guard.verhoeff_valid(base + d))
    n = base + digit
    return f"{n[:4]} {n[4:8]} {n[8:]}"


def sensitive_values():
    return [CARD, IBAN, SSN, PAN, EMAIL, PHONE, aadhaar()]


SAMPLE = f"Card {CARD}, IBAN {IBAN}, SSN {SSN}, PAN {PAN}, Aadhaar {aadhaar()}, mail {EMAIL}, call {PHONE}."


def has_sensitive(text: str) -> bool:
    return bool(guard.all_spans(text, RULES, {}, True))


# ------------------------------------------------------------------ personal data in text
def test_every_kind_of_personal_data_is_replaced_by_a_made_up_value_of_the_same_shape():
    cleaned, changes = guard.redact_text(SAMPLE, RULES)
    for value in sensitive_values():
        assert value not in cleaned
    for fake in ("4000 0000 0000 0010", "GB93 ZZZZ 1234 5600 0000 01", "987-65-4320", "ZZZPZ0001Z", "9999 9999 0019", "555-010-0001", "person1@example.com"):
        assert fake in cleaned
    assert "EXAMPLE-" not in cleaned and "[" not in cleaned  # no variable-looking tokens: the replacement reads like data
    assert {c["id"] for c in changes} == {"pii-card", "pii-iban", "pii-ssn", "pii-pan", "pii-aadhaar", "pii-emails", "pii-phones"}
    assert all(CARD not in json.dumps(c) for c in changes)  # the list shows a masked value, never the original
    assert not has_sensitive(cleaned)  # the cleaned text is clean when it is checked again


def test_the_made_up_values_pass_the_same_checks_as_real_ones_but_are_recognised_as_examples():
    for kind in ("card", "iban", "ssn", "aadhaar", "pan", "email", "phone"):
        for n in (1, 2, 37):
            fake = guard.synthetic_value(kind, n, RULES)
            assert guard._pii_valid(kind, fake, "aadhaar ") and guard.is_synthetic(kind, fake, RULES), (kind, fake)
            if kind != "ssn":  # an SSN in the range reserved for advertisements is deliberately outside what the checker matches
                assert re.fullmatch(RULES["personal"][kind]["pattern"], fake), (kind, fake)  # it has the shape the checker looks for
    assert len({guard.synthetic_value("card", n, RULES) for n in range(1, 40)}) == 39  # different people get different numbers


def test_the_same_value_gets_the_same_made_up_value_and_a_second_value_the_next():
    cleaned, _ = guard.redact_text(f"{EMAIL} wrote to bob@acme.test, and {EMAIL} replied.", RULES)
    assert cleaned == "person1@example.com wrote to person2@example.com, and person1@example.com replied."


def test_examples_and_plain_reference_numbers_are_left_alone():
    text = "Write to someone@example.com. Order 1234567890123456 and ref 234123412346 stay."  # 16 digits fail the card check, 12 digits are no named Aadhaar
    assert guard.redact_text(text, RULES)[0] == text


def test_a_bare_twelve_digit_number_is_aadhaar_only_when_named():
    bare = aadhaar().replace(" ", "")
    assert guard.redact_text(f"id {bare}", RULES)[0] == f"id {bare}"
    assert "9999 9999 0019" in guard.redact_text(f"Aadhaar: {bare}", RULES)[0]


def test_emails_and_phones_in_a_configuration_file_are_working_values_but_card_numbers_are_not(tmp_path):
    src = tmp_path / "app.properties"
    src.write_text(f"mail.from={EMAIL}\nsupport={PHONE}\ntest.card={CARD}\n", encoding="utf-8")
    out = tmp_path / "out.properties"
    changes = guard.redact_file(src, out, RULES)
    cleaned = out.read_text(encoding="utf-8")
    assert EMAIL in cleaned and PHONE in cleaned and CARD not in cleaned
    assert [c["id"] for c in changes] == ["pii-card"]


def test_secrets_and_personal_data_are_found_in_one_pass_and_a_secret_wins_an_overlap():
    cleaned, changes = guard.redact_text(f"password = hunter2hunter2\nowner {EMAIL}", RULES)
    assert "hunter2hunter2" not in cleaned and EMAIL not in cleaned
    assert {c["id"] for c in changes} == {"secret-assignment", "pii-emails"}


# ------------------------------------------------------------------ Word, PDF and pictures
def make_docx_with_split_runs(path: Path):
    from docx import Document
    from docx.opc.constants import RELATIONSHIP_TYPE as RT

    d = Document()
    p = d.add_paragraph()
    p.add_run("Mail jane.do")  # one value split over three runs
    p.add_run("e@acme.te")
    p.add_run("st and card 4111 1111 1111 1111.")
    d.add_paragraph("Nothing sensitive here.")
    d.sections[0].footer.paragraphs[0].text = f"Footer SSN {SSN}"
    d.part.relate_to("mailto:" + EMAIL, RT.HYPERLINK, is_external=True)
    d.save(path)


def docx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as z:
        return " ".join(re.sub(r"<[^>]+>", "", z.read(n).decode("utf-8", "replace")) for n in z.namelist() if n.startswith("word/") and n.endswith(".xml")) + " " + " ".join(
            z.read(n).decode("utf-8", "replace") for n in z.namelist() if n.endswith(".rels"))


def test_word_file_is_cleaned_in_body_footer_and_link_targets(tmp_path):
    src, out = tmp_path / "a.docx", tmp_path / "clean.docx"
    make_docx_with_split_runs(src)
    report = guard.check_file(src, "requirements")
    flagged = {f["id"]: f for f in report["findings"]}
    assert flagged["pii-card"]["redactable"] is True and flagged["pii-ssn"]["redactable"] is True
    changes = guard.redact_file(src, out, RULES)
    assert {c["id"] for c in changes} >= {"pii-card", "pii-emails", "pii-ssn"}
    text = docx_text(out)
    assert "jane.doe@acme.test" not in text and CARD not in text and SSN not in text and EMAIL not in text
    assert "4000 0000 0000 0010" in text and "Nothing sensitive here." in text
    again = guard.check_file(out, "requirements")
    assert not any(f["id"].startswith("pii-") and f["severity"] == "warn" for f in again["findings"])


def test_word_file_with_nothing_sensitive_is_returned_unchanged(tmp_path):
    from docx import Document

    src, out = tmp_path / "a.docx", tmp_path / "clean.docx"
    d = Document()
    d.add_paragraph("The system shall register every loan application.")
    d.save(src)
    assert guard.redact_file(src, out, RULES) == []
    assert out.read_bytes() == src.read_bytes()


def test_pdf_text_is_removed_from_the_file_not_just_covered(tmp_path):
    import pymupdf

    src, out = tmp_path / "a.pdf", tmp_path / "clean.pdf"
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), f"Refunds go to card {CARD} for jane.")
    doc.save(str(src))
    doc.close()
    report = guard.check_file(src, "requirements")
    assert next(f for f in report["findings"] if f["id"] == "pii-card")["redactable"] is True
    changes = guard.redact_file(src, out, RULES)
    assert [c["id"] for c in changes] == ["pii-card"]
    cleaned = pymupdf.open(str(out))
    text = "\n".join(p.get_text() for p in cleaned)
    cleaned.close()
    assert "4111" not in text and "4000 0000 0000 0010" in text and "Refunds go to card" in text


def fake_picture(monkeypatch, lines_by_call):
    """A picture whose text recognition answers `lines_by_call` one call at a time (the last answer repeats)."""
    calls = {"n": 0}

    def fake(img, rules):
        answer = lines_by_call[min(calls["n"], len(lines_by_call) - 1)]
        calls["n"] += 1
        return answer

    monkeypatch.setattr(guard, "ocr_ready", lambda: True)
    monkeypatch.setattr(guard, "ocr_lines", fake)


def picture(tmp_path):
    from PIL import Image

    p = tmp_path / "screen.png"
    Image.new("RGB", (400, 100), (255, 255, 255)).save(p, "PNG")
    return p


LINE = {"text": f"Card {CARD} ok", "words": [(0, 4, (10, 10, 50, 30)), (5, 24, (60, 10, 260, 30)), (25, 27, (270, 10, 300, 30))]}


def test_picture_text_is_searched_and_the_sensitive_part_is_covered_by_a_black_box(tmp_path, monkeypatch):
    from PIL import Image

    fake_picture(monkeypatch, [[LINE], [LINE], []])  # check, redact, then the check after cleaning finds nothing
    src, out = picture(tmp_path), tmp_path / "clean.png"
    report = guard.check_file(src, "requirements")
    flagged = {f["id"]: f for f in report["findings"]}
    assert flagged["pii-card"]["redactable"] is True
    changes = guard.redact_file(src, out, RULES)
    assert [c["id"] for c in changes] == ["pii-card"] and changes[0]["becomes"] == "covered by a black box"  # a picture cannot hold a typed value: it is covered
    cleaned = Image.open(out)
    assert cleaned.getpixel((150, 20)) == (0, 0, 0) and cleaned.getpixel((20, 90)) == (255, 255, 255)


def test_a_picture_that_is_still_readable_after_cleaning_is_refused(tmp_path, monkeypatch):
    fake_picture(monkeypatch, [[LINE]])  # the text is "still there" when checked again
    assert guard.redact_file(picture(tmp_path), tmp_path / "clean.png", RULES) is None


def test_a_picture_is_noted_not_blocked_when_text_recognition_is_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(guard, "ocr_ready", lambda: False)
    report = guard.check_file(picture(tmp_path), "requirements")
    assert report["verdict"] == "ok" and "image-not-searched" in {f["id"] for f in report["findings"]}
    assert guard.redact_file(picture(tmp_path), tmp_path / "clean.png", RULES) is None


# ------------------------------------------------------------------ antivirus
class Done:
    def __init__(self, code, out=""):
        self.returncode, self.stdout, self.stderr = code, out, ""


@pytest.mark.real_antivirus
def test_findings_follow_the_policy():
    infected = {"status": "infected", "engines": ["X"], "threats": ["Trojan:Win32/Test"]}
    unavailable = {"status": "unavailable", "engines": [], "threats": []}
    assert av_scan.findings_for(infected, "auto")[0]["severity"] == "block"
    assert av_scan.findings_for({"status": "error", "engines": [], "threats": []}, "auto")[0]["id"] == "av-failed"
    assert av_scan.findings_for(unavailable, "auto")[0]["severity"] == "warn"
    assert av_scan.findings_for(unavailable, "required")[0]["severity"] == "block"
    assert av_scan.findings_for(infected, "off") == [] and av_scan.findings_for(unavailable, "off") == []
    assert av_scan.findings_for({"status": "clean", "engines": ["X"], "threats": []}, "required") == []


@pytest.mark.real_antivirus
def test_the_policy_comes_from_orkest_av_and_an_unknown_value_is_the_default():
    assert av_scan.policy({"ORKEST_AV": "REQUIRED"}) == "required"
    assert av_scan.policy({"ORKEST_AV": "banana"}) == "auto" and av_scan.policy({}) == "auto"


@pytest.mark.real_antivirus
def test_defender_exit_codes(tmp_path, monkeypatch):
    f = tmp_path / "a.txt"
    f.write_text("x")
    monkeypatch.setattr(av_scan, "defender_path", lambda: "MpCmdRun.exe")
    monkeypatch.setattr(av_scan, "clam_paths", lambda: (None, None))
    for code, out, expect in ((0, "", "clean"), (2, "Threat                  : Virus:DOS/EICAR_Test_File\n", "infected"), (1, "0x800106ba service is not running", "unavailable"), (7, "boom", "error")):
        monkeypatch.setattr(av_scan, "_run", lambda args, c=code, o=out: Done(c, o))
        result = av_scan.scan_path(f)
        assert result["status"] == expect, (code, result)
    monkeypatch.setattr(av_scan, "_run", lambda args: Done(2, "Threat : Virus:DOS/EICAR_Test_File\n"))
    assert av_scan.scan_path(f)["threats"] == ["Virus:DOS/EICAR_Test_File"]


@pytest.mark.real_antivirus
def test_a_file_removed_while_it_is_scanned_counts_as_found(tmp_path, monkeypatch):
    monkeypatch.setattr(av_scan, "defender_path", lambda: None)
    assert av_scan.scan_path(tmp_path / "gone.bin")["status"] == "infected"


@pytest.mark.real_antivirus
def test_clamav_found_and_clean(tmp_path, monkeypatch):
    f = tmp_path / "a.txt"
    f.write_text("x")
    monkeypatch.setattr(av_scan, "defender_path", lambda: None)
    monkeypatch.setattr(av_scan, "clam_paths", lambda: ("clamdscan", "clamscan"))
    monkeypatch.setattr(av_scan, "_run", lambda args: Done(1, f"{f}: Win.Test.EICAR_HDB-1 FOUND\n"))
    assert av_scan.scan_path(f) == {"status": "infected", "engines": ["ClamAV"], "threats": ["Win.Test.EICAR_HDB-1"]}
    monkeypatch.setattr(av_scan, "_run", lambda args: Done(0))
    assert av_scan.scan_path(f)["status"] == "clean"
    # the daemon is not running (exit 2): the one-off scanner is tried before giving up
    answers = iter([Done(2), Done(0)])
    monkeypatch.setattr(av_scan, "_run", lambda args: next(answers))
    assert av_scan.scan_path(f)["status"] == "clean"


@pytest.mark.real_antivirus
def test_both_scanners_must_agree_one_that_finds_something_wins(tmp_path, monkeypatch):
    f = tmp_path / "a.txt"
    f.write_text("x")
    monkeypatch.setattr(av_scan, "defender_path", lambda: "MpCmdRun.exe")
    monkeypatch.setattr(av_scan, "clam_paths", lambda: ("clamdscan", None))
    monkeypatch.setattr(av_scan, "_run", lambda args: Done(0) if "MpCmdRun.exe" in args[0] else Done(1, f"{f}: Bad.Thing FOUND"))
    result = av_scan.scan_path(f)
    assert result["status"] == "infected" and result["threats"] == ["Bad.Thing"]


@pytest.mark.real_antivirus
def test_the_guard_blocks_a_file_the_antivirus_flags(tmp_path, monkeypatch):
    monkeypatch.setenv("ORKEST_AV", "auto")
    monkeypatch.setattr(av_scan, "scan_path", lambda p: {"status": "infected", "engines": ["X"], "threats": ["Trojan.Test"]})
    f = tmp_path / "a.md"
    f.write_text("# Title\n\nSome text for a requirements document.\n", encoding="utf-8")
    report = guard.check_file(f, "requirements")
    assert report["verdict"] == "block" and "malware-detected" in {x["id"] for x in report["findings"]}


@pytest.mark.real_antivirus
def test_the_guard_warns_without_a_scanner_and_blocks_when_one_is_required(tmp_path, monkeypatch):
    monkeypatch.setattr(av_scan, "scan_path", lambda p: {"status": "unavailable", "engines": [], "threats": []})
    f = tmp_path / "a.md"
    f.write_text("# Title\n\nSome text for a requirements document.\n", encoding="utf-8")
    monkeypatch.setenv("ORKEST_AV", "auto")
    assert "av-unavailable" in {x["id"] for x in guard.check_file(f, "requirements")["findings"] if x["severity"] == "warn"}
    monkeypatch.setenv("ORKEST_AV", "required")
    assert guard.check_file(f, "requirements")["verdict"] == "block"
    monkeypatch.setenv("ORKEST_AV", "off")
    assert "av-unavailable" not in {x["id"] for x in guard.check_file(f, "requirements")["findings"]}


@pytest.mark.real_antivirus
def test_a_zip_is_scanned_once_and_its_files_are_not_scanned_one_by_one(tmp_path, monkeypatch):
    monkeypatch.setenv("ORKEST_AV", "auto")
    seen = []
    monkeypatch.setattr(av_scan, "scan_path", lambda p: seen.append(Path(p).name) or {"status": "clean", "engines": ["X"], "threats": []})
    z = tmp_path / "brd.zip"
    with zipfile.ZipFile(z, "w") as zf:
        for i in range(5):
            zf.writestr(f"brd/doc{i}.md", "# Requirements\n\nThe system shall register every request. " * 3)
    report = guard.check_bundle(z, RULES, extract_to=tmp_path / "out")
    assert report["verdict"] != "block"
    assert len(seen) == 2 and seen[0] == "brd.zip"  # the zip, then the folder it was extracted to


@pytest.mark.real_antivirus
def test_a_flagged_zip_is_refused_and_leaves_nothing_behind(tmp_path, monkeypatch):
    monkeypatch.setenv("ORKEST_AV", "auto")
    monkeypatch.setattr(av_scan, "scan_path", lambda p: {"status": "infected", "engines": ["X"], "threats": ["Trojan.Test"]})
    z = tmp_path / "brd.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("brd/doc.md", "# Requirements\n\nThe system shall register every request. " * 3)
    out = tmp_path / "out"
    report = guard.check_bundle(z, RULES, extract_to=out)
    assert report["verdict"] == "block" and "malware-detected" in {f["id"] for f in report["findings"]}
    assert not out.exists() or not any(out.iterdir())


@pytest.mark.real_antivirus
def test_the_av_scan_command_for_a_file_that_is_not_checked_otherwise(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("ORKEST_AV", "auto")
    monkeypatch.setattr(av_scan, "scan_path", lambda p: {"status": "infected", "engines": ["X"], "threats": ["Trojan.Test"]})
    f = tmp_path / "export.zip"
    f.write_bytes(b"PK")
    assert guard.main(["--file", str(f), "--av-scan"]) == 0
    answer = json.loads(capsys.readouterr().out)
    assert answer["verdict"] == "block" and answer["findings"][0]["id"] == "malware-detected"
