#!/usr/bin/env python3
"""
fix_models.py -- mechanical Stage 2 fixes on projects/<slug>/resources/*.bpmn (ids and DI preserved).

    python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> insert-gateways
    python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> set-correlation --message <name> --key "=expr"
    python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> map-error-variables --error <errorCode> --vars a,b,c

insert-gateways: every conditional sequence flow that leaves an activity/event (not a gateway) gets an
  exclusive gateway `Gateway_<source>_Outcome` after the source; unconditional outgoing flows of that
  source become the gateway's default flow. Flow ids are kept; DI shape/edges are adjusted.
set-correlation: adds <zeebe:subscription correlationKey="=expr"/> to the named bpmn:message and records
  an open item resolution in the bindings (the key must equal what the publisher sends).
map-error-variables: Zeebe sets variables of a thrown BPMN error in the catching event's scope; they only reach
  the process scope through an output mapping on that catch event. Adds <zeebe:output source="=v" target="v"/>
  to every error boundary/catch event whose error has the given errorCode (idempotent).
"""
from __future__ import annotations

import argparse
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

from c7c8.common import NS, Project, local_name, now_iso, q, read_json, write_json  # noqa: E402

Z = NS["zeebe"]
GATEWAYS = ("exclusiveGateway", "inclusiveGateway", "parallelGateway", "eventBasedGateway", "complexGateway")


def _bounds(root, element_id):
    for shape in root.iter(q("bpmndi", "BPMNShape")):
        if shape.get("bpmnElement") == element_id:
            b = shape.find(q("dc", "Bounds"))
            return shape, {k: float(b.get(k)) for k in ("x", "y", "width", "height")}
    return None, None


def _edge(root, flow_id):
    for e in root.iter(q("bpmndi", "BPMNEdge")):
        if e.get("bpmnElement") == flow_id:
            return e
    return None


def _wp(edge):
    return edge.findall(q("di", "waypoint"))


def insert_gateways(path: Path) -> list[str]:
    tree = parse_safe(path, remove_blank_text=True)
    root = tree.getroot()
    done = []
    for proc in root.iter(q("bpmn", "process")):
        by_id = {e.get("id"): e for e in proc.iter() if isinstance(e.tag, str) and e.get("id")}
        flows = [f for f in proc.iter(q("bpmn", "sequenceFlow"))]
        groups: dict[str, list] = {}
        for f in flows:
            src = by_id.get(f.get("sourceRef"))
            if f.find(q("bpmn", "conditionExpression")) is not None and src is not None and local_name(src.tag) not in GATEWAYS[:2]:
                groups.setdefault(src.get("id"), []).append(f)
        for sid, cond_flows in groups.items():
            src = by_id[sid]
            gid, mid = f"Gateway_{sid.removeprefix('Task_')}_Outcome", f"Flow_{sid.removeprefix('Task_')}_ToOutcome"
            uncond = [f for f in flows if f.get("sourceRef") == sid and f not in cond_flows]
            parent = src.getparent()
            gw = etree.Element(q("bpmn", "exclusiveGateway"), id=gid)
            if uncond:
                gw.set("default", uncond[0].get("id"))
            outgoing_of_src = src.findall(q("bpmn", "outgoing"))
            new_flow = etree.Element(q("bpmn", "sequenceFlow"), id=mid, sourceRef=sid, targetRef=gid)
            src.addnext(gw)
            gw.addnext(new_flow)
            etree.SubElement(gw, q("bpmn", "incoming")).text = mid
            for f in cond_flows + uncond[:1]:
                etree.SubElement(gw, q("bpmn", "outgoing")).text = f.get("id")
                f.set("sourceRef", gid)
            for o in outgoing_of_src:
                if o.text in {f.get("id") for f in cond_flows + uncond[:1]}:
                    src.remove(o)
            o = etree.Element(q("bpmn", "outgoing"))
            o.text = mid
            last_in = src.findall(q("bpmn", "incoming"))
            (last_in[-1].addnext(o) if last_in else src.insert(0, o))
            # DI
            shape, sb = _bounds(root, sid)
            if shape is not None:
                plane = shape.getparent()
                gx, gy = sb["x"] + sb["width"] + 25, sb["y"] + sb["height"] / 2 - 25
                gshape = etree.SubElement(plane, q("bpmndi", "BPMNShape"), id=f"{gid}_di", bpmnElement=gid, isMarkerVisible="true")
                etree.SubElement(gshape, q("dc", "Bounds"), x=str(gx), y=str(gy), width="50", height="50")
                cy = sb["y"] + sb["height"] / 2
                ne = etree.SubElement(plane, q("bpmndi", "BPMNEdge"), id=f"{mid}_di", bpmnElement=mid)
                etree.SubElement(ne, q("di", "waypoint"), x=str(sb["x"] + sb["width"]), y=str(cy))
                etree.SubElement(ne, q("di", "waypoint"), x=str(gx), y=str(cy))
                for f in cond_flows + uncond[:1]:
                    e = _edge(root, f.get("id"))
                    if e is None:
                        continue
                    pts = _wp(e)
                    first = pts[0]
                    target_pt = pts[1] if len(pts) > 1 else pts[0]
                    ty = float(target_pt.get("y"))
                    if abs(ty - cy) < 1:
                        first.set("x", str(gx + 50))
                        first.set("y", str(cy))
                    else:
                        first.set("x", str(gx + 25))
                        first.set("y", str(gy if ty < cy else gy + 50))
                        if float(target_pt.get("x")) != float(first.get("x")) and float(target_pt.get("y")) != float(first.get("y")):
                            elbow = etree.Element(q("di", "waypoint"), x=first.get("x"), y=target_pt.get("y"))
                            first.addnext(elbow)
            done.append(f"{sid} -> {gid}")
    if done:
        etree.indent(tree, space="  ")
        tree.write(str(path), xml_declaration=True, encoding="UTF-8", pretty_print=True)
    return done


