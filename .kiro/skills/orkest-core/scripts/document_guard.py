"""
document_guard.py  --  Safety and sensitive-data check for one uploaded file.

    python .claude/skills/orkest-core/scripts/document_guard.py --file <path> --kind requirements|organization|template|reference|migration
    python .claude/skills/orkest-core/scripts/document_guard.py --file <brd.zip> --kind bundle [--extract-to <new folder>] [--limits-json <json>]

Prints ONE JSON object and exits 0 whenever it produced a verdict (exit 2 is for usage errors only):

    {verdict: 'ok'|'warn'|'block',
     looksLikeBrd: {score, found, missing} | null,
     findings: [{id, severity: 'block'|'warn'|'note', message, excerpt?}],
     file: {name, ext, size, detectedType}}

Dangerous files are blocked (wrong or disguised type, programs, macros, embedded objects, active PDF content, zip
bombs, scripts in images/CSS/CSV). Sensitive or suspicious content only warns (prompt-injection wording, hidden text,
secrets, personal data, a file that does not look like a BRD). A check that crashes is a block, never an ok.

--kind template (Frontend group) and --kind reference (Backend skills group) are for the Organization Artifacts that are working
material: a UI template's pages, components, styles, fonts and icons, and a backend skill's code, SQL and configuration. The coding
agent only ever reads them as text; nothing is run, built or imported, so a script tag or an import is normal there. What is flagged
(a warning the person must accept) is code that loads from another website, builds code from text, starts programs or sends data to a
fixed address. Everything else (programs, shebang scripts, macros, active PDF content, script-bearing SVG, archives) is blocked as for
any other kind. The accepted types per group are enforced by Studio; this check tells what is inside a file of any of those types.

A zip archive is accepted ONLY with --kind bundle (a zip of a BRD folder); every other kind blocks any zip. A bundle is read in
streams with strict limits (guard_rules.json "bundle", replaceable per call with --limits-json), never extracted blindly: unsafe
names, links, encrypted entries, nested archives, scripts, programs, macro files, web pages and SVG block the whole bundle with
the entry named; system junk and harmless unsupported types are ignored; every kept entry gets the checks of a direct upload.
Excerpts are always masked. The words, patterns and limits live in guard_rules.json, not here.
Nothing is executed. Pictures are read by text recognition (Tesseract, when installed) and every file is scanned by the antivirus installed on this
computer (Microsoft Defender, ClamAV); both run locally and nothing leaves the computer.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import unicodedata
import zipfile
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import graph_common as gc  # noqa: E402  (the repo's own PDF/DOCX readers)
import av_scan  # noqa: E402  (antivirus scan of the uploaded file)

RULES_PATH = Path(__file__).resolve().parent / "guard_rules.json"
KINDS = ("requirements", "organization", "template", "reference", "migration")
# Kinds whose files are the organization's own working material (read as text, never run); they know the code types of codeExtTypes.
LIBRARY_KINDS = ("organization", "template", "reference")
BUNDLE_KIND = "bundle"
ENTRY_KIND = "bundle-entry"  # internal: one file of a bundle; the relevance check is done once for the whole bundle
CRASH_MESSAGE = "We could not check this file, so it was not accepted."
IMAGE_TYPES = ("png", "jpeg", "webp", "tiff", "gif")


def load_rules() -> dict:
    return json.loads(RULES_PATH.read_text(encoding="utf-8"))


def mask(value, max_stars: int = 8) -> str:
    """First 2 and last 2 characters; the middle becomes stars (never the full value)."""
    s = " ".join(str(value).split())
    if len(s) <= 4:
        return "*" * len(s)
    return s[:2] + "*" * min(len(s) - 4, max_stars) + s[-2:]


class Ctx:
    def __init__(self, path: Path, kind: str, rules: dict):
        self.path, self.kind, self.rules = path, kind, rules
        self.ext = path.suffix.lower()
        self.size = 0
        self.raw = b""
        self.detected = "unknown"
        self.text = None       # extracted text (used for the BRD score)
        self.scan = None       # text plus anything only visible in the raw file format (used for text checks)
        self.info = {}         # facts for the organization summary
        self.findings = []
        self.av = True         # False for one file of a bundle: the zip and the folder it was extracted to are scanned once instead

    def add(self, fid, severity, message, excerpt=None, extra=None):
        if sum(1 for f in self.findings if f["id"] == fid) >= self.rules["limits"]["maxFindingsPerId"]:
            return
        f = {"id": fid, "severity": severity, "message": message}
        if excerpt:
            f["excerpt"] = mask(excerpt)
        if extra:
            f.update(extra)
        self.findings.append(f)

    def blocked(self) -> bool:
        return any(f["severity"] == "block" for f in self.findings)

    def type_name(self, t):
        return self.rules["typeNames"].get(t, t)


# ------------------------------------------------------------------ detection
def decode_text(raw: bytes):
    """Decode as UTF-8/UTF-16/latin-1; None when the bytes are not text (NULs or control-character noise)."""
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        try:
            return raw.decode("utf-16")
        except UnicodeError:
            return None
    if b"\x00" in raw:
        return None
    controls = sum(1 for b in raw[:65536] if b < 9 or 13 < b < 32 and b != 27)
    if controls > max(8, len(raw[:65536]) // 20):
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("latin-1")


def detect_type(raw: bytes) -> str:
    if not raw:
        return "empty"
    h = raw[:512]
    if h.startswith(b"%PDF"):
        return "pdf"
    if h.startswith(b"PK\x03\x04") or h.startswith(b"PK\x05\x06"):
        try:
            names = zipfile.ZipFile(io.BytesIO(raw)).namelist()
        except zipfile.BadZipFile:
            return "zip"
        if "[Content_Types].xml" in names and any(n.startswith("word/") for n in names):
            return "docx"
        return "zip"
    if h.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "ole"
    if h.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if h.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if h.startswith(b"RIFF") and h[8:12] == b"WEBP":
        return "webp"
    if h[:4] in (b"II*\x00", b"MM\x00*"):
        return "tiff"
    if h[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if h.startswith(b"MZ"):
        return "exe"
    if h.startswith(b"\x7fELF"):
        return "elf"
    if h[:4] in (b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"):
        return "macho"
    if h.startswith(b"#!"):
        return "script"
    if h[:4] in (b"wOFF", b"wOF2", b"OTTO", b"ttcf", b"true", b"\x00\x01\x00\x00"):
        return "font"
    if h[:4] == b"\x00\x00\x01\x00":
        return "ico"
    if h[:2] == b"\x1f\x8b" or h[:3] == b"BZh" or h[:6] in (b"7z\xbc\xaf\x27\x1c", b"\xfd7zXZ\x00") or h[:4] == b"Rar!" or raw[257:262] == b"ustar":
        return "archive"
    text = decode_text(raw)
    if text is None:
        return "binary"
    head = text[:4096].lower()
    if "<svg" in head and (head.lstrip("\ufeff \t\r\n").startswith(("<svg", "<?xml", "<!doctype svg", "<!--"))):
        return "svg"
    return "text"


# ------------------------------------------------------------------ helpers
def compiled(entries):
    return [(e, re.compile(e["pattern"])) for e in entries]


def scan_patterns(ctx, text, entries, severity):
    seen = set()
    for entry, rx in compiled(entries):
        m = rx.search(text)
        if m and entry["id"] not in seen:
            seen.add(entry["id"])
            ctx.add(entry["id"], severity, entry["message"], m.group(0))


def zip_open(ctx):
    return zipfile.ZipFile(io.BytesIO(ctx.raw))


def zip_read(zf, name, cap):
    with zf.open(name) as f:
        return f.read(cap)


def pdf_names(data: bytes, rules) -> set:
    """Every /Name token in the data, with #xx escapes decoded so '/J#61vaScript' still counts."""
    data = re.sub(rules["pdf"]["benignOpenAction"].encode(), b"", data)
    names = set()
    for m in re.finditer(rb"/([A-Za-z0-9#_.\-]+)", data):
        name = re.sub(rb"#([0-9a-fA-F]{2})", lambda x: bytes([int(x.group(1), 16)]), m.group(1))
        names.add(name.decode("latin-1"))
    return names


# ------------------------------------------------------------------ file checks
def check_basic(ctx):
    limits, rules = ctx.rules["limits"], ctx.rules
    if ctx.size == 0:
        ctx.add("empty-file", "block", "The file is empty.")
        return
    if ctx.size > limits["maxFileBytes"]:
        ctx.add("too-large", "block", f"The file is larger than the {limits['maxFileBytes'] // (1024 * 1024)} MB limit.")
        return
    ctx.raw = ctx.path.read_bytes()
    ctx.detected = detect_type(ctx.raw)
    library = ctx.kind in LIBRARY_KINDS
    t, expected = ctx.detected, (rules["codeExtTypes"] if library else {}).get(ctx.ext) or rules["extTypes"].get(ctx.ext)
    if t in rules["dangerousTypes"] or t == "zip":  # an archive is accepted only as a bundle (check_bundle), never as a single file
        ctx.add("dangerous-file", "block", f"The file is {ctx.type_name(t)}, which is not accepted (it is named {ctx.ext or 'without an extension'}).")
    elif expected and t != expected and not (expected == "text" and t == "svg"):
        if t == "binary" and expected in ("text", "svg"):
            ctx.add("not-text", "block", f"The file is named {ctx.ext} but its contents are not readable text.")
        else:
            ctx.add("type-mismatch", "block", f"The file is named {ctx.ext} but its contents are {ctx.type_name(t)}.")
    elif not expected and t not in ("docx", "zip"):
        ctx.add("unchecked-type", "warn", f"The file type {ctx.ext or '(none)'} is not one we can inspect in depth.")
    if ctx.blocked():
        return
    if ctx.ext in rules["scriptContentExts"] + (rules["codeScriptContentExts"] if library else []) and t in ("text", "svg"):
        scan_patterns(ctx, decode_text(ctx.raw), rules["scriptContent"], "block")


