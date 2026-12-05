# Editing BPMN safely (namespace-aware)

Use only for a finding that no `fix_models.py` command covers. Prefer `lxml` (keeps prefixes, comments, attribute order); it is installed for this repo. Fall back to `xml.etree.ElementTree` only with the precautions below. `etree.cleanup_namespaces` also drops an unused `xmlns:modeler`, so set `modeler:executionPlatform` / `modeler:executionPlatformVersion` on `definitions` before writing.

```python
from lxml import etree

NS = {
    "bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL",
    "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
    "camunda": "http://camunda.org/schema/1.0/bpmn",
    "zeebe": "http://camunda.org/schema/zeebe/1.0",
    "modeler": "http://camunda.org/schema/modeler/1.0",
}
Z = "{%s}" % NS["zeebe"]

tree = etree.parse(path, etree.XMLParser(remove_blank_text=False, remove_comments=False))
root = tree.getroot()
before = len(root.xpath("//bpmndi:BPMNShape | //bpmndi:BPMNEdge", namespaces=NS))

el = root.xpath("//bpmn:*[@id=$id]", namespaces=NS, id="ChargeCard")[0]
ext = el.find("bpmn:extensionElements", NS)
if ext is None:                                   # extensionElements must follow bpmn:documentation
    ext = etree.Element("{%s}extensionElements" % NS["bpmn"])
    docs = el.findall("bpmn:documentation", NS)
    el.insert(len(docs), ext)
td = ext.find("zeebe:taskDefinition", NS)
if td is None:
    td = etree.SubElement(ext, Z + "taskDefinition")
td.set("type", "chargeCardDelegate")
td.set("retries", "3")

after = len(root.xpath("//bpmndi:BPMNShape | //bpmndi:BPMNEdge", namespaces=NS))
assert after >= before
etree.cleanup_namespaces(tree)                    # drops xmlns:camunda once unused
tree.write(path, xml_declaration=True, encoding="UTF-8")
```

- `zeebe:` / `modeler:` declarations belong on `definitions` (standard §2). lxml cannot add a prefix to an existing element's `nsmap`, so rebuild the root once, before adding any `zeebe:` element:

  ```python
  missing = {p: NS[p] for p in ("zeebe", "modeler") if p not in root.nsmap}
  if missing:
      new_root = etree.Element(root.tag, attrib=dict(root.attrib), nsmap={**root.nsmap, **missing})
      new_root.text = root.text
      new_root.extend(list(root))          # moves children, keeps order and DI
      tree._setroot(new_root)
      root = new_root
  ```
- ElementTree fallback: collect every prefix with `ET.iterparse(path, events=("start-ns",))` and `ET.register_namespace(prefix, uri)` each one **before** parsing, or prefixes become `ns0`; parse with `ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))` to keep comments.
- Attribute values containing quotes or line breaks (scripts in headers) are escaped by the serializer (`&quot;`, `&#10;`); never pre-escape them yourself.
- After writing, reparse the file and re-check: ids unchanged (set of original ids is a subset of new ids), no `camunda:` attribute or element left unless its finding is `open`/`blocked`, `isExecutable="true"` still present, shape+edge count did not shrink.
