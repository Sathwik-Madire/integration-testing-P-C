"""Proof that pega_zip_parser.py loses binary values that sit unreferenced in a record's string table.

It runs the standalone script's OWN decoder, XML writer and round-trip check (imported, not re-implemented) on real exports and shows:

  1. the decoder finds binary values in the string table that no property references   (Record.orphan_blobs > 0)
  2. record_xml() writes nothing for them: the XML holds fewer binary elements than the record has   (data is lost)
  3. the standalone's verification still passes, because it compares XML against rec.orphans, which holds only strings

    python docs/prove_orphan_blob_loss.py <path to pega_zip_parser.py> <export>_rules.jar [more jars]
"""
from __future__ import annotations

import base64
import importlib.util
import re
import sys
import xml.etree.ElementTree as ET
import zipfile


def load_standalone(path: str):
    spec = importlib.util.spec_from_file_location("pega_zip_parser", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main(script: str, jars: list[str]) -> int:
    rap = load_standalone(script)
    total_lost = 0
    for jar in jars:
        z = zipfile.ZipFile(jar)
        print(f"\n=== {jar.replace(chr(92), '/').split('/')[-1]}")
        lost_here = 0
        for name in sorted(n for n in z.namelist() if re.match(r"instances_\d+\.bin$", n)):
            data = z.read(name)
            for recno, (start, size) in enumerate(rap.iter_records(data)):
                rec = rap.Record(data, start, size, name, recno)
                if not rec.orphan_blobs:
                    continue                      # (orphan_blobs also counts unreferenced value arrays; only real binary values matter here)
                # Every binary value in the record's string table, and how many binary elements the standalone's XML holds.
                in_table = sum(1 for v in rec.S.values() if isinstance(v, tuple) and v[0] == "B")
                orphans = [bytes(rec.S[a][1]) for a in sorted(set(rec.S) - rec.s_used) if isinstance(rec.S[a], tuple) and rec.S[a][0] == "B"]
                meta = {"class": rec.find("pxObjClass") or "", "instanceKey": rec.find("pzInsKey") or ""}
                xml_text = rap.record_xml(rec, meta, False)
                tree = ET.fromstring(xml_text)                                 # the file the standalone would write
                in_xml = xml_text.count('encoding="base64"')
                if not orphans:
                    continue
                blobs = orphans
                # (3) the standalone's own round-trip check, exactly as in its main()
                orph = tree.find("orphanStrings")
                back_orph = []
                if orph is not None:
                    tree.remove(orph)
                    back_orph = [(i.text or "") for i in orph]
                passes = rap.read_nodes(tree) == rec.root and back_orph == rec.orphans
                lost = in_table - in_xml
                lost_here += lost
                kind = "java-serialized" if blobs[0][:2] == b"\xac\xed" else "binary"
                print(f"  {name} record {recno}: {rec.find('pzInsKey')[:62]}")
                print(f"      binary values in the record: {in_table} ({len(orphans)} unreferenced, {kind}, {sum(map(len, orphans))} bytes) | "
                      f"in the XML: {in_xml} | LOST: {lost} | standalone verification passes: {passes}")
        print(f"  -> {lost_here} binary value(s) dropped from the XML in this export")
        total_lost += lost_here
    print(f"\nTOTAL dropped across all exports: {total_lost}")
    return 0 if total_lost else 1


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    raise SystemExit(main(sys.argv[1], sys.argv[2:]))