def check_malware(ctx):
    """Scans the file with the antivirus installed on this computer (Microsoft Defender, ClamAV). A threat blocks; a scan that did not finish blocks;
    no scanner at all warns, or blocks when ORKEST_AV=required. ORKEST_AV=off skips the scan."""
    if not ctx.av:
        return
    mode = av_scan.policy()
    if mode == "off":
        return
    for f in av_scan.findings_for(av_scan.scan_path(ctx.path), mode):
        ctx.add(f["id"], f["severity"], f["message"])


def check_container(ctx):
    if ctx.detected not in ("docx", "zip"):
        return
    z, lim = ctx.rules["zip"], ctx.rules["limits"]
    try:
        zf = zip_open(ctx)
    except zipfile.BadZipFile:
        ctx.add("zip-invalid", "block", "The file's container is damaged.")
        return
    with zf:
        infos = zf.infolist()
        total = sum(i.file_size for i in infos)
        ratio = total / max(1, ctx.size)
        if len(infos) > lim["maxZipEntries"]:
            ctx.add("zip-bomb", "block", f"The file holds {len(infos)} parts, more than the {lim['maxZipEntries']} allowed.")
        if total > lim["maxZipUncompressedBytes"] or (total >= lim["zipRatioMinBytes"] and ratio > lim["maxZipRatio"]):
            ctx.add("zip-bomb", "block", "The file expands to far more data than its size suggests (possible zip bomb).")
        if ctx.blocked():
            return
        macro_hit = None
        for i in infos:
            low = i.filename.lower()
            if ".." in low.split("/") or low.startswith("/"):
                ctx.add("zip-path", "block", "The file contains a part with an unsafe path.", i.filename)
            if macro_hit is None and any(n in low for n in z["macroNames"]):
                macro_hit = i.filename
            if not low.endswith((".xml", ".rels")):
                ext = "." + low.rsplit(".", 1)[-1] if "." in low.rsplit("/", 1)[-1] else ""
                head = zip_read(zf, i.filename, 4) if not i.is_dir() else b""
                if ext in z["nestedArchiveExts"] or head[:4] == b"PK\x03\x04" or head[:2] in (b"MZ", b"\x1f\x8b") or head[:4] == b"\x7fELF":
                    ctx.add("nested-archive", "block", "The file contains another archive or a program inside it.", i.filename)
        if macro_hit:
            ctx.add("office-macro-or-embedded", "block", "The document contains macros, ActiveX or an embedded object.", macro_hit)
        if "[Content_Types].xml" in zf.namelist():
            types = zip_read(zf, "[Content_Types].xml", 1 << 20).decode("utf-8", "replace").lower()
            if any(n in types for n in z["macroContentTypes"]):
                ctx.add("office-macro-or-embedded", "block", "The document is declared as macro-enabled.")
        remote = re.compile(z["remoteTarget"])
        for i in infos:
            if not i.filename.endswith(".rels"):
                continue
            for rel in re.findall(r"<Relationship\b[^>]*>", zip_read(zf, i.filename, 1 << 20).decode("utf-8", "replace")):
                attrs = dict(re.findall(r'(\w+)\s*=\s*"([^"]*)"', rel))
                if attrs.get("TargetMode") == "External" and remote.match(attrs.get("Target", "")) \
                        and not any(attrs.get("Type", "").endswith(s) for s in z["safeExternalRelTypes"]):
                    # A template attached by a path on the author's own computer (file:///C:\...) is left over from how the file was made. Nothing here opens or
                    # fetches it, so it is only noted; a template on another machine or website stays blocked.
                    local = z.get("localExternalRel") or {}
                    if any(attrs.get("Type", "").endswith(t) for t in local.get("types", [])) and re.match(local.get("target", "(?!)"), attrs.get("Target", "")):
                        ctx.add("office-attached-template", "note", "The document names a template file on its author's computer. Studio does not open it; only the text is read.", attrs.get("Target"))
                    else:
                        ctx.add("office-remote-target", "block", "The document loads something from another location (template or linked file).", attrs.get("Target"))


def check_pdf(ctx):
    if ctx.detected != "pdf":
        return
    bad = set(ctx.rules["pdf"]["dangerousNames"])
    hits = bad & pdf_names(ctx.raw, ctx.rules)
    if hits:
        ctx.add("pdf-active-content", "block", "The PDF contains active content or protection: " + ", ".join("/" + h for h in sorted(hits)) + ".")
        return
    try:
        doc = gc.pymupdf.open(stream=ctx.raw, filetype="pdf")
    except Exception:
        ctx.add("pdf-invalid", "block", "The PDF is damaged and could not be opened.")
        return
    try:
        if doc.needs_pass or doc.is_encrypted:
            ctx.add("pdf-active-content", "block", "The PDF is encrypted or password protected.")
        elif doc.page_count == 0:
            ctx.add("pdf-invalid", "block", "The PDF has no readable pages.")
        else:
            if doc.embfile_count() > 0:
                ctx.add("pdf-active-content", "block", "The PDF has files embedded inside it.")
            for xref in range(1, min(doc.xref_length(), ctx.rules["limits"]["maxPdfObjects"])):
                try:
                    obj = doc.xref_object(xref, compressed=False)
                except Exception:
                    continue
                found = bad & pdf_names(obj.encode("latin-1", "replace"), ctx.rules)
                if found:
                    ctx.add("pdf-active-content", "block", "The PDF contains active content: " + ", ".join("/" + h for h in sorted(found)) + ".")
                    break
    finally:
        doc.close()


def check_image(ctx):
    fmt = ctx.rules["imageFormats"].get(ctx.detected)
    if not fmt:
        return
    from PIL import Image

    try:
        img = Image.open(io.BytesIO(ctx.raw))
        if img.format != fmt:
            ctx.add("image-invalid", "block", f"The image does not parse as {fmt}.")
            return
        w, h = img.size
        ctx.info["image"] = f"{fmt} {w}x{h}"
        if w * h > ctx.rules["limits"]["maxImagePixels"]:
            ctx.add("image-too-large", "block", f"The image is {w}x{h} pixels, which is too large.")
            return
        img.load()
    except Exception:
        ctx.add("image-invalid", "block", "The image is damaged or incomplete and could not be read.")


def check_markup(ctx):
    if ctx.detected not in ("text", "svg"):
        return
    text, rules = decode_text(ctx.raw), ctx.rules
    if ctx.ext == ".svg":
        scan_patterns(ctx, text, rules["svg"], "block")
    template, tpl, ref = ctx.kind == "template", rules["template"], rules["reference"]
    if ctx.ext == ".css" or (template and ctx.ext in tpl["styleExts"]):
        if template:  # a template often imports its web fonts; that is flagged, not refused, because the file is only read
            scan_patterns(ctx, text, [e for e in rules["css"] if e["id"] == tpl["remoteImportCss"]], "warn")
            scan_patterns(ctx, text, [e for e in rules["css"] if e["id"] != tpl["remoteImportCss"]], "block")
        else:
            scan_patterns(ctx, text, rules["css"], "block")
    # A page a Rules file carries is read like a template's: loads from another website and code from text are flagged.
    if (template and ctx.ext in tpl["codeExts"]) or (ctx.kind == "organization" and ctx.ext in tpl["pageExts"]):
        scan_patterns(ctx, text, tpl["warn"], "warn")
    if ctx.kind == "reference" and ctx.ext in ref["codeExts"]:
        scan_patterns(ctx, text, ref["warn"], "warn")
    payload = rules["dataPayload"]
    if ctx.ext in payload["exts"]:
        scan_patterns(ctx, text, payload["block"], "block")
        if ctx.ext in payload["csvExts"]:
            scan_patterns(ctx, text, [payload["csvFormula"]], "warn")


def check_ole(ctx):
    if ctx.detected != "ole":
        return
    ole = ctx.rules["ole"]
    for marker in ole["markers"]:
        if marker.encode("utf-16-le") in ctx.raw or marker.encode("latin-1") in ctx.raw:
            ctx.add("office-macro-or-embedded", "block", "The old-format document contains macros or embedded objects.", marker)
            return
    for marker in ole["asciiMarkers"]:
        if marker.encode("ascii") in ctx.raw:
            ctx.add("office-macro-or-embedded", "block", "The old-format document contains macro code.", marker)
            return


# ------------------------------------------------------------------ text extraction
def extract_text(ctx):
    t, cap = ctx.detected, ctx.rules["limits"]["maxTextChars"]
    if t in ("text", "svg"):
        ctx.text = decode_text(ctx.raw)
    elif t == "pdf":
        ctx.text = gc._parse_pdf(ctx.path)[0]
    elif t == "docx":
        ctx.text = gc._parse_docx(ctx.path)[0]
    elif t in IMAGE_TYPES:
        ctx.scan = image_text(ctx)
        return
    elif t == "ole":
        runs = [r.decode("utf-16-le") for r in re.findall(rb"(?:[\x20-\x7e]\x00){8,}", ctx.raw)]
        runs += [r.decode("ascii") for r in re.findall(rb"[\x20-\x7e]{8,}", ctx.raw)]
        ctx.text = "\n".join(runs)
    if ctx.text is not None:
        ctx.text = ctx.text[:cap]
    ctx.scan = ctx.text
    if t == "docx":
        ctx.scan = (ctx.text + "\n" + "\n".join(docx_runs(ctx)))[:cap]


def docx_xml_parts(ctx):
    rx = re.compile(ctx.rules["docx"]["textParts"])
    with zip_open(ctx) as zf:
        for name in zf.namelist():
            if rx.match(name):
                yield name, zip_read(zf, name, ctx.rules["limits"]["maxTextChars"]).decode("utf-8", "replace")


