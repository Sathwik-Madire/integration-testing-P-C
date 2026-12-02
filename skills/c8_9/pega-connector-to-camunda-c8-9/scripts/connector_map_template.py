"""connector_map_template.py - make a generated task match its Camunda element template, as Camunda Modeler would.

Uses the per-property metadata in c8_9-connector-catalog.json (type, feel, choices, required, condition, value):

cast      Number and Boolean inputs are written as FEEL ('=30', '=false'), String inputs with feel 'required' as a
          FEEL string literal ('="text"'); FEEL ('=...') and secret placeholders ('{{secrets.X}}') are kept.
          Same rules as bpmn-js-element-templates (util/FeelUtil.js: shouldCastToFeel / toFeelExpression).
defaults  Every active property the task does not set gets its template default, hidden ones included (what
          Modeler writes when it applies a template); bindings the mapper left open on purpose (task.open) are skipped.
lint      Every written input must belong to a property whose condition holds; a Dropdown value must be one of its
          choices; a static Number must be numeric; every required (notEmpty) property whose condition holds must
          be set. Findings are returned as text; map_connectors.py stores them in item["template_check"].

Conditions follow the element-template spec: {property, equals | oneOf | isEmpty | isActive} and {allMatch: [...]}.
A property that the task does not set takes the template default when a condition is evaluated.
"""
import re

from connector_map_common import feel_str

NUMBER = re.compile(r"^-?\d+(\.\d+)?$")


def _norm(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if v is None:
        return None
    s = str(v)
    if s.startswith("=") and (s[1:] in ("true", "false") or NUMBER.match(s[1:])):
        return s[1:]
    return s


class Template:
    def __init__(self, info):
        self.props = (info or {}).get("properties") or []
        self.by_id = {p["id"]: p for p in self.props if p.get("id")}
        self.inputs = [p for p in self.props if p.get("binding_type") == "zeebe:input"]

    def usable(self):
        return bool(self.inputs)

    # conditions -------------------------------------------------------------------------------------
    def _value(self, pid, values):
        p = self.by_id.get(pid)
        if p is None:
            return None
        if p.get("binding_type") == "zeebe:input" and p.get("binding") in values:
            return values[p["binding"]]
        return p.get("value")

    def _cond(self, c, values, depth):
        if depth > 20:  # malformed (cyclic) template
            return False
        if "allMatch" in c:
            return all(self._cond(x, values, depth + 1) for x in c["allMatch"])
        if "property" not in c:
            return True
        if "isActive" in c:
            ref = self.by_id.get(c["property"])
            return (ref is not None and self.active(ref, values, depth + 1)) == bool(c["isActive"])
        v = _norm(self._value(c["property"], values))
        if "equals" in c:
            return v == _norm(c["equals"])
        if "oneOf" in c:
            return v in [_norm(x) for x in c["oneOf"]]
        if "isEmpty" in c:
            return (v in (None, "")) == bool(c["isEmpty"])
        return True

    def active(self, p, values, depth=0):
        c = p.get("condition")
        return True if not c else self._cond(c, values, depth)

    def props_for(self, binding, values):
        cands = [p for p in self.inputs if p.get("binding") == binding]
        act = [p for p in cands if self.active(p, values)]
        return act, cands

    # cast + hidden ----------------------------------------------------------------------------------------
    @staticmethod
    def cast(p, value):
        v = str(value)
        if v.startswith("=") or "{{secrets." in v or p is None:
            return v
        typ, feel = p.get("type"), p.get("feel") or "static"  # zeebe:input defaults to feel static
        if typ == "Boolean":
            return "=" + ("false" if v.lower() in ("false", "0", "") else "true")
        if typ == "Number" and feel in ("static", "optional"):
            return "=" + v
        if feel == "required":
            return "=" + feel_str(v)
        return v

    def complete(self, task):
        """Cast the task's inputs, then add what Modeler writes when it applies the template: the default value of
        every active property the task does not set (hidden ones included). Bindings in task.open (left open on
        purpose, e.g. authentication of a profile that is not in the archive) get no default. In place."""
        values = dict(task.inputs)
        written = set(values) | set(getattr(task, "open", ()))
        added = True
        while added:  # a default can activate further properties (e.g. a dropdown that drives conditions)
            added = False
            for p in self.inputs:
                b = p.get("binding")
                if b in written or "value" not in p or p.get("value") in (None, "") or not self.active(p, values):
                    continue
                values[b] = p["value"]
                written.add(b)
                task.defaults.append(b)
                added = True
        out = []
        for b, v in values.items():
            act, cands = self.props_for(b, values)
            out.append((b, self.cast((act or cands or [None])[0], v)))
        task.inputs = out

    # lint ---------------------------------------------------------------------------------------------
    def lint(self, task):
        values = dict(task.inputs)
        found = []
        for b, v in task.inputs:
            act, cands = self.props_for(b, values)
            if not cands:
                found.append("input %s is not defined by the template" % b)
                continue
            if not act:
                found.append("input %s is set but its template condition is not met" % b)
                continue
            p = act[0]
            raw = _norm(v)
            if p.get("choices") and not str(v).startswith("=") and raw not in [_norm(x) for x in p["choices"]]:
                found.append("input %s=%r is not one of %s" % (b, v, p["choices"]))
            if p.get("type") == "Number" and (p.get("feel") or "static") == "static" and not NUMBER.match(raw or ""):
                found.append("input %s=%r is not a number" % (b, v))
        for p in self.inputs:
            if p.get("required") and self.active(p, values) and values.get(p["binding"]) in (None, ""):
                found.append("required input %s (%s) is not set" % (p["binding"], p.get("id")))
        return sorted(set(found))
