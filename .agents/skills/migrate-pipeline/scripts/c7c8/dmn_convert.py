"""Builtin Camunda 7 -> 8 DMN converter (standard §5.6).

Upgrades DMN 1.1/1.2 to DMN 1.3, translates JUEL entries to FEEL, rewrites camunda:inputVariable
references to the FEEL input placeholder '?', maps long/double/integer to number, removes
camunda:* attributes, and adds a minimal DMNDI when the source has none.
"""
from __future__ import annotations

import re

from lxml import etree

from . import juel
from .common import CAMUNDA_DMN_NS, DMN13_NS, DMN_LEGACY_NS, DMNDC13_NS, DMNDI13_NS, NS, local_name, ns_of

DC = DMNDC13_NS
NUMERIC_TYPES = {"long", "double", "integer", "int", "float"}
FEEL_LANGS = {None, "", "feel", "https://www.omg.org/spec/dmn/20191111/feel/", "http://www.omg.org/spec/feel/20140401"}


class DmnConverter:
    def __init__(self, tree, target: str, file_label: str):
        self.tree = tree
        self.target = target
        self.file = file_label
        self.findings: list[dict] = []
        self.decisions: list[dict] = []
        self.src_ns = ns_of(tree.getroot().tag)

    def find(self, sev, cat, msg, el=None, decision_id=None, auto=False):
        self.findings.append({"severity": sev, "category": cat, "message": msg, "processId": None,
                              "elementId": decision_id or (el.get("id") if el is not None else None),
                              "file": self.file, "line": el.sourceline if el is not None else None, "autoFix": auto})

    def run(self):
        version = DMN_LEGACY_NS.get(self.src_ns, "unknown")
        root = self.tree.getroot()
        if version not in ("1.3",):
            self.find("INFO", "dmn-namespace", f"DMN {version} → DMN 1.3", root, auto=True)
        for dec in root.iter(f"{{{self.src_ns}}}decision"):
            self.convert_decision(dec)
        self.rename_namespace()
        self.finish()
        return self

    # ------------------------------------------------------------------ decisions
    def convert_decision(self, dec):
        did = dec.get("id")
        for a in ("historyTimeToLive", "versionTag"):
            if dec.get(f"{{{CAMUNDA_DMN_NS}}}{a}") is not None:
                self.find("INFO", "attribute-removed", f"camunda:{a} removed", dec, did, auto=True)
        table = dec.find(f"{{{self.src_ns}}}decisionTable")
        info = {"decisionId": did, "name": dec.get("name"), "hitPolicy": None, "outputs": []}
        if table is not None:
            hit = table.get("hitPolicy", "UNIQUE")
            info["hitPolicy"] = hit
            if hit in ("PRIORITY", "OUTPUT ORDER"):
                self.find("TASK", "dmn-hit-policy",
                          f"hit policy {hit} is not supported; redesign (FIRST with ordered rules, or COLLECT + FEEL post-processing)", table, did)
            inputs = table.findall(f"{{{self.src_ns}}}input")
            rules = table.findall(f"{{{self.src_ns}}}rule")
            for col, inp in enumerate(inputs):
                ie = inp.find(f"{{{self.src_ns}}}inputExpression")
                var = inp.get(f"{{{CAMUNDA_DMN_NS}}}inputVariable")
                if ie is not None:
                    self._convert_expression(ie, did, "input expression", unary=False)
                    self._map_type(ie, did)
                for rule in rules:
                    entries = rule.findall(f"{{{self.src_ns}}}inputEntry")
                    if col < len(entries):
                        self._convert_expression(entries[col], did, "input entry", unary=True, input_var=var or "cellInput")
                if var:
                    del inp.attrib[f"{{{CAMUNDA_DMN_NS}}}inputVariable"]
                    self.find("REVIEW", "dmn-input-variable",
                              f"camunda:inputVariable '{var}' removed; references in entries were rewritten to '?'", inp, did, auto=True)
            for out in table.findall(f"{{{self.src_ns}}}output"):
                self._map_type(out, did)
                info["outputs"].append(out.get("name"))
                name = out.get("name") or ""
                if name and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
                    self.find("REVIEW", "dmn-type", f"output name '{name}' is not a simple FEEL name; context access needs get value()", out, did)
            for rule in rules:
                for oe in rule.findall(f"{{{self.src_ns}}}outputEntry"):
                    self._convert_expression(oe, did, "output entry", unary=False)
        lit = dec.find(f"{{{self.src_ns}}}literalExpression")
        if lit is not None:
            self._convert_expression(lit, did, "literal expression", unary=False)
            var = dec.find(f"{{{self.src_ns}}}variable")
            if var is not None:
                self._map_type(var, did)
        for el in dec.iter():
            if isinstance(el.tag, str):
                for k in [k for k in el.attrib if ns_of(k) == CAMUNDA_DMN_NS]:
                    del el.attrib[k]
        self.decisions.append(info)

    def _convert_expression(self, el, did, where, *, unary: bool, input_var: str | None = None):
        lang = (el.get("expressionLanguage") or "").lower() or None
        text_el = el.find(f"{{{self.src_ns}}}text")
        text = (text_el.text or "").strip() if text_el is not None else ""
        if lang in FEEL_LANGS and juel.is_juel(text):
            lang = "juel"  # '${...}' is JUEL whatever the declared language says
        if lang in FEEL_LANGS:
            if "expressionLanguage" in el.attrib:
                del el.attrib["expressionLanguage"]
            if unary and input_var and input_var != "cellInput" and re.search(rf"\b{re.escape(input_var)}\b", text):
                text_el.text = re.sub(rf"\b{re.escape(input_var)}\b", "?", text)
            elif unary and re.search(r"\bcellInput\b", text):
                text_el.text = re.sub(r"\bcellInput\b", "?", text)
            return
        if lang == "juel":
            source = text if juel.is_juel(text) else "${" + text + "}"
            res = juel.translate(source)
            if res.feel is None:
                self.find("TASK", "dmn-expression-language", f"{where} '{text}' (JUEL) cannot be translated: {res.reason}", el, did)
                return
            feel = res.feel
            if unary and input_var:
                feel = re.sub(rf"\b{re.escape(input_var)}\b", "?", feel)
            text_el.text = feel
            el.attrib.pop("expressionLanguage", None)
            self.find("REVIEW", "dmn-expression-language", f"{where} JUEL '{text}' → FEEL '{feel}'", el, did, auto=True)
            return
        self.find("TASK", "dmn-expression-language", f"{where} uses {lang}; rewrite as FEEL", el, did)

    def _map_type(self, el, did):
        t = el.get("typeRef")
        if t and t.lower() in NUMERIC_TYPES:
            el.set("typeRef", "number")
            self.find("REVIEW", "dmn-type", f"typeRef '{t}' → number", el, did, auto=True)

    # ------------------------------------------------------------------ namespace + DI
    def rename_namespace(self):
        root = self.tree.getroot()
        if self.src_ns != DMN13_NS:
            for el in root.iter():
                if isinstance(el.tag, str) and ns_of(el.tag) == self.src_ns:
                    el.tag = f"{{{DMN13_NS}}}{local_name(el.tag)}"
        nsmap = {k: v for k, v in (root.nsmap or {}).items()
                 if v not in (CAMUNDA_DMN_NS, self.src_ns) and k is not None}
        nsmap[None] = DMN13_NS
        nsmap["dmndi"] = DMNDI13_NS
        nsmap["dc"] = DC
        nsmap["modeler"] = NS["modeler"]
        new_root = etree.Element(root.tag, attrib={k: v for k, v in root.attrib.items() if ns_of(k) != CAMUNDA_DMN_NS}, nsmap=nsmap)
        new_root.text = root.text
        for child in list(root):
            new_root.append(child)
        self.tree._setroot(new_root)
        self.src_ns = DMN13_NS

    def finish(self):
        root = self.tree.getroot()
        root.set("namespace", root.get("namespace") or "http://camunda.org/schema/1.0/dmn")
        root.set(f"{{{NS['modeler']}}}executionPlatform", "Camunda Cloud")
        root.set(f"{{{NS['modeler']}}}executionPlatformVersion", f"{self.target}.0")
        if root.find(f"{{{DMNDI13_NS}}}DMNDI") is None:
            dmndi = etree.SubElement(root, f"{{{DMNDI13_NS}}}DMNDI")
            diagram = etree.SubElement(dmndi, f"{{{DMNDI13_NS}}}DMNDiagram", id="DMNDiagram_1")
            x = 160
            for dec in root.iter(f"{{{DMN13_NS}}}decision"):
                shape = etree.SubElement(diagram, f"{{{DMNDI13_NS}}}DMNShape", id=f"DMNShape_{dec.get('id')}",
                                         dmnElementRef=dec.get("id"))
                etree.SubElement(shape, f"{{{DC}}}Bounds", height="80", width="180", x=str(x), y="100")
                x += 240
            self.find("INFO", "dmn-namespace", "added a minimal DMNDI diagram (source had none)", root, auto=True)
        etree.cleanup_namespaces(self.tree)


def output_name(tree) -> str:
    """File stem for the converted DMN: the decision id when there is one decision, else the definitions id."""
    root = tree.getroot()
    decisions = list(root.iter(f"{{{DMN13_NS}}}decision"))
    if len(decisions) == 1:
        return decisions[0].get("id")
    return root.get("id") or decisions[0].get("id")