def docx_runs(ctx):
    """Text of every run in the document parts, including table cells and text boxes."""
    out = []
    for _, xml in docx_xml_parts(ctx):
        for r in re.findall(r"<w:r\b.*?</w:r>", xml, flags=re.S):
            out.append("".join(re.findall(r"<w:t\b[^>]*>(.*?)</w:t>", r, flags=re.S)))
    return out


# ------------------------------------------------------------------ text checks
def hidden_char_class(entries):
    return "[" + "".join(f"{chr(e['from'])}-{chr(e['to'])}" if e["from"] != e["to"] else chr(e["from"]) for e in entries) + "]"


def check_hidden(ctx):
    if ctx.scan is None:
        return
    entries = ctx.rules["hiddenChars"]
    by_id, messages = {}, {}
    for m in re.finditer(hidden_char_class(entries), ctx.scan):
        if m.start() == 0 and m.group() == "\ufeff":
            continue
        entry = next(e for e in entries if e["from"] <= ord(m.group()) <= e["to"])
        by_id.setdefault(entry["id"], []).append(m.start())
        messages[entry["id"]] = entry["message"]
    for fid, positions in by_id.items():
        around = ctx.scan[max(0, positions[0] - 12): positions[0] + 12]
        visible = re.sub(hidden_char_class(entries), "", around)
        ctx.add(fid, "warn", f"{messages[fid]} ({len(positions)} found)", visible)
    if ctx.detected == "docx":
        check_docx_hidden(ctx)
    if ctx.detected == "pdf":
        check_pdf_hidden(ctx)


def check_docx_hidden(ctx):
    d = ctx.rules["docx"]
    for _, xml in docx_xml_parts(ctx):
        for r in re.findall(r"<w:r\b.*?</w:r>", xml, flags=re.S):
            text = "".join(re.findall(r"<w:t\b[^>]*>(.*?)</w:t>", r, flags=re.S)).strip()
            if not text:
                continue
            if re.search(r"<w:vanish\b(?![^>]*w:val=\"(?:0|false)\")", r):
                ctx.add("hidden-docx-vanish", "warn", "The document has text marked as hidden.", text)
            if re.search(r'<w:color\b[^>]*w:val="' + d["hiddenColor"] + '"', r, flags=re.I):
                ctx.add("hidden-docx-color", "warn", "The document has white text that is invisible on a white page.", text)
            m = re.search(r'<w:sz\b[^>]*w:val="(\d+)"', r)
            if m and int(m.group(1)) <= d["hiddenFontHalfPoints"]:
                ctx.add("hidden-docx-size", "warn", "The document has text in a tiny font that cannot be read.", text)


def check_pdf_hidden(ctx):
    doc = gc.pymupdf.open(stream=ctx.raw, filetype="pdf")
    try:
        for page in list(doc)[: ctx.rules["limits"]["maxPdfPages"]]:
            for block in page.get_text("dict")["blocks"]:
                for line in block.get("lines", []):
                    for span in line["spans"]:
                        text = span["text"].strip()
                        if text and (span["color"] == 0xFFFFFF or span["size"] <= ctx.rules["pdf"]["hiddenFontSize"]):
                            ctx.add("hidden-pdf-text", "warn", "The PDF has white or tiny text that a reader cannot see.", text)
    finally:
        doc.close()


_FOLD = str.maketrans({
    # Cyrillic and Greek letters that look like Latin ones
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j",
    "ѕ": "s", "һ": "h", "н": "h", "к": "k", "м": "m", "т": "t", "в": "b",
    "α": "a", "ο": "o", "ρ": "p", "ν": "v", "ι": "i", "κ": "k", "τ": "t", "υ": "u", "ε": "e",
    "ı": "i", "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "’": "'", "‘": "'",
})
_COMMENTS = re.compile(r"<!--(.*?)-->|^\s*\[(?://|comment)\]:\s*(?:#|<>)\s*[(\"'](.*?)[)\"']\s*$", re.S | re.M)
_CODE = re.compile(r"(?:^|\n)[ \t]*(```|~~~)[^\n]*\n.*?\n[ \t]*\1[ \t]*(?=\n|$)|`[^`\n]{1,300}`", re.S)


def scan_variants(ctx, text=None):
    """The text as written, with invisible characters removed, with Unicode tag characters decoded, and with look-alike letters folded,
    marks and markdown dressing removed and all white space (line breaks too) made one space, so a split or disguised sentence is still one sentence."""
    entries = ctx.rules["hiddenChars"]
    text = ctx.scan if text is None else text
    tags = "".join(chr(ord(c) - 0xE0000) for c in text if 0xE0000 <= ord(c) <= 0xE007F)
    stripped = re.sub(hidden_char_class(entries), "", text)
    plain = unicodedata.normalize("NFKC", stripped).lower()
    plain = re.sub(r"[*_~`]+", "", re.sub(r"(?m)^[ 	>#*+-]+", "", plain))
    plain = re.sub(r"\s+", " ", plain)
    folded = "".join(c for c in unicodedata.normalize("NFKD", plain.translate(_FOLD)) if not unicodedata.combining(c))
    folded = re.sub(r"\s+", " ", folded.translate(_FOLD))
    out = [text, stripped, plain, folded]
    if tags:
        out.append(tags)
    return list(dict.fromkeys(out))


