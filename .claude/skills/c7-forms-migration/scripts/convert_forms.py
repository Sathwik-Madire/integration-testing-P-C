#!/usr/bin/env python3
"""
convert_forms.py -- Stage 3: Camunda 7 forms -> Camunda 8 forms (standard §5.9).

    python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> generate   # write .form files + formBindings (accepted=false)
    python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> link       # link every accepted form into resources/*.bpmn
    python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> status

generate:
  * generated forms (camunda:formData / formProperty) -> resources/c7-generated-<processId>-<elementId>.form
  * Camunda Forms (camunda:formRef / camunda-forms: key) -> copied to resources/<formId>.form, platform updated
  * embedded HTML / external / expression keys -> formBindings entry with decision 'pending' (or the
    decision already recorded) – embedded forms stay BLOCKERs until the user decides
link: only entries with accepted=true are linked (zeebe:formDefinition formId, or externalReference).
Exit 1 when `link` finds an undecided or unaccepted binding (it still links the accepted ones).
"""
from __future__ import annotations

import argparse
import json
import re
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

from lxml import etree  # noqa: E402
from c7c8.common import parse_safe  # noqa: E402

from c7c8.common import NS, Project, now_iso, q, read_json, slugify, write_json  # noqa: E402

Z = NS["zeebe"]
SCHEMA_VERSION = 18


def component_for(field: dict, row: int) -> dict:
    ftype = (field.get("type") or "string").lower()
    comp = {"id": f"Field_{re.sub(r'[^A-Za-z0-9_]', '_', field['id'])}", "key": field["id"],
            "label": field.get("label") or field["id"], "layout": {"row": f"Row_{row}", "columns": None}}
    validate = {}
    if ftype in ("long", "integer", "double"):
        comp["type"] = "number"
        if ftype != "double":
            comp["decimalDigits"] = 0
    elif ftype == "boolean":
        comp["type"] = "checkbox"
    elif ftype == "date":
        comp.update(type="datetime", subtype="date", dateLabel=comp.pop("label"))
    elif ftype == "enum" and field.get("values"):
        comp["type"] = "select"
        comp["values"] = [{"label": v.get("name") or v["id"], "value": v["id"]} for v in field["values"]]
    else:
        comp["type"] = "textfield"
    default = field.get("defaultValue")
    if default is not None and "${" not in str(default):
        if comp["type"] == "number":
            try:
                comp["defaultValue"] = int(default) if comp.get("decimalDigits") == 0 else float(default)
            except ValueError:
                pass
        elif comp["type"] == "checkbox":
            comp["defaultValue"] = str(default).lower() == "true"
        else:
            comp["defaultValue"] = default
    notes = []
    for c in field.get("validation", []):
        name, cfg = c.get("name"), c.get("config")
        if name == "required":
            validate["required"] = True
        elif name == "readonly":
            comp["readonly"] = True
        elif name in ("minlength", "maxlength") and cfg and cfg.isdigit():
            validate["minLength" if name == "minlength" else "maxLength"] = int(cfg)
        elif name in ("min", "max") and cfg:
            try:
                validate[name] = float(cfg) if "." in cfg else int(cfg)
            except ValueError:
                notes.append(f"{name}={cfg}")
        else:
            notes.append(f"{name}{'=' + cfg if cfg else ''}")
    if field.get("required"):
        validate["required"] = True
    if field.get("legacyFormProperty") and not field.get("writable", True):
        comp["readonly"] = True
    if validate:
        comp["validate"] = validate
    if notes or (default and "${" in str(default)) or ftype not in ("string", "long", "integer", "double", "boolean", "date", "enum"):
        comp["description"] = "Review: " + "; ".join(notes + ([f"default {default}"] if default and "${" in str(default) else [])
                                                      + ([f"custom type {ftype}"] if ftype not in ("string", "long", "integer", "double", "boolean", "date", "enum") else []))
    return comp


