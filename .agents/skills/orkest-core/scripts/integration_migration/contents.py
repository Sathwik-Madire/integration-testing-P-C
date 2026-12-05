"""The export's ``META-INF/contents.txt`` index (ruleset, version, availability, last update per instance).

The rule XML records a rule's *own* ``pyRuleSet`` property; ``contents.txt`` is where the export itself says which
ruleset version each instance was exported from. It is an index, not a decoder, so reading it keeps the "decode once" rule.
Optional: without the pipeline's ``source`` folder the callers fall back to the rule XML's values.
"""
import os
import zipfile

CONTENTS = "META-INF/contents.txt"


def read_contents(source_dir):
    """``{(bin file, instance key): {"ruleset", "version", "availability", "updated"}}`` from every ``*_rules.jar`` under ``source_dir``."""
    out = {}
    if not source_dir or not os.path.isdir(str(source_dir)):
        return out
    for root, dirs, files in os.walk(str(source_dir)):
        dirs.sort()
        for f in sorted(files):
            if not f.lower().endswith("_rules.jar"):
                continue
            try:
                with zipfile.ZipFile(os.path.join(root, f)) as zf:
                    if CONTENTS not in zf.namelist():
                        continue
                    lines = zf.read(CONTENTS).decode("utf-8", "replace").splitlines()[1:]
            except (zipfile.BadZipFile, OSError):
                continue
            for line in lines:
                parts = line.split("*")
                if len(parts) >= 5:
                    rs, _, ver = parts[1].partition(":")
                    out.setdefault((parts[4], parts[0]), {"ruleset": rs, "version": ver, "availability": parts[2], "updated": parts[3]})
    return out