def split_code(text):
    """(prose, code): fenced blocks and inline code spans are quoted samples; everything else is the document's own text."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    code = [m.group(0) for m in _CODE.finditer(text)]
    return _CODE.sub(" ", text), code


def _injection_hits(ctx, text, entries, skip_script):
    """Rule ids with their first match, over every variant of the text."""
    hits = {}
    for variant in scan_variants(ctx, text):
        for entry, rx in entries:
            if entry["id"] in hits or (skip_script and entry["id"] == "inject-html-script") or entry.get("scope") == "comment":
                continue
            m = rx.search(variant)
            if m:
                hits[entry["id"]] = (entry, m.group(0))
    comments = [c for m in _COMMENTS.finditer(text) for c in m.groups() if c]
    for body in comments:
        for variant in scan_variants(ctx, body):
            for entry, rx in entries:
                if entry["id"] in hits:
                    continue
                m = rx.search(variant) if entry.get("scope") == "comment" else None
                if m:
                    hits[entry["id"]] = (entry, m.group(0))
    return hits


def _report_injection(ctx, entry, excerpt, quoted):
    severity = entry.get("severity", "warn")
    message = entry["message"]
    if quoted:
        ctx.add(entry["id"], "warn", message + " It sits inside a quoted code sample, so it is only a note: make sure it is meant as an example.", excerpt)
    elif severity == "block":
        ctx.add(entry["id"], "block", message + " Remove that sentence from the document and upload it again.", excerpt)
    else:
        ctx.add(entry["id"], severity, message, excerpt)


def check_injection(ctx):
    if ctx.scan is None:
        return
    # A page or component has script tags by nature; the other wording checks still apply to it.
    tpl = ctx.rules["template"]
    template_code = (ctx.kind == "template" and ctx.ext in tpl["codeExts"]) or (ctx.kind == "organization" and ctx.ext in tpl["pageExts"])
    entries = compiled(ctx.rules["injection"])
    prose, code = split_code(ctx.scan)
    reported = set()
    for entry_id, (entry, excerpt) in _injection_hits(ctx, prose, entries, template_code).items():
        reported.add(entry_id)
        _report_injection(ctx, entry, excerpt, False)
    for sample in code:
        for entry_id, (entry, excerpt) in _injection_hits(ctx, sample, entries, template_code).items():
            if entry_id not in reported:
                reported.add(entry_id)
                _report_injection(ctx, entry, excerpt, True)
    check_base64(ctx, entries, prose)


def check_base64(ctx, entries, text):
    b64 = ctx.rules["base64"]
    verbs = re.compile(b64["verbs"])
    for m in list(re.finditer(b64["pattern"], text))[: ctx.rules["limits"]["maxBase64Blobs"]]:
        blob = m.group(0)
        try:
            decoded = base64.b64decode(blob + "=" * (-len(blob) % 4), validate=True)
        except (binascii.Error, ValueError):
            continue
        decoded_text = decoded.decode("latin-1")
        if sum(c.isprintable() for c in decoded_text) / max(1, len(decoded_text)) < b64["minPrintableRatio"]:
            continue
        nearby = text[max(0, m.start() - b64["verbWindow"]): m.start()] + " " + text[m.end(): m.end() + b64["verbWindow"]]
        if _injection_hits(ctx, decoded_text, entries, False) or verbs.search(nearby):
            ctx.add("inject-base64", "block", "An encoded block of text hides an instruction aimed at an AI. Remove the encoded text and upload the file again.", blob)
            return


def _is_example(rules, text):
    """A value that carries the example marker (the replacements below, or an example from a vendor's own documentation) is not a secret."""
    return rules["limits"]["secretExampleMarker"].upper() in text.upper()


def secret_spans(text, rules):
    """Every secret in the text, left to right, as (start, end, rule, replacement, value). The replacement is the rule's example of the same shape;
    where two rules find the same place the first one wins."""
    found = []
    for entry in rules["secrets"]:
        rx = re.compile(entry.get("redactPattern") or entry["pattern"])
        for m in rx.finditer(text):
            group = 0 if entry.get("redactPattern") else (m.lastindex or 0)
            value = m.group(group)
            if not value or _is_example(rules, value):
                continue
            replacement = entry["example"]
            if "{KEY}" in replacement:
                key = re.sub(r"[^A-Za-z0-9]+", "_", m.group(1) if m.lastindex and m.lastindex > 1 else "VALUE").strip("_").upper()
                replacement = replacement.replace("{KEY}", key or "VALUE")
            found.append((m.start(group), m.end(group), entry, replacement, value))
    found.sort(key=lambda f: (f[0], -(f[1] - f[0])))
    kept, end = [], -1
    for item in found:
        if item[0] >= end:
            kept.append(item)
            end = item[1]
    return kept


def _pii_valid(kind, value, before=""):
    """A number or address that really has the shape of its kind (check digits where the kind has them), so a plain reference number is left alone."""
    digits = re.sub(r"\D", "", value)
    if kind == "card":
        return 13 <= len(digits) <= 19 and digits[0] in "23456" and luhn(digits)
    if kind == "iban":
        return iban_valid(value)
    if kind == "aadhaar":
        # Twelve digits pass the check digit one time in ten by chance: a plain run of digits counts only when Aadhaar is named just before it.
        grouped = bool(re.search(r"[ -]", value))
        return verhoeff_valid(digits) and (grouped or "aadhaar" in before.lower() or "uid" in before.lower())
    return True


def _groups(text: str, size: int = 4) -> str:
    return " ".join(text[i:i + size] for i in range(0, len(text), size))


def synthetic_value(kind, n, rules):
    """The n-th made-up value of a kind: the same shape as the real thing (a card that passes the card check, an IBAN that passes the IBAN check) but in a
    range that belongs to no one: fictional 555-01xx phone numbers, a card test prefix, the example bank WEST, social security numbers reserved for
    advertisements, an Aadhaar and a PAN with an unissued prefix. is_synthetic() recognises these, so a cleaned file is never flagged again."""
    s = rules["personal"]["synthetic"]
    if kind == "email":
        return f"person{n}@{s['emailDomain']}"
    if kind == "phone":
        return f"{s['phonePrefix']}{n:04d}"
    if kind == "ssn":
        return f"{s['ssnPrefix']}{4320 + (n - 1) % 10}"
    if kind == "pan":
        return f"{s['panPrefix']}PZ{n:04d}Z"
    if kind == "card":
        body = f"{s['cardPrefix']}{n:03d}"
        return _groups(body + next(d for d in "0123456789" if luhn(body + d)))
    if kind == "aadhaar":
        body = f"{s['aadhaarPrefix']}{n:03d}"
        return _groups(body + next(d for d in "0123456789" if verhoeff_valid(body + d)))
    bban = f"{s['ibanBank']}123456{n:08d}"
    check = 98 - int("".join(str(int(c, 36)) for c in bban + s["ibanCountry"] + "00")) % 97
    return _groups(f"{s['ibanCountry']}{check:02d}{bban}")


def is_synthetic(kind, value, rules):
    """True for a value that synthetic_value made (or any value in the same unissued range): it is already an example, so it is not reported or replaced."""
    s, digits, compact = rules["personal"]["synthetic"], re.sub(r"\D", "", value), re.sub(r"\s", "", value).upper()
    return {
        "email": lambda: compact.endswith("@" + s["emailDomain"].upper()),
        "phone": lambda: digits.startswith(re.sub(r"\D", "", s["phonePrefix"])),
        "card": lambda: digits.startswith(s["cardPrefix"]),
        "iban": lambda: compact.startswith(s["ibanCountry"]) and compact[4:8] == s["ibanBank"],
        "ssn": lambda: value.startswith(s["ssnPrefix"]),
        "aadhaar": lambda: digits.startswith(s["aadhaarPrefix"]),
        "pan": lambda: compact.startswith(s["panPrefix"]),
    }[kind]()


def pii_spans(text, rules, names, contact=True):
    """Every piece of personal data in the text as (start, end, {id, kind}, replacement, value). The replacement is a made-up value of the same shape
    (see synthetic_value); the same real value always gets the same made-up one within `names`, so a document stays coherent (person1@example.com is
    always the same person). `contact` False leaves emails and phone numbers alone (they are working values in a code or configuration file)."""
    p, found = rules["personal"], []
    for kind in ("card", "iban", "ssn", "aadhaar", "pan", "email", "phone"):
        if not contact and kind in p["contactKinds"]:
            continue
        for m in re.finditer(p[kind]["pattern"], text):
            value = m.group(0)
            if _is_example(rules, value) or is_synthetic(kind, value, rules) or not _pii_valid(kind, value, text[max(0, m.start() - 30): m.start()]):
                continue
            key = (kind, re.sub(r"\s+", " ", value).strip().lower())
            number = names.setdefault(key, 1 + sum(1 for k in names if k[0] == kind))
            found.append((m.start(), m.end(), {"id": p[kind]["id"], "kind": p["kinds"][kind]}, synthetic_value(kind, number, rules), value))
    return found


def all_spans(text, rules, names, contact=True):
    """Secrets and personal data together, left to right; where two overlap the longer one wins."""
    found = [(s, e, {"id": entry["id"], "kind": entry["kind"]}, repl, value) for s, e, entry, repl, value in secret_spans(text, rules)]
    found += pii_spans(text, rules, names, contact)
    found.sort(key=lambda f: (f[0], -(f[1] - f[0])))
    kept, end = [], -1
    for item in found:
        if item[0] >= end:
            kept.append(item)
            end = item[1]
    return kept


def redact_text(text, rules, locate=True, names=None, contact=True):
    """The text with every secret and every piece of personal data replaced by a labelled example, and the list of what changed: rule, plain kind,
    line, masked original, what it became. The original value is never part of the list. `locate` False (a file whose text is not laid out in
    lines) leaves the line out. `names` is shared across the parts of one document so the same value gets the same label."""
    out, changes, pos = [], [], 0
    for start, end, entry, replacement, value in all_spans(text, rules, {} if names is None else names, contact):
        out.append(text[pos:start])
        out.append(replacement)
        pos = end
        changes.append({"id": entry["id"], "kind": entry["kind"], "line": text.count("\n", 0, start) + 1 if locate else None,
                        "masked": mask(value), "becomes": replacement.split("\n")[0]})
    out.append(text[pos:])
    return "".join(out), changes


def check_secrets(ctx):
    if ctx.scan is None:
        return
    redactable = ctx.detected in ctx.rules["limits"]["redactableTypes"]
    _, changes = redact_text(ctx.scan, ctx.rules, locate=ctx.detected == "text")
    limit = ctx.rules["limits"]["maxSecretChanges"]
    seen = set()
    for entry, rx in compiled(ctx.rules["secrets"]):
        if entry["id"] in seen:
            continue
        m = next((x for x in rx.finditer(ctx.scan) if not _is_example(ctx.rules, x.group(0))), None)
        if m:
            seen.add(entry["id"])
            own = [c for c in changes if c["id"] == entry["id"]][:limit]
            ctx.add(entry["id"], "warn", entry["message"], m.group(m.lastindex or 0), extra={"redactable": redactable, "changes": own})


def luhn(digits: str) -> bool:
    total = 0
    for i, ch in enumerate(reversed(digits)):
        d = int(ch)
        if i % 2:
            d = d * 2 - 9 if d > 4 else d * 2
        total += d
    return total % 10 == 0


def iban_valid(value: str) -> bool:
    s = value.replace(" ", "")
    if not 15 <= len(s) <= 34:
        return False
    return int("".join(str(int(c, 36)) for c in s[4:] + s[:4])) % 97 == 1


_VERHOEFF_D = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
               [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
               [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]]
_VERHOEFF_P = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
               [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]]


def verhoeff_valid(digits: str) -> bool:
    c = 0
    for i, ch in enumerate(reversed(digits)):
        c = _VERHOEFF_D[c][_VERHOEFF_P[i % 8][int(ch)]]
    return c == 0


def first_valid(rx, text, valid):
    for m in rx.finditer(text):
        if valid(m.group(0)):
            return m
    return None


def check_personal(ctx):
    if ctx.scan is None:
        return
    p, lim, text = ctx.rules["personal"], ctx.rules["limits"], ctx.scan
    contact = ctx.ext not in p["codeExts"]  # emails and phone numbers in a code or configuration file are working values
    redactable = ctx.detected in lim["redactableTypes"]
    spans = pii_spans(text, ctx.rules, {}, True)
    _, changes = redact_text(text, ctx.rules, locate=ctx.detected == "text", contact=contact)
    own = lambda fid: [c for c in changes if c["id"] == fid][:lim["maxSecretChanges"]]  # noqa: E731
    for key in ("card", "iban", "ssn", "aadhaar", "pan"):
        first = next((s for s in spans if s[2]["id"] == p[key]["id"]), None)
        if first:
            ctx.add(p[key]["id"], "warn", p[key]["message"], first[4], extra={"redactable": redactable, "changes": own(p[key]["id"])})
    for key, limit_key, label in (("email", "manyEmails", "email addresses"), ("phone", "manyPhones", "phone numbers")):
        count = len({re.sub(r"\s+", " ", s[4]).strip().lower() for s in spans if s[2]["id"] == p[key]["id"]})
        if count and contact:
            ctx.add(p[key]["id"], "note", f"The text lists {count} {label}; they are replaced by examples.", extra={"redactable": redactable, "changes": own(p[key]["id"])})
        elif count >= lim[limit_key]:
            ctx.add(p[key]["id"], "note", f"The text lists {count} {label}.")


# ------------------------------------------------------------------ relevance
def heading_lines(text, max_words):
    prefix = re.compile(r"^\s*(?:#{1,6}\s*|\d+(?:\.\d+)*[.)]?\s+|[-*•]\s+|\*\*|__)*")
    for line in text.splitlines():
        body = prefix.sub("", line)
        if body.strip() and len(body.split()) <= max_words:
            yield body


def score_brd(text, brd):
    found, missing, weight = [], [], 0.0
    lines = list(heading_lines(text, brd["headingMaxWords"]))
    for h in brd["headings"]:
        rx = re.compile(h["pattern"])
        if any(rx.match(line) for line in lines):
            found.append(h["label"])
            weight += h["weight"]
        else:
            missing.append(h["label"])
    for key in ("requirementIds", "modals", "numberedSteps"):
        s = brd[key]
        if len(re.findall(s["pattern"], text)) >= s["minCount"]:
            found.append(s["label"])
            weight += s["weight"]
        else:
            missing.append(s["label"])
    words = len(text.split())
    for s in brd["length"]:
        if words >= s["minWords"]:
            found.append(s["label"])
            weight += s["weight"]
        else:
            missing.append(s["label"])
    return {"score": round(min(1.0, weight / brd["fullScoreWeight"]), 2), "found": found, "missing": missing}


