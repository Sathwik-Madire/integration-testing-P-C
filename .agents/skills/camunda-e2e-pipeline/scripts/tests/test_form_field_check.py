"""form_field_check: an editable form field may not be left without a validation decision."""
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "camunda-forms" / "scripts"))
import form_field_check as ffc  # noqa: E402


def form(*components):
    return {"components": list(components)}


def tf(key, **extra):
    return {"type": "textfield", "id": f"F_{key}", "key": key, "label": key, **extra}


def test_field_with_no_rule_is_reported():
    msgs = ffc.check_form(form(tf("street")))
    assert len(msgs) == 1 and "street" in msgs[0]


def test_required_only_text_field_is_unbounded():
    assert "maxLength" in ffc.check_form(form(tf("city", validate={"required": True})))[0]


def test_bounded_text_field_passes():
    assert ffc.check_form(form(tf("city", validate={"required": True, "maxLength": 80}))) == []


def test_number_needs_a_limit():
    n = {"type": "number", "id": "N", "key": "pct", "label": "pct", "validate": {"required": True}}
    assert "min or max" in ffc.check_form(form(n))[0]
    n["validate"] = {"required": True, "min": 0, "max": 100}
    assert ffc.check_form(form(n)) == []


def test_readonly_and_display_components_are_skipped():
    assert ffc.check_form(form(tf("a", readonly=True), {"type": "text", "id": "T", "text": "hi"})) == []


def test_fields_inside_groups_are_checked():
    group = {"type": "group", "id": "G", "label": "g", "components": [tf("inner")]}
    assert len(ffc.check_form(form(group))) == 1


def test_recorded_review_reason_passes_but_blank_does_not():
    assert ffc.check_form(form(tf("notes", properties={"validationReviewed": "free text, BRD sets no limit"}))) == []
    assert len(ffc.check_form(form(tf("notes", properties={"validationReviewed": "  "})))) == 1


def test_optional_checkbox_needs_a_reason_too():
    c = {"type": "checkbox", "id": "C", "key": "flag", "label": "flag"}
    assert len(ffc.check_form(form(c))) == 1
