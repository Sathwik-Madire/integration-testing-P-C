"""The text a Word (.docx) file keeps in embedded HTML parts ("alt chunks").

Some tools build a Word file by putting the real content in HTML parts inside it and leaving the main body almost empty. Pega's "Application document"
export does this. Word shows the text, but a reader that only looks at the body (python-docx) finds none. This module reads those parts, in document
order, as plain data: nothing is opened, run or fetched, and a part that is too large or cannot be read is skipped.

    chunks_in_order(path)  -> list of (kind, value): ("p", paragraph text) is not used here; only ("html", html text) in the order the body places them
    html_to_markdown(html) -> readable Markdown (tables stay tables)
"""
import posixpath
import re
import zipfile

MAX_PART_BYTES = 8 * 1024 * 1024


def _rels(zf: zipfile.ZipFile) -> dict:
    """Relationship id -> part name, for the main document."""
    try:
        text = zf.read("word/_rels/document.xml.rels").decode("utf-8", "replace")
    except KeyError:
        return {}
    out = {}
    for rel in re.findall(r"<Relationship\b[^>]*>", text):
        attrs = dict(re.findall(r'(\w+)\s*=\s*"([^"]*)"', rel))
        if attrs.get("TargetMode") == "External" or "Id" not in attrs or "Target" not in attrs:
            continue
        target = attrs["Target"]
        out[attrs["Id"]] = posixpath.normpath(posixpath.join("word", target)) if not target.startswith("/") else target.lstrip("/")
    return out


def html_chunks(path) -> list:
    """The HTML text of every alt chunk the body places, in the order it places them. Empty for a file with none."""
    try:
        with zipfile.ZipFile(str(path)) as zf:
            body = zf.read("word/document.xml").decode("utf-8", "replace")
            rels = _rels(zf)
            out = []
            for rid in re.findall(r"<w:altChunk\b[^>]*\br:id=\"([^\"]+)\"", body):
                part = rels.get(rid)
                if not part or part not in zf.namelist():
                    continue
                info = zf.getinfo(part)
                if info.file_size > MAX_PART_BYTES:
                    continue
                out.append(zf.read(part).decode("utf-8", "replace"))
            return out
    except (zipfile.BadZipFile, KeyError, OSError):
        return []


def html_to_markdown(html: str) -> str:
    """Readable Markdown from an HTML part. Styles, scripts and images are dropped; links keep only their text."""
    html = re.sub(r"(?is)<(style|script)\b.*?</\1>", " ", html)
    try:
        import html2text

        conv = html2text.HTML2Text()
        conv.body_width = 0
        conv.ignore_images = True
        conv.ignore_links = True
        conv.ignore_emphasis = False
        text = conv.handle(html)
    except ImportError:
        text = re.sub(r"<[^>]+>", " ", html)
    return re.sub(r"\n{3,}", "\n\n", text).strip()