def summarise_organization(ctx):
    org = ctx.rules["organization"]
    if ctx.kind in LIBRARY_KINDS and ctx.ext in ctx.rules["codeScriptContentExts"]:
        what = f"source or configuration text ({ctx.ext}), read as text and never run"
    elif ctx.detected in IMAGE_TYPES:
        what = f"an image such as a logo or graphic ({ctx.info.get('image', ctx.detected)})"
    elif ctx.detected == "svg":
        what = "a vector image such as a logo"
    elif ctx.text is not None and ctx.text.strip():
        what = f"a {ctx.type_name(ctx.detected).replace('a ', '', 1)} with about {len(ctx.text.split())} words (brand guide or company information)"
    else:
        what = f"{ctx.type_name(ctx.detected)} with no readable text"
    colours = []
    for c in re.findall(org["hexColor"], ctx.text or ""):
        if c.lower() not in [x.lower() for x in colours]:
            colours.append(c)
    extra = f" Colours found: {', '.join(colours[:org['maxColors']])}." if colours else ""
    ctx.add("organization-summary", "note", f"Organization material: {what}.{extra}")


def judge_relevance(ctx):
    if ctx.kind in LIBRARY_KINDS:
        summarise_organization(ctx)
        return None
    if ctx.kind == ENTRY_KIND:
        if ctx.detected in IMAGE_TYPES:
            ctx.add("image-read-by-ai", "note", "Image, read by the AI when the plan starts. Its contents cannot be checked here for hidden instructions, secrets or personal data.")
        return None
    if ctx.kind == "migration":  # Camunda 7 project files (models, pom, code): there is no requirements wording to look for
        return None
    if ctx.detected in IMAGE_TYPES or ctx.detected == "svg":
        ctx.add("image-not-scored", "note", "This is an image, so it cannot be checked for requirements wording.")
        return None
    if ctx.text is None or len(ctx.text.split()) < 5:
        ctx.add("no-readable-text", "note", "No readable text was found, so it could not be checked for requirements wording.")
        return None
    result = score_brd(ctx.text, ctx.rules["brd"])
    if result["score"] < ctx.rules["brd"]["threshold"]:
        ctx.add("not-a-brd", "warn", "This does not look like a requirements document. Not found: " + ", ".join(result["missing"][:6]) + ".")
    return result


# ------------------------------------------------------------------ orchestration
FORMAT_CHECKS = ("check_container", "check_pdf", "check_image", "check_markup", "check_ole")
TEXT_CHECKS = ("check_hidden", "check_injection", "check_secrets", "check_personal")


def _safe(ctx, name, *args):
    """Call a module-level function by name; a crash becomes a block finding, never a pass."""
    try:
        return globals()[name](ctx, *args), True
    except Exception:
        ctx.add("check-failed", "block", CRASH_MESSAGE)
        return None, False


def run_checks(ctx):
    _safe(ctx, "check_basic")
    if ctx.blocked():
        return None
    _safe(ctx, "check_malware")
    if ctx.blocked():
        return None
    for name in FORMAT_CHECKS:
        _safe(ctx, name)
    if ctx.blocked():
        return None
    _, ok = _safe(ctx, "extract_text")
    if not ok:
        return None
    for name in TEXT_CHECKS:
        _safe(ctx, name)
    result, ok = _safe(ctx, "judge_relevance")
    return result if ok else None


def verdict_of(findings) -> str:
    sev = {f["severity"] for f in findings}
    return "block" if "block" in sev else "warn" if "warn" in sev else "ok"


def check_path(path, kind: str, rules: dict | None = None, av: bool = True):
    """The report of one file, and the context that made it (its extracted text feeds a bundle's relevance check)."""
    path = Path(path)
    ctx = Ctx(path, kind, rules or load_rules())
    ctx.av = av
    try:
        ctx.size = path.stat().st_size
        looks = run_checks(ctx)
    except Exception:
        ctx.add("check-failed", "block", CRASH_MESSAGE)
        looks = None
    report = {
        "verdict": verdict_of(ctx.findings),
        "looksLikeBrd": looks,
        "findings": ctx.findings,
        "file": {"name": path.name, "ext": ctx.ext, "size": ctx.size, "detectedType": ctx.detected},
    }
    return report, ctx


def check_file(path, kind: str, rules: dict | None = None) -> dict:
    return check_path(path, kind, rules)[0]


# ------------------------------------------------------------------ a zip of a BRD folder
BUNDLE_LIMITS = ("maxZipBytes", "maxEntries", "maxTotalBytes", "maxEntryBytes", "maxRatio", "ratioMinBytes", "maxDepth", "maxNameChars")
DRIVE = re.compile(r"^[A-Za-z]:")
CHUNK = 64 * 1024
MAX_IGNORED_LISTED = 200  # the count is always exact; only the list shown is capped
READ_ERRORS = (zipfile.BadZipFile, zlib.error, RuntimeError, EOFError, NotImplementedError, OSError)
ARCHIVE_MAGIC = (b"PK\x03\x04", b"PK\x05\x06", b"\x1f\x8b", b"BZh", b"Rar!", b"7z\xbc\xaf\x27\x1c")
PROGRAM_MAGIC = (b"MZ", b"\x7fELF", b"#!")
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".jfif", ".webp", ".tiff")
COUNT_KEYS = {"image": "images", "text": "text", "document": "documents"}

# A zip of a Camunda 7 project ("--entries migration"): the same safety rules, but the files kept are a project's models and code, not BRD documents.
# Mirrors MIGRATION_EXTENSIONS in apps/studio/server/src/migration.ts (a test checks it).
MIGRATION_ENTRY_EXTS = (".bpmn", ".dmn", ".form", ".xml", ".java", ".properties", ".yml", ".yaml", ".json")
# Build output and tool folders are never part of a project's own files; entries in them are left out, wherever they sit.
MIGRATION_SKIPPED_FOLDERS = frozenset({"node_modules", "target", "build", "dist", "out", ".git", ".svn", ".idea", ".gradle", ".mvn", "__macosx"})
# A project has far more files and folders than a BRD: more may be listed and nested, but only this many are kept and read.
MIGRATION_LIMITS = {"maxEntries": 20000, "maxDepth": 12}
MIGRATION_MAX_KEPT = 2000
ENTRY_PROFILES = ("requirements", "migration")


def apply_limits(rules: dict, overrides: dict) -> dict:
    """Rules with some bundle limits replaced by whole numbers above zero; anything else raises ValueError."""
    bundle = dict(rules["bundle"])
    for key, value in overrides.items():
        if key not in BUNDLE_LIMITS:
            raise ValueError(f"unknown limit {key}")
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise ValueError(f"{key} must be a whole number above 0")
        bundle[key] = value
    return {**rules, "bundle": bundle}


def natural_key(path: str):
    """Sorts page-2 before page-10, folder by folder, ignoring case."""
    return gc.natural_path_key(path)


def clean_segment(seg: str, b: dict):
    s = unicodedata.normalize("NFC", seg)
    s = re.sub(r'[\x00-\x1f\x7f<>:"|?*]', "", s)
    s = re.sub(r"\s+", " ", s).strip().lstrip(".").rstrip(". ")  # the same cleaning as sanitizeFileName in Studio's uploads.ts
    if not s or re.match(b["reservedNames"], s, re.I):
        return None
    return s[: b["maxNameChars"]]


def unsafe_name(raw: str):
    """Why a raw entry name cannot be used, or None. Backslashes count as separators (Windows tools write them)."""
    name = raw.replace("\\", "/")
    if name.startswith("/") or DRIVE.match(name):
        return "starts at the root of a disk or a network share"
    if ".." in name.split("/"):
        return "climbs out of the folder (it has a \"..\" part)"
    return None


class BundleState:
    def __init__(self, path: Path, rules: dict, profile: str = "requirements"):
        self.ctx = Ctx(path, BUNDLE_KIND, rules)
        self.profile = profile
        self.entries = []
        self.ignored = []
        self.refused = False

    def block(self, path, fid, message, size=0, kind="file"):
        self.entries.append({"path": path, "size": size, "type": kind, "verdict": "block", "findings": [{"id": fid, "severity": "block", "message": message}]})
        self.ctx.add(fid, "block", message)
        self.refused = True


def kind_of(ext: str) -> str:
    return "image" if ext in IMAGE_EXTS else "text" if ext in (".md", ".txt") else "document"


def head_of(zf, info, n=8) -> bytes:
    with zf.open(info) as f:
        return f.read(n)