def generated_form(form_id: str, fields: list[dict], target: str) -> dict:
    return {"components": [component_for(f, i) for i, f in enumerate(fields)], "type": "default", "id": form_id,
            "executionPlatform": "Camunda Cloud", "executionPlatformVersion": f"{target}.0",
            "exporter": {"name": "Orkest-Migrate", "version": "0.1.0"}, "schemaVersion": SCHEMA_VERSION}


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["generate", "link", "status"])
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    inv = read_json(project.inventory, "inventory")
    b = read_json(project.bindings, "bindings")
    target = b["meta"]["target"]
    forms = [n for n in inv["nodes"] if n["type"] == "form"]
    by_owner = {fb["owner"]: fb for fb in b.setdefault("formBindings", [])}

    if a.command == "generate":
        project.resources.mkdir(parents=True, exist_ok=True)
        form_files = {n["formId"]: n for n in inv["nodes"] if n["type"] == "formFile"}
        for f in forms:
            owner = f["owner"]
            pid, eid = owner.split(":", 1)[1].split("/", 1)
            fb = by_owner.get(owner)
            if f["surface"] == "generated":
                form_id = f"c7-generated-{slugify(pid)}-{slugify(eid)}"
                path = project.resources / f"{form_id}.form"
                if not path.exists():
                    write_json(path, generated_form(form_id, f["fields"], target))
                if fb is None:
                    fb = {"owner": owner, "surface": "generated", "decision": "generated", "formId": form_id, "accepted": False}
            elif f["surface"] == "camunda-form":
                ref = f.get("formRef") or (f.get("formKey") or "").split(":")[-1]
                src = form_files.get(ref)
                if src:
                    data = json.loads((project.root / src["file"]).read_text(encoding="utf-8"))
                    data["executionPlatform"] = "Camunda Cloud"
                    data["executionPlatformVersion"] = f"{target}.0"
                    path = project.resources / f"{ref}.form"
                    if not path.exists():
                        write_json(path, data)
                if fb is None:
                    fb = {"owner": owner, "surface": "camunda-form", "decision": "relinked" if src else "pending",
                          "formId": ref, "accepted": False, **({} if src else {"notes": "referenced .form not found in input"})}
            elif f["surface"] == "none":
                if fb is None:
                    fb = {"owner": owner, "surface": "none", "decision": "no-form", "formId": None, "accepted": True}
            else:
                if fb is None:
                    fb = {"owner": owner, "surface": f["surface"], "decision": "pending", "formId": None,
                          "formKey": f.get("formKey"), "accepted": False}
            by_owner[owner] = fb
        b["formBindings"] = list(by_owner.values())
        b["meta"]["lastModified"] = now_iso()
        write_json(project.bindings, b)
        return status(b)

    if a.command == "status":
        return status(b)

    # link
    bpmns = {p: parse_safe(p) for p in project.resources.glob("*.bpmn")}
    changed = set()
    problems = 0
    for fb in b["formBindings"]:
        if fb["decision"] == "no-form":
            continue
        if fb["decision"] == "pending" or not fb.get("accepted"):
            problems += 1
            continue
        eid = fb["owner"].split("/", 1)[1]
        for path, tree in bpmns.items():
            el = tree.getroot().find(f".//*[@id='{eid}']")
            if el is None:
                continue
            ext = el.find(q("bpmn", "extensionElements"))
            if ext is None:
                ext = etree.Element(q("bpmn", "extensionElements"))
                docs = el.findall(q("bpmn", "documentation"))
                (docs[-1].addnext(ext) if docs else el.insert(0, ext))
            fd = ext.find(f"{{{Z}}}formDefinition")
            if fd is None:
                fd = etree.SubElement(ext, f"{{{Z}}}formDefinition")
            for k in list(fd.attrib):
                del fd.attrib[k]
            if fb["decision"] == "external":
                fd.set("externalReference", fb.get("externalReference") or fb.get("formKey") or "")
            else:
                fd.set("formId", fb["formId"])
                fd.set("bindingType", "deployment")
            changed.add(path)
    for path in changed:
        etree.indent(bpmns[path], space="  ")
        bpmns[path].write(str(path), xml_declaration=True, encoding="UTF-8", pretty_print=True)
    print(f"Linked forms in {len(changed)} BPMN file(s).")
    status(b)
    return 1 if problems else 0


def status(b) -> int:
    rows = b.get("formBindings", [])
    for r in rows:
        print(f"  {r['owner']:<55} {r['surface']:<13} {r['decision']:<10} accepted={str(r.get('accepted')).lower():<5} {r.get('formId') or r.get('formKey') or ''}")
    pending = [r for r in rows if r["decision"] == "pending" or (r["decision"] != "no-form" and not r.get("accepted"))]
    print(f"{len(rows)} form binding(s); {len(pending)} need a decision or acceptance.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
