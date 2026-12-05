#!/usr/bin/env python3
"""List the sequence flows of Kogito BPMN files as a Markdown coverage table.

Usage: python list-flows.py <file.bpmn> [<file.bpmn> ...]

Every sequence flow of every process becomes one row with its source, target and gateway
condition. Fill the last column with the test that exercises the flow. A flow with an empty
test cell is not covered. Boundary-event flows and flows inside event subprocesses are listed
too: they need tests as well.
"""
import sys
import xml.etree.ElementTree as ET

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"


def q(tag):
    return "{%s}%s" % (BPMN, tag)


def label(node):
    name = (node.get("name") or "").strip()
    return "%s `%s`" % (name or node.tag.rsplit("}", 1)[-1], node.get("id"))


def rows(path):
    root = ET.parse(path).getroot()
    for process in root.findall(q("process")):
        nodes = {el.get("id"): el for el in process.iter() if el.get("id")}
        print("### Process `%s` (%s)\n" % (process.get("id"), path))
        print("| Flow | From | To | Condition | Test |")
        print("|---|---|---|---|---|")
        for flow in process.iter(q("sequenceFlow")):
            source, target = nodes.get(flow.get("sourceRef")), nodes.get(flow.get("targetRef"))
            condition = flow.find(q("conditionExpression"))
            text = " ".join((condition.text or "").split()) if condition is not None else ""
            name = (flow.get("name") or "").strip()
            print("| %s | %s | %s | %s | |" % (
                ("%s `%s`" % (name, flow.get("id"))) if name else "`%s`" % flow.get("id"),
                label(source) if source is not None else flow.get("sourceRef"),
                label(target) if target is not None else flow.get("targetRef"),
                ("`%s`" % text) if text else ""))
        print()


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    for path in argv[1:]:
        rows(path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