def set_correlation(path: Path, message: str, key: str) -> bool:
    tree = parse_safe(path, remove_blank_text=True)
    hit = False
    for msg in tree.getroot().iter(q("bpmn", "message")):
        if msg.get("name") == message or msg.get("id") == message:
            ext = msg.find(q("bpmn", "extensionElements"))
            if ext is None:
                ext = etree.SubElement(msg, q("bpmn", "extensionElements"))
            for old in ext.findall(f"{{{Z}}}subscription"):
                ext.remove(old)
            etree.SubElement(ext, f"{{{Z}}}subscription", correlationKey=key if key.startswith("=") else "=" + key)
            hit = True
    if hit:
        etree.indent(tree, space="  ")
        tree.write(str(path), xml_declaration=True, encoding="UTF-8", pretty_print=True)
    return hit


def map_error_variables(path: Path, error_code: str, names: list[str]) -> list[str]:
    tree = parse_safe(path, remove_blank_text=True)
    root = tree.getroot()
    ids = {e.get("id") for e in root.iter(q("bpmn", "error")) if e.get("errorCode") == error_code}
    hit, changed = [], False
    for ev in root.iter():
        if not isinstance(ev.tag, str) or local_name(ev.tag) not in ("boundaryEvent", "startEvent"):
            continue
        if not any(d.get("errorRef") in ids for d in ev.findall(q("bpmn", "errorEventDefinition"))):
            continue
        hit.append(ev.get("id"))
        ext = ev.find(q("bpmn", "extensionElements"))
        if ext is None:
            ext = etree.Element(q("bpmn", "extensionElements"))
            doc = ev.find(q("bpmn", "documentation"))
            (doc.addnext(ext) if doc is not None else ev.insert(0, ext))
        io = ext.find(f"{{{Z}}}ioMapping")
        if io is None:
            io = etree.SubElement(ext, f"{{{Z}}}ioMapping")
        have = {o.get("target") for o in io.findall(f"{{{Z}}}output")}
        for n in names:
            if n not in have:
                etree.SubElement(io, f"{{{Z}}}output", source="=" + n, target=n)
                changed = True
    if changed:
        etree.indent(tree, space="  ")
        tree.write(str(path), xml_declaration=True, encoding="UTF-8", pretty_print=True)
    return hit


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["insert-gateways", "set-correlation", "map-error-variables"])
    ap.add_argument("--error")
    ap.add_argument("--vars")
    ap.add_argument("--message")
    ap.add_argument("--key")
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    files = sorted(project.resources.glob("*.bpmn"))
    if a.command == "insert-gateways":
        total = []
        for f in files:
            for item in insert_gateways(f):
                print(f"{f.name}: inserted gateway {item}")
                total.append(item)
        print(f"{len(total)} gateway(s) inserted.")
        return 0
    if a.command == "map-error-variables":
        names = [n.strip() for n in (a.vars or "").split(",") if n.strip()]
        if not a.error or not names:
            print("ERROR: --error and --vars are required", file=sys.stderr)
            return 1
        hits = [(f.name, i) for f in files for i in map_error_variables(f, a.error, names)]
        if not hits:
            print(f"ERROR: no error catch event for errorCode '{a.error}'", file=sys.stderr)
            return 1
        print(f"mapped {','.join(names)} on {len(hits)} catch event(s) for error '{a.error}': "
              + ", ".join(f"{f}:{i}" for f, i in hits))
        return 0
    if not a.message or not a.key:
        print("ERROR: --message and --key are required", file=sys.stderr)
        return 1
    if not any(set_correlation(f, a.message, a.key) for f in files):
        print(f"ERROR: message '{a.message}' not found", file=sys.stderr)
        return 1
    b = read_json(project.bindings, "bindings")
    b.setdefault("openItems", []).append({"id": f"OI-corr-{a.message}", "callSite": f"message {a.message}",
                                          "question": f"correlation key {a.key} must equal what the publisher sends", "status": "resolved"})
    b["meta"]["lastModified"] = now_iso()
    write_json(project.bindings, b)
    print(f"correlationKey of '{a.message}' set to {a.key}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