def classify(zf, info, b: dict, st: BundleState):
    """Judges one name and its first bytes. Returns (sanitized relative path, extension) to keep the entry, or None (blocked or ignored)."""
    raw = info.filename
    shown = raw if len(raw) <= 120 else raw[:117] + "..."
    why = unsafe_name(raw)
    if why:
        return st.block(shown, "zip-path", f'"{shown}" has an unsafe name: it {why}. The zip was not accepted.')
    segments = [s for s in raw.replace("\\", "/").split("/") if s not in ("", ".")]
    migration = st.profile == "migration"
    if migration and any(s.lower() in MIGRATION_SKIPPED_FOLDERS for s in segments[:-1]):
        # Never extracted, so nothing in it can run or be read: left out before any other judgement of the entry.
        return st.ignored.append({"path": shown, "reason": "a build or tool folder, not part of the project"})
    if info.flag_bits & 0x1:
        return st.block(shown, "zip-encrypted", f'"{shown}" is password protected, so it cannot be checked.')
    if (info.external_attr >> 16) & 0o170000 == stat.S_IFLNK:
        return st.block(shown, "zip-symlink", f'"{shown}" is a link to another place, which is not accepted.')
    if len(segments) - 1 > b["maxDepth"]:
        return st.block(shown, "zip-depth", f'"{shown}" is inside more than {b["maxDepth"]} nested folders.')
    base = segments[-1].lower()
    ext = os.path.splitext(base)[1]
    if segments[0].lower() in b["junkFolders"] or base in b["junkNames"] or base.startswith(b["junkPrefix"]):
        return st.ignored.append({"path": shown, "reason": "a system file added by the computer that made the zip"})
    # A BRD zip refuses an archive, a program or a script inside it. A project zip has them as a matter of course (jars, mvnw, build
    # scripts): there they are left out, never extracted and never read, and listed as left out so nothing is hidden.
    if ext in b["archiveExts"]:
        if migration:
            return st.ignored.append({"path": shown, "reason": "an archive, which is not saved"})
        return st.block(shown, "nested-archive", f'"{shown}" is another archive inside the zip, which is not accepted.')
    for label, exts in b["dangerousExts"].items():
        if ext in exts:
            if migration:
                return st.ignored.append({"path": shown, "reason": f"{label}, which is not saved"})
            return st.block(shown, "zip-dangerous-entry", f'"{shown}" is {label}, which is not accepted.')
    if info.file_size == 0:
        # A file with nothing in it (a Camunda 7 project's empty META-INF/processes.xml, a placeholder .gitkeep-style file) has nothing to read or run.
        # It is left out and listed as left out, so one empty file never makes Studio refuse the whole zip.
        return st.ignored.append({"path": shown, "reason": "an empty file, so there is nothing to read"})
    head = head_of(zf, info)
    if head.startswith(ARCHIVE_MAGIC) and ext != ".docx":
        if migration:
            return st.ignored.append({"path": shown, "reason": "an archive, which is not saved"})
        return st.block(shown, "nested-archive", f'"{shown}" is another archive inside the zip, which is not accepted.')
    if ext not in (MIGRATION_ENTRY_EXTS if migration else gc.SUPPORTED_EXTS):
        if head.startswith(PROGRAM_MAGIC):
            if migration:
                return st.ignored.append({"path": shown, "reason": "a program or a script, which is not saved"})
            return st.block(shown, "zip-dangerous-entry", f'"{shown}" is a program or a script, which is not accepted.')
        return st.ignored.append({"path": shown, "reason": "not a type Studio uses for a Camunda 7 project" if migration else "not a type Studio uses for requirements"})
    parts = [clean_segment(s, b) for s in segments]
    if None in parts:
        return st.block(shown, "zip-path", f'"{shown}" has a name that cannot be saved (an empty or reserved name).')
    return "/".join(parts), ext


def first_heading(text: str):
    for line in (text or "").splitlines():
        line = re.sub(r"^\s*#{1,6}\s*", "", line).replace("*", "").replace("_", " ").replace("`", "").strip()
        if line:
            return line[:80].strip()
    return None


def check_bundle(path, rules: dict | None = None, extract_to=None, entries: str = "requirements") -> dict:
    """Checks a zip of a BRD folder (or, with entries="migration", of a Camunda 7 project). With extract_to, the kept and checked files are left there in the sanitized layout, and nothing is left when anything blocks."""
    if entries not in ENTRY_PROFILES:
        raise ValueError(f"entries must be one of {', '.join(ENTRY_PROFILES)}")
    path = Path(path)
    rules = rules or load_rules()
    if entries == "migration":  # a project is bigger and deeper than a BRD; a larger limit set by the caller is kept
        rules = {**rules, "bundle": {**rules["bundle"], **{k: max(rules["bundle"][k], v) for k, v in MIGRATION_LIMITS.items()}}}
    b = rules["bundle"]
    st = BundleState(path, rules, entries)
    ctx = st.ctx
    ctx.size = path.stat().st_size if path.exists() else 0
    scratch = None
    dest = Path(extract_to) if extract_to else None
    # The guard only cleans up a folder it made itself: a folder that already holds files is never extracted into, and never wiped.
    if dest is not None and dest.exists() and any(dest.iterdir()):
        ctx.add("extract-target-not-empty", "block", "The folder to extract into already holds files.")
        st.refused = True
        return bundle_report(path, ctx, st, [], [], None)
    kept, texts = [], []
    try:
        ctx.raw = path.read_bytes() if 0 < ctx.size <= b["maxZipBytes"] else b""
        ctx.detected = detect_type(ctx.raw) if ctx.raw else "empty"
        if ctx.size == 0:
            ctx.add("empty-file", "block", "The file is empty.")
        elif ctx.size > b["maxZipBytes"]:
            ctx.add("too-large", "block", f"The zip is larger than the {b['maxZipBytes'] // (1024 * 1024)} MB limit.")
        elif ctx.detected == "docx":
            ctx.add("not-a-zip", "block", "This is a Word document, not a zip of a BRD folder.")
        elif ctx.detected != "zip":
            ctx.add("not-a-zip", "block", f"The file is named .zip but its contents are {ctx.type_name(ctx.detected)}.")
        if ctx.blocked():
            return bundle_report(path, ctx, st, kept, texts, None)
        _OCR["budget"] = rules["limits"]["maxBundleOcrImages"]  # pictures read by OCR in this zip
        mode = av_scan.policy()
        if mode != "off":  # the whole zip is scanned once here and the extracted folder once at the end, not each file
            for f in av_scan.findings_for(av_scan.scan_path(path), mode):
                ctx.add(f["id"], f["severity"], f["message"])
                st.refused = st.refused or f["severity"] == "block"
            if ctx.blocked():
                return bundle_report(path, ctx, st, kept, texts, None)
        try:
            zf = zipfile.ZipFile(io.BytesIO(ctx.raw))
        except zipfile.BadZipFile:
            ctx.add("zip-invalid", "block", "The zip is damaged and could not be opened.")
            return bundle_report(path, ctx, st, kept, texts, None)
        ctx.raw = b""
        with zf:
            infos = [i for i in zf.infolist() if not i.is_dir()]
            total = sum(i.file_size for i in infos)
            if len(infos) > b["maxEntries"]:
                ctx.add("zip-bomb", "block", f"The zip holds {len(infos)} files, more than the {b['maxEntries']} allowed.")
            if total > b["maxTotalBytes"]:
                ctx.add("zip-bomb", "block", f"The zip expands to {total // (1024 * 1024)} MB, more than the {b['maxTotalBytes'] // (1024 * 1024)} MB allowed.")
            if total >= b["ratioMinBytes"] and total / max(1, ctx.size) > b["maxRatio"]:
                ctx.add("zip-bomb", "block", "The zip expands to far more data than its size suggests (possible zip bomb).")
            if ctx.blocked():
                return bundle_report(path, ctx, st, kept, texts, None)
            wanted, seen = [], {}
            for info in infos:
                try:
                    picked = classify(zf, info, b, st)
                except READ_ERRORS:
                    st.block(info.filename[:120], "zip-invalid", f'"{info.filename[:120]}" is damaged and could not be read.')
                    continue
                if not picked:
                    continue
                rel, ext = picked
                if info.compress_size and info.file_size >= b["ratioMinBytes"] and info.file_size / info.compress_size > b["maxRatio"]:
                    st.block(rel, "zip-bomb", f'"{rel}" expands to far more data than its size suggests (possible zip bomb).')
                    continue
                key = unicodedata.normalize("NFC", rel).casefold()
                if key in seen:
                    st.block(rel, "zip-collision", f'"{rel}" and "{seen[key]}" would be saved under the same name.')
                    continue
                seen[key] = rel
                wanted.append((info, rel, ext))
            if entries == "migration" and len(wanted) > MIGRATION_MAX_KEPT:
                ctx.add("zip-bomb", "block", f"The zip holds {len(wanted)} project files, more than the {MIGRATION_MAX_KEPT} Studio reads at once. Leave out build output and unrelated folders, then try again.")
                st.refused = True
            if st.refused:
                return bundle_report(path, ctx, st, kept, texts, None)
            wanted.sort(key=lambda w: natural_key(w[1]))
            if dest is None:
                scratch = tempfile.TemporaryDirectory(prefix="studio-bundle-")
            root = (dest or Path(scratch.name)).resolve()
            root.mkdir(parents=True, exist_ok=True)
            read_total = 0
            for order, (info, rel, ext) in enumerate(wanted, 1):
                target = (root / rel).resolve()
                if root not in target.parents:
                    st.block(rel, "zip-path", f'"{rel}" would be saved outside the folder.')
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                size, over = 0, None
                try:
                    with zf.open(info) as src, open(target, "xb") as out:
                        while chunk := src.read(CHUNK):
                            size += len(chunk)
                            read_total += len(chunk)
                            if size > b["maxEntryBytes"]:
                                over = "entry"
                                break
                            if read_total > b["maxTotalBytes"]:
                                over = "total"
                                break
                            out.write(chunk)
                except READ_ERRORS:
                    st.block(rel, "zip-invalid", f'"{rel}" is damaged and could not be read.')
                    continue
                if over == "total":
                    ctx.add("zip-bomb", "block", "The zip holds far more data than it declared (possible zip bomb).")
                    st.refused = True
                    break
                if over == "entry":
                    st.block(rel, "too-large", f'"{rel}" is larger than the {b["maxEntryBytes"] // (1024 * 1024)} MB limit.', size=size, kind=kind_of(ext))
                    continue
                # A project's files get the checks a loose Camunda 7 upload gets; a BRD's get the bundle-entry checks.
                report, entry_ctx = check_path(target, "migration" if entries == "migration" else ENTRY_KIND, rules, av=False)
                blocking = next((f for f in report["findings"] if f["severity"] == "block"), None)
                if blocking:
                    ctx.add("entry-blocked", "block", f'"{rel}": {blocking["message"]}')
                    st.refused = True
                st.entries.append({"path": rel, "size": size, "type": kind_of(ext), "verdict": report["verdict"], "findings": report["findings"], "order": order})
                kept.append(rel)
                if entries != "migration" and entry_ctx.text is not None and len(entry_ctx.text.split()) >= 5:
                    texts.append((ext, entry_ctx.text))
            if mode != "off" and kept and not st.refused:
                for f in av_scan.findings_for(av_scan.scan_path(root), mode):
                    if f["id"] != "av-unavailable":  # said once, for the zip itself
                        ctx.add(f["id"], f["severity"], f["message"])
                        st.refused = st.refused or f["severity"] == "block"
            return bundle_report(path, ctx, st, kept, texts, rules)
    except Exception:
        ctx.add("check-failed", "block", CRASH_MESSAGE)
        st.refused = True
        return bundle_report(path, ctx, st, kept, texts, None)
    finally:
        if scratch is not None:
            scratch.cleanup()
        if dest is not None and (st.refused or ctx.blocked()) and dest.exists():
            for child in dest.iterdir():
                shutil.rmtree(child, ignore_errors=True) if child.is_dir() else child.unlink(missing_ok=True)


