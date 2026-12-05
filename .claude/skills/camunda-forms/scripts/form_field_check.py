"""form_field_check.py -- every editable field of a Camunda form must carry a validation decision.

validate-form.cjs only proves a .form is structurally valid; it cannot tell that a field a person types into has no limit at all.
This check reads each .form and returns one finding per editable input field that has neither a validation rule nor a recorded
review. It decides nothing about WHAT the rule should be (that comes from the approved requirements, see the camunda-forms skill);
it only refuses a field left implicit.

A field is editable unless it is `readonly` or `disabled`, or is a display/layout component. Rules enforced:
  - any editable input: at least one of validate.required / pattern / min / max / minLength / maxLength / validationExpression,
    OR properties.validationReviewed = "<reason, why no rule is needed>" (non-empty);
  - textfield, textarea: validate.maxLength (or validationExpression / validationReviewed) so the value is bounded;
  - number: validate.min or validate.max (or validationExpression / validationReviewed).
"""
from __future__ import annotations

import json
from pathlib import Path

INPUT_TYPES = {"textfield", "textarea", "number", "checkbox", "checklist", "radio", "select", "taglist", "datetime", "filepicker"}
RULE_KEYS = ("required", "pattern", "min", "max", "minLength", "maxLength", "validationExpression")


def _walk(components):
    for c in components or []:
        if isinstance(c, dict):
            yield c
            yield from _walk(c.get("components"))


def _reviewed(field: dict) -> bool:
    props = field.get("properties")
    note = props.get("validationReviewed") if isinstance(props, dict) else None
    return isinstance(note, str) and bool(note.strip())


def check_form(form: dict) -> list[str]:
    """Problems of one parsed form, each naming the field by key and label."""
    out: list[str] = []
    for f in _walk(form.get("components")):
        if f.get("type") not in INPUT_TYPES or f.get("readonly") or f.get("disabled"):
            continue
        name = f"{f.get('key') or f.get('id')} ({f.get('label') or f.get('type')})"
        v = f.get("validate") if isinstance(f.get("validate"), dict) else {}
        has = {k for k in RULE_KEYS if v.get(k) not in (None, False, "")}
        if _reviewed(f):
            continue
        if not has:
            out.append(f"field {name} has no validation rule and no properties.validationReviewed reason")
        elif f["type"] in ("textfield", "textarea") and not ({"maxLength", "validationExpression"} & has):
            out.append(f"text field {name} has no maxLength, so its value is unbounded")
        elif f["type"] == "number" and not ({"min", "max", "validationExpression"} & has):
            out.append(f"number field {name} has no min or max")
    return out


def check_file(path: Path) -> list[str]:
    try:
        form = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return [f"cannot read the form: {e}"]
    return check_form(form)


if __name__ == "__main__":
    import sys

    bad = 0
    for p in sys.argv[1:]:
        for msg in check_file(Path(p)):
            print(f"{p}: {msg}")
            bad += 1
    sys.exit(1 if bad else 0)
