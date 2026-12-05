"""Turn a Word (.docx) file into Markdown text on stdout, for a coding agent that cannot open Word files.

    python .claude/skills/orkest-core/scripts/docx_to_markdown.py <file.docx>

Headings, paragraphs, lists and tables are kept in reading order; images and styling are dropped. Only text is
read: nothing in the file is run. Exit code 1 with a plain sentence on stderr when the file cannot be read.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from docx_chunks import html_chunks, html_to_markdown  # noqa: E402


def _cell(text: str) -> str:
    return " ".join(text.split()).replace("|", "\\|")


def convert(path: Path) -> str:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(str(path))
    out: list[str] = []
    # Embedded HTML parts (Pega's application document keeps its content there), in the order the body places them.
    chunks = iter(html_chunks(path))
    for child in doc.element.body.iterchildren():
        # A comment or processing instruction in the body has no tag name; it holds no text.
        if not isinstance(child.tag, str):
            continue
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "altChunk":
            html = next(chunks, None)
            if html:
                out.append(html_to_markdown(html))
                out.append("")
        elif tag == "p":
            p = Paragraph(child, doc)
            text = p.text.strip()
            if not text:
                continue
            style = (p.style.name if p.style is not None else "") or ""
            if style.lower().startswith("heading"):
                digits = "".join(c for c in style if c.isdigit())
                out.append(f"{'#' * min(int(digits or 1), 6)} {text}")
            elif style.lower() == "title":
                out.append(f"# {text}")
            elif "list" in style.lower():
                out.append(f"- {text}")
            else:
                out.append(text)
            out.append("")
        elif tag == "tbl":
            rows = [[_cell(c.text) for c in r.cells] for r in Table(child, doc).rows]
            if not rows:
                continue
            width = max(len(r) for r in rows)
            rows = [r + [""] * (width - len(r)) for r in rows]
            out.append("| " + " | ".join(rows[0]) + " |")
            out.append("|" + "---|" * width)
            out.extend("| " + " | ".join(r) + " |" for r in rows[1:])
            out.append("")
    return "\n".join(out).strip() + "\n"


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: docx_to_markdown.py <file.docx>", file=sys.stderr)
        return 2
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stdout.write(convert(Path(sys.argv[1])))
        return 0
    except ImportError:
        print("Reading Word files needs python-docx. Run `npm run setup` in apps/studio, or `uv pip install -r .claude/skills/orkest-core/scripts/requirements.txt`.", file=sys.stderr)
        return 1
    except Exception:
        print("This Word file could not be read. Save it again as .docx, or as PDF, and upload that.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