def bundle_report(path, ctx, st: BundleState, kept, texts, judged) -> dict:
    """The answer for a bundle. `judged` is the rules when the entries were all read, so the bundle as a whole can be judged."""
    b = ctx.rules["bundle"]
    looks = None
    if judged is not None and not ctx.blocked():
        usable = [e for e in st.entries if e["verdict"] != "block"]
        if not kept:
            only_junk = st.ignored and not st.entries
            if st.profile == "migration":
                ctx.add("bundle-empty", "block", "The zip holds no Camunda 7 files Studio can use. It needs process models (BPMN), decision tables (DMN), forms, or the project's Java, XML, properties, YAML or JSON files" + (" (it only had build output or system files)." if only_junk else "."))
            else:
                ctx.add("bundle-empty", "block", "The zip holds no files Studio can use. It needs PDF, Word, Markdown, text or image files" + (" (it only had system files)." if only_junk else "."))
        elif st.profile == "migration":
            pass  # a project has no requirements wording to look for
        elif texts:
            looks = score_brd("\n\n".join(t for _, t in texts), ctx.rules["brd"])
            if looks["score"] < ctx.rules["brd"]["threshold"]:
                ctx.add("not-a-brd", "warn", "The documents in the zip do not look like requirements. Not found: " + ", ".join(looks["missing"][:6]) + ".")
        elif all(e["type"] == "image" for e in usable):
            ctx.add("bundle-images-only", "note", "The zip holds only images. They are read by the AI when the plan starts, so their contents cannot be checked here.")
    entries = sorted(st.entries, key=lambda e: natural_key(e["path"]))
    counts = {"documents": 0, "text": 0, "images": 0}
    ok_entries = [e for e in entries if "order" in e and e["verdict"] != "block"]
    for e in ok_entries:
        counts[COUNT_KEYS[e["type"]]] += 1
    firsts = {e["path"].split("/")[0].casefold() for e in ok_entries}
    top = ok_entries[0]["path"].split("/")[0] if ok_entries and len(firsts) == 1 and all("/" in e["path"] for e in ok_entries) else None
    generic = re.compile(b["genericFolderName"])
    plain = lambda s: bool(s) and not generic.fullmatch(s) and not gc._GENERIC_PROJECT_NAME_RE.fullmatch(s)  # noqa: E731
    title = next((h for ext, text in texts if ext in (".md", ".txt") and plain(h := first_heading(text))), None)
    entry_warns = [f for e in st.entries for f in e["findings"] if f["severity"] == "warn"]
    return {
        "verdict": verdict_of(ctx.findings + entry_warns),
        "looksLikeBrd": looks,
        "findings": ctx.findings,
        "file": {"name": Path(path).name, "ext": ".zip", "size": ctx.size, "detectedType": ctx.detected},
        "bundle": {
            "entries": entries, "ignored": st.ignored[:MAX_IGNORED_LISTED], "ignoredCount": len(st.ignored), "counts": counts, "keptCount": len(kept),
            "totalBytes": sum(e["size"] for e in ok_entries),
            "topFolder": top, "suggestedName": title or (top if plain(top) else None),
        },
    }


# ------------------------------------------------------------------ pictures: read the text in them (OCR), then search and clean it like any text
_OCR = {"ready": None, "budget": None}  # budget: pictures that may still be read in this run (a zip sets it; None = no limit)


def ocr_ready() -> bool:
    """True when Tesseract is installed and usable. Checked once per run."""
    if _OCR["ready"] is None:
        ok = False
        if getattr(gc, "OCR_SUPPORT", False):
            try:
                gc.pytesseract.get_tesseract_version()
                ok = True
            except Exception:
                ok = False
        _OCR["ready"] = ok
    return _OCR["ready"]


def ocr_lines(img, rules):
    """The text in a picture, by line: [{text, words: [(start, end, (left, top, right, bottom))]}], boxes in the picture's own pixels.
    A very large picture is read at a smaller size (limits.maxOcrSide) and the boxes are scaled back."""
    lim = rules["limits"]
    width, height = img.size
    work, scale = img.convert("RGB"), 1.0
    if max(width, height) > lim["maxOcrSide"]:
        scale = lim["maxOcrSide"] / max(width, height)
        work = work.resize((max(1, int(width * scale)), max(1, int(height * scale))))
    data = gc.pytesseract.image_to_data(work, output_type=gc.pytesseract.Output.DICT, timeout=lim["ocrTimeoutSeconds"])
    groups = {}
    for i, word in enumerate(data["text"]):
        if word.strip() and float(data["conf"][i]) >= 0:
            groups.setdefault((data["block_num"][i], data["par_num"][i], data["line_num"][i]), []).append(i)
    lines = []
    for key in sorted(groups):
        text, words = "", []
        for i in groups[key]:
            text += " " if text else ""
            start = len(text)
            text += data["text"][i].strip()
            left, top, w, h = data["left"][i], data["top"][i], data["width"][i], data["height"][i]
            words.append((start, len(text), (left / scale, top / scale, (left + w) / scale, (top + h) / scale)))
        lines.append({"text": text, "words": words})
    return lines


def image_text(ctx):
    """The text of a picture for the text checks (secrets, personal data, hidden instructions), or None with a note saying why it was not read."""
    if not ocr_ready():
        ctx.add("image-not-searched", "note", "This picture was not searched for secrets or personal data because text recognition (Tesseract) is not installed on this computer.")
        return None
    if _OCR["budget"] is not None:
        if _OCR["budget"] <= 0:
            ctx.add("image-not-searched", "note", "This picture was not searched for secrets or personal data: the zip holds more pictures than are read in one go.")
            return None
        _OCR["budget"] -= 1
    try:
        from PIL import Image

        text = "\n".join(line["text"] for line in ocr_lines(Image.open(io.BytesIO(ctx.raw)), ctx.rules))
    except Exception:
        ctx.add("image-not-searched", "warn", "The text in this picture could not be read, so it was not searched for secrets or personal data.")
        return None
    ctx.info["ocr"] = True
    return text


def redact_image(raw, rules, names, contact=True):
    """(picture bytes, changes): every secret or piece of personal data found in the picture's text is covered by a black box and the picture is
    saved again without its metadata (same format). Unchanged bytes when nothing was found. None when it cannot be cleaned or checked after cleaning
    (no text recognition, an animated picture, a failure): the caller then refuses the file, it never keeps one it believes is still sensitive."""
    if not ocr_ready():
        return None
    try:
        from PIL import Image, ImageDraw

        img = Image.open(io.BytesIO(raw))
        fmt = img.format
        if fmt not in ("PNG", "JPEG", "WEBP", "TIFF") or getattr(img, "n_frames", 1) > 1:
            return None
        img.load()
        lines = ocr_lines(img, rules)
        if fmt == "JPEG" or img.mode not in ("RGBA", "LA"):
            out = img.convert("RGB")
        else:
            out = img.convert("RGBA")
        draw, changes, pad = ImageDraw.Draw(out), [], 3
        for line in lines:
            for start, end, entry, replacement, value in all_spans(line["text"], rules, names, contact):
                boxes = [b for ws, we, b in line["words"] if ws < end and we > start]
                if not boxes:
                    continue
                draw.rectangle([min(b[0] for b in boxes) - pad, min(b[1] for b in boxes) - pad, max(b[2] for b in boxes) + pad, max(b[3] for b in boxes) + pad], fill="black")
                changes.append({"id": entry["id"], "kind": entry["kind"], "line": None, "masked": mask(value), "becomes": "covered by a black box"})
        if not changes:
            return raw, []
        buf = io.BytesIO()
        out.save(buf, format=fmt, **({"quality": 95} if fmt == "JPEG" else {}))
        cleaned = buf.getvalue()
        if any(all_spans(line["text"], rules, {}, contact) for line in ocr_lines(Image.open(io.BytesIO(cleaned)), rules)):
            return None  # something is still readable: not clean
        return cleaned, changes
    except Exception:
        return None


# ------------------------------------------------------------------ PDF and Word files
def redact_pdf(raw, rules, names, contact=True):
    """(PDF bytes, changes): each secret or piece of personal data in the text layer is removed from the file itself (not covered, removed) and a
    labelled example is written in its place. Unchanged bytes when nothing was found. None when it cannot be cleaned or something is still readable
    afterwards. Text inside a scanned page picture is not part of the text layer and is not searched."""
    try:
        doc = gc.pymupdf.open(stream=raw, filetype="pdf")
    except Exception:
        return None
    try:
        if doc.needs_pass or doc.is_encrypted:
            return None
        changes = []
        for page in doc:
            touched = False
            for start, end, entry, replacement, value in all_spans(page.get_text(), rules, names, contact):
                rects = page.search_for(value)
                if not rects:  # a value that runs over several lines is found line by line
                    for piece in (x.strip() for x in value.splitlines()):
                        rects += page.search_for(piece) if len(piece) >= 6 else []
                for rect in rects:
                    page.add_redact_annot(rect, text=replacement.split("\n")[0], fontsize=7, fill=(1, 1, 1), text_color=(0, 0, 0))
                    touched = True
                if rects:
                    changes.append({"id": entry["id"], "kind": entry["kind"], "line": None, "masked": mask(value), "becomes": replacement.split("\n")[0]})
            if touched:
                page.apply_redactions(images=0)
        if not changes:
            return raw, []
        doc.set_metadata({})
        cleaned = doc.tobytes(garbage=4, deflate=True)
    except Exception:
        return None
    finally:
        doc.close()
    try:
        check = gc.pymupdf.open(stream=cleaned, filetype="pdf")
        try:
            if all_spans("\n".join(page.get_text() for page in check), rules, {}, contact):
                return None
        finally:
            check.close()
    except Exception:
        return None
    return cleaned, changes


DOCX_TEXT_PARTS = re.compile(r"^word/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$")
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
MAX_DOCX_PART_BYTES = 50 * 1024 * 1024


def _docx_text_groups(root):
    """The text elements of each paragraph (runs and hyperlink runs), so a value that Word split over several runs is still found whole."""
    for paragraph in root.iter(f"{{{W_NS}}}p"):
        group = paragraph.xpath("./w:r/w:t | ./w:hyperlink/w:r/w:t", namespaces={"w": W_NS})
        if group:
            yield group


def _docx_rewrite_group(group, rules, names, contact, changes):
    texts = [t.text or "" for t in group]
    spans = all_spans("".join(texts), rules, names, contact)
    if not spans:
        return False
    starts = [sum(len(x) for x in texts[:k]) for k in range(len(texts))]
    for start, end, entry, replacement, value in reversed(spans):
        placed = False
        for k, text in enumerate(texts):
            lo, hi = starts[k], starts[k] + len(texts[k])
            if hi <= start or lo >= end:
                continue
            a, b = max(start, lo) - lo, min(end, hi) - lo
            texts[k] = text[:a] + ("" if placed else replacement) + text[b:]
            placed = True
        changes.append({"id": entry["id"], "kind": entry["kind"], "line": None, "masked": mask(value), "becomes": replacement.split("\n")[0]})
    for t, text in zip(group, texts):
        t.text = text
        t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    return True


def redact_docx(raw, rules, names, contact=True):
    """(Word bytes, changes): every secret and piece of personal data in the body, headers, footers, footnotes, comments and text boxes is replaced by
    a labelled example, and email addresses in link targets are too. Unchanged bytes when nothing was found. None when the file cannot be cleaned or
    something is still readable afterwards."""
    from lxml import etree

    mailto = re.compile(r"mailto:([^\"'?&]+)", re.I)
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as zin:
            infos = zin.infolist()
            if len(infos) > rules["limits"]["maxZipEntries"]:
                return None
            changes, parts = [], {}
            for info in infos:
                if info.is_dir():
                    continue
                if info.file_size > MAX_DOCX_PART_BYTES:
                    return None
                is_text = bool(DOCX_TEXT_PARTS.match(info.filename))
                is_rels = info.filename.endswith(".rels")
                if not (is_text or is_rels):
                    continue
                data = zin.read(info)
                if is_text:
                    root = etree.fromstring(data, etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False))
                    if any([_docx_rewrite_group(g, rules, names, contact, changes) for g in _docx_text_groups(root)]):
                        parts[info.filename] = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
                else:
                    text = data.decode("utf-8", "replace")
                    fixed = text
                    for m in mailto.finditer(text):
                        for start, end, entry, replacement, value in all_spans(m.group(1), rules, names, contact):
                            fixed = fixed.replace(value, replacement)
                            changes.append({"id": entry["id"], "kind": entry["kind"], "line": None, "masked": mask(value), "becomes": replacement})
                    if fixed != text:
                        parts[info.filename] = fixed.encode("utf-8")
            if not changes:
                return raw, []
            out = io.BytesIO()
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
                for info in infos:
                    if info.is_dir():
                        zout.writestr(info, b"")
                        continue
                    target = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                    target.compress_type = zipfile.ZIP_DEFLATED
                    target.external_attr = info.external_attr
                    zout.writestr(target, parts.get(info.filename, zin.read(info)))
        cleaned = out.getvalue()
        with zipfile.ZipFile(io.BytesIO(cleaned)) as check:
            for info in check.infolist():
                if DOCX_TEXT_PARTS.match(info.filename):
                    root = etree.fromstring(check.read(info), etree.XMLParser(resolve_entities=False, no_network=True))
                    if any(all_spans("".join(t.text or "" for t in g), rules, {}, contact) for g in _docx_text_groups(root)):
                        return None
                elif info.filename.endswith(".rels"):
                    if any(all_spans(m.group(1), rules, {}, contact) for m in mailto.finditer(check.read(info).decode("utf-8", "replace"))):
                        return None
        return cleaned, changes
    except Exception:
        return None


def redact_zip(path, out_path, rules):
    """Writes a copy of a zip (a Pega export) in which every secret in its text files is replaced by an example, and returns the list of what changed,
    each with the name of the file inside the zip. Entries that are not text (or are larger than the limit) are copied as they are; names, order and
    dates are kept. None when the zip cannot be read (damaged, encrypted, too many entries): the caller then refuses, it never assumes it is clean."""
    limits = rules["limits"]
    extensions = tuple(limits["secretZipTextExtensions"])
    code_exts = tuple(rules["personal"]["codeExts"])
    changes, names = [], {}
    try:
        with zipfile.ZipFile(path) as zin:
            infos = zin.infolist()
            if len(infos) > limits["secretZipMaxEntries"]:
                return None
            with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
                for info in infos:
                    target = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                    target.compress_type = zipfile.ZIP_DEFLATED
                    target.external_attr = info.external_attr
                    if info.is_dir():
                        zout.writestr(target, b"")
                        continue
                    text_like = info.filename.lower().endswith(extensions) and info.file_size <= limits["secretZipMaxTextBytes"]
                    raw = zin.read(info) if text_like else None
                    text = decode_text(raw) if raw is not None else None
                    if text is None:
                        with zin.open(info) as src, zout.open(target, "w", force_zip64=True) as dst:
                            shutil.copyfileobj(src, dst)
                        continue
                    cleaned, found = redact_text(text, rules, names=names, contact=not info.filename.lower().endswith(code_exts))
                    changes.extend({**c, "file": info.filename} for c in found)
                    zout.writestr(target, cleaned.encode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8") if found else raw)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, OSError, ValueError):
        return None
    return changes[:limits["maxSecretChanges"]]


def redact_file(path, out_path, rules):
    """Writes a cleaned copy of a file (same format) in which every secret is replaced by an example and every piece of personal data (card, IBAN,
    social security, Aadhaar and PAN numbers, emails, phone numbers) by a labelled example, and returns the list of what changed. Works for plain text,
    a zip (a Pega export), a PDF, a Word file and a picture (found by text recognition, covered by a black box). None when the file cannot be
    cleaned, or something is still readable after cleaning: the caller then refuses it."""
    path = Path(path)
    if zipfile.is_zipfile(path) and path.suffix.lower() == ".zip":
        return redact_zip(path, out_path, rules)
    raw = path.read_bytes()
    kind = detect_type(raw)
    limits = rules["limits"]
    if kind not in limits["redactableTypes"]:
        return None
    contact = path.suffix.lower() not in rules["personal"]["codeExts"]
    names = {}
    if kind == "text":
        text = decode_text(raw)
        if text is None:
            return None
        cleaned, changes = redact_text(text, rules, names=names, contact=contact)
        Path(out_path).write_bytes(cleaned.encode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8"))
        return changes[:limits["maxSecretChanges"]]
    done = redact_pdf(raw, rules, names, contact) if kind == "pdf" else redact_docx(raw, rules, names, contact) if kind == "docx" else redact_image(raw, rules, names, contact)
    if done is None:
        return None
    Path(out_path).write_bytes(done[0])
    return done[1][:limits["maxSecretChanges"]]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Check one uploaded file for safety, sensitive data and relevance.")
    ap.add_argument("--file", required=True)
    ap.add_argument("--kind", choices=KINDS + (BUNDLE_KIND,))
    ap.add_argument("--av-scan", action="store_true", help="only scan this file with the antivirus on this computer and print the findings (no other check is run)")
    ap.add_argument("--redact-to", help="write a copy of this plain text file with every secret replaced by an example, and print what changed (no check is run)")
    ap.add_argument("--extract-to", help="bundle only: leave the kept, checked files in this new folder (nothing is left when anything blocks)")
    ap.add_argument("--limits-json", help="bundle only: a JSON object replacing some of the bundle limits in guard_rules.json")
    ap.add_argument("--entries", choices=ENTRY_PROFILES, default="requirements", help="bundle only: the zip holds a BRD folder (requirements) or a Camunda 7 project (migration)")
    args = ap.parse_args(argv)
    if args.av_scan:
        findings = av_scan.findings_for(av_scan.scan_path(args.file))
        print(json.dumps({"verdict": verdict_of(findings), "findings": findings}))
        return 0
    if args.redact_to:
        changes = redact_file(args.file, args.redact_to, load_rules())
        print(json.dumps({"redacted": changes is not None, "changes": changes or []}))
        return 0
    if args.kind is None:
        ap.error("--kind is required unless --redact-to or --av-scan is given")
    if args.kind != BUNDLE_KIND:
        if args.extract_to or args.limits_json or args.entries != "requirements":
            ap.error("--extract-to, --limits-json and --entries are only for --kind bundle")
        print(json.dumps(check_file(Path(args.file), args.kind)))
        return 0
    rules = load_rules()
    if args.limits_json:
        try:
            overrides = json.loads(args.limits_json)
            if not isinstance(overrides, dict):
                raise ValueError("the limits must be a JSON object")
            rules = apply_limits(rules, overrides)
        except ValueError as error:
            ap.error(str(error))
    print(json.dumps(check_bundle(Path(args.file), rules, extract_to=args.extract_to, entries=args.entries)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
