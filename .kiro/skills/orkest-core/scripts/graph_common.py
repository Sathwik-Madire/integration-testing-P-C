"""
graph_common.py  --  Engine-neutral helpers for requirements-graph tooling.

Parsing (PDF / DOCX / DOC / images / text), SHA-256 provenance, source references,
staleness detection, duplicate/corroboration merging, node renumbering and JSON-schema
validation. Nothing here knows about a workflow engine or a business domain.

Shared by .claude/skills/{camunda,camunda7,kogito,temporal}-e2e-pipeline/scripts/graph_*.py.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sys
import unicodedata
from pathlib import Path

try:
    import pymupdf
    PDF_SUPPORT = True
except ImportError:
    PDF_SUPPORT = False
try:
    from docx import Document as DocxDocument
    DOCX_SUPPORT = True
except ImportError:
    DOCX_SUPPORT = False
try:
    from PIL import Image
    import pytesseract
    import shutil as _shutil
    _default_tesseract = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
    if not _shutil.which("tesseract") and os.path.exists(_default_tesseract):
        pytesseract.pytesseract.tesseract_cmd = _default_tesseract
    OCR_SUPPORT = True
except ImportError:
    OCR_SUPPORT = False
try:
    import jsonschema
    SCHEMA_VALIDATION = True
except ImportError:
    SCHEMA_VALIDATION = False
# scikit-learn takes about two seconds to import and only similarity() needs it, so it is imported there, on first use; every other tool
# that imports this module (the upload checker runs once per file) starts without it.
import importlib.util
SKLEARN_AVAILABLE = importlib.util.find_spec("sklearn") is not None

# The repository root: STUDIO_REPO_ROOT when set (Studio passes the same variable), else two folders above this file.
REPO_ROOT = Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve()


def _data_folder(env_name: str, key: str, fallback: str) -> Path:
    """A data folder from the environment, else configuration/paths.json (shared with Studio's config.ts), else the fallback; always absolute."""
    chosen = os.environ.get(env_name)
    if not chosen:
        try:
            chosen = json.loads((REPO_ROOT / "configuration" / "paths.json").read_text(encoding="utf-8")).get(key)
        except (OSError, ValueError):
            chosen = None
    folder = Path(chosen or fallback)
    return (folder if folder.is_absolute() else REPO_ROOT / folder).resolve()


# Generated applications live here; the folder is git-ignored as a whole. Absolute, so the tools work from any current folder.
PROJECTS_DIR = _data_folder("PROJECTS_DIR", "projectsDir", "projects")
# Uploaded requirements and, per project, the copy of the organization's library Studio makes for a run (BRD/<slug>/organization/).
BRD_DIR = _data_folder("BRD_DIR", "brdDir", "BRD")
# Longest project slug. Must equal the cut-off in slugify() of .claude/skills/orkest-core/scripts/generation-state/engine.js.
SLUG_MAX_LENGTH = 48

SUPPORTED_EXTS = {".pdf", ".docx", ".doc", ".md", ".txt", ".png", ".jpg", ".jpeg", ".jfif", ".webp", ".tiff"}

_GENERIC_PROJECT_NAME_RE = re.compile(
    r"^(?:workflow|project|application|app)(?:[-_ ]*(?:v)?\d+)?$", re.IGNORECASE
)


# ---------------------------------------------------------------- the person's connector choices (written by Studio, signed)
CHOICES_SUFFIX = "-connector-choices.json"


def studio_folder() -> Path:
    """Studio's own folder (settings, the signing key): next to STUDIO_SETTINGS_FILE when set, else ~/.orkest-studio. The same rule as Studio's settings.ts."""
    settings = os.environ.get("STUDIO_SETTINGS_FILE")
    return Path(settings).expanduser().resolve().parent if settings else Path.home() / ".orkest-studio"


def canonical(value) -> str:
    """The text a signature is made over: sorted keys, no spaces, ASCII only. Studio writes the same text (connector-choices.ts)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def choices_path_for(req_graph: str | Path) -> Path:
    """projects/<slug>/requirements/<slug>-connector-choices.json, beside the requirements graph."""
    p = Path(req_graph)
    name = p.name[: -len("-req-graph.json")] if p.name.endswith("-req-graph.json") else p.stem
    return p.with_name(name + CHOICES_SUFFIX)


# The engine's connector profile (the `connectorProfile` field of ENGINES in .claude/skills/orkest-core/scripts/generation-state/engine.js; test_connector_profile.py keeps them equal):
# which family of integration options the engine offers. Only 'camunda8' has connector bindings, element templates and a connector-matrix phase.
CONNECTOR_PROFILES = {"camunda": "camunda8", "pega-camunda8": "camunda8", "migration": "camunda8", "camunda7": "camunda7", "pega-camunda7": "camunda7", "kogito": "kogito", "temporal": "temporal"}


def _paths():
    import project_paths

    return project_paths


def connector_profile_for_slug(slug: str) -> str:
    """The connector profile of projects/<slug> (see connector_profile_for)."""
    return connector_profile_for(project_dir(slug) / _paths().REQUIREMENTS_DIR / f"{slug}-req-graph.json")


def connector_profile_for(req_graph: str | Path) -> str:
    """The connector profile of the project a requirements graph belongs to (projects/<slug>/requirements/...), read from its generation state;
    'camunda8' when there is no state (the original behaviour)."""
    state = Path(req_graph).resolve().parent.parent / _paths().STATE_DIR / "generation-state.json"
    try:
        engine = json.loads(state.read_text(encoding="utf-8")).get("engine")
    except (OSError, ValueError, AttributeError):
        return "camunda8"
    return CONNECTOR_PROFILES.get(engine, "camunda8")


def load_connector_choices(path: Path, key_file: Path | None = None) -> tuple[dict | None, str]:
    """(choices, status). status: 'absent' (Studio asked nothing), 'ok' (written by Studio), 'unverified' (Studio's key is not here, so the
    file cannot be checked), 'forged' (the signature does not match), 'unreadable'. Only an 'ok' file is the person's choice."""
    if not path.is_file():
        return None, "absent"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "unreadable"
    if not isinstance(data, dict) or not isinstance(data.get("choices"), dict) or not isinstance(data.get("signature"), str):
        return None, "forged"
    key_path = key_file if key_file is not None else studio_folder() / "choice-key"
    try:
        key = bytes.fromhex(key_path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None, "unverified"
    body = {k: v for k, v in data.items() if k != "signature"}
    expected = hmac.new(key, canonical(body).encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, data["signature"]):
        return None, "forged"
    return data, "ok"


def chosen_option(entry) -> str:
    """The option id a recorded choice picked. Studio writes {decision: "user", source: "engine", templateId: <option id>} for a pick of an engine's own option,
    {decision: "agent"} when the person left the step to the agent and {decision: "skip"} for an alternative not chosen. Any other record gives its `decision`."""
    if not isinstance(entry, dict):
        return ""
    if entry.get("decision") == "user" and entry.get("source") == "engine":
        return str(entry.get("templateId") or "")
    return str(entry.get("decision") or "")


def choices_pending(req_graph, profile, key_file=None) -> int:
    """The read of Studio's signed choices for an engine without a connector matrix (camunda7, kogito, temporal profile of configuration/connector-options.json):
    prints one line per step node (USER <option>, AGENT, SKIP, FOREIGN) and returns 1 when the file cannot be trusted or the person still has to choose."""
    import connector_options as co

    graph = load_json(req_graph, "req-graph")
    nodes = [n["id"] for n in graph.get("nodes", []) if n.get("type") == co.node_type(profile)]
    options = co.option_ids(profile)
    data, status = load_connector_choices(choices_path_for(req_graph), key_file)
    if status in ("forged", "unverified", "unreadable"):
        print(f"CHOICES-INVALID: the connector choices file is {status}; only Studio may write it. Do not edit it. Tell the person to choose again in Studio.")
        return 1
    if status == "absent":
        print(f"NO-CHOICES: Studio recorded none; bind {len(nodes)} step(s) by the {profile} skill's rules.")
        return 0
    choices = data["choices"]
    bad = [n for n, e in choices.items() if not isinstance(e, dict)]
    foreign = [(n, chosen_option(e)) for n, e in choices.items() if isinstance(e, dict) and chosen_option(e) not in ("agent", "skip", *options)]
    if bad or foreign:
        print("CHOICES-INVALID: the connector choices file holds " + "; ".join([f"an unreadable entry for {n}" for n in bad] + [f"{n}: {d!r}, which is not one of {profile}'s options ({', '.join(options)})" for n, d in foreign])
              + ". Do not edit it. Tell the person to choose again in Studio.")
        return 1
    for n in nodes:
        entry = choices.get(n)
        if entry is None:
            continue
        decision = chosen_option(entry)
        if decision == "agent":
            print(f"AGENT {n} (choose only among the {profile} options and write why)")
        elif decision == "skip":
            print(f"SKIP {n}")
        elif decision in options:
            print(f"USER {n} {decision}")
    awaiting = [n for n in nodes if n not in choices]
    if data.get("required") and awaiting:
        print(f"AWAITING-CHOICE: the person has not chosen for {len(awaiting)} step(s). Stop and tell them to choose in Studio, then continue when they say so:")
        for n in awaiting:
            print(f"  - {n}")
        return 1
    print(f"CHOICES-READ: {len(nodes)} step(s).")
    return 0


def check_recorded_choices(req_graph, profile, bound, key_file=None) -> list[str]:
    """Error messages (empty when fine) for an engine's bindings against Studio's signed choices. `bound` maps a step node id to the binding kinds
    (`mechanism` in configuration/connector-options.json) bound for it. The person's choice must be bound as its mechanism; `agent` accepts any kind the
    profile binds; `skip` binds nothing; an id that is not an option of the profile (another engine's connector) is refused; when Studio asked for a choice
    (`required`) every step of the profile must have one. No file means nothing to enforce."""
    import connector_options as co

    data, status = load_connector_choices(choices_path_for(req_graph), key_file)
    if status == "absent":
        return []
    if status != "ok":
        return [f"The connector choices file is {status}: only Studio may write it, so it cannot be trusted"]
    mech, kinds = co.mechanisms(profile), co.binding_kinds(profile)
    errors = []
    if data.get("required"):
        steps = [n["id"] for n in load_json(req_graph, "req-graph").get("nodes", []) if n.get("type") == co.node_type(profile)]
        errors += [f"{n}: the person has not chosen for this step in Studio yet" for n in steps if n not in data["choices"]]
    for node, entry in data["choices"].items():
        if not isinstance(entry, dict):
            errors.append(f"{node}: the connector choices file holds an unreadable entry for this step; only Studio may write it")
            continue
        decision, found = chosen_option(entry), bound.get(node, [])
        if decision == "skip":
            why = "chose another option for this decision step, so nothing may be bound for this alternative" if entry.get("alternativeTo") else "chose in Studio not to build this step, so nothing may be bound for it"
            errors += [f"{node}: the person {why} (found {f})" for f in found]
        elif decision == "agent":
            errors += [f"{node}: bound as {f}, which is not a {profile} binding kind" for f in found if f not in kinds]
            if not found:
                errors.append(f"{node}: the person left this step to the agent, but nothing is bound for it")
        elif decision in mech:
            if mech[decision] not in found:
                errors.append(f"{node}: the person chose {decision} ({mech[decision]}) in Studio, but the binding is {', '.join(found) or 'missing'}")
        else:
            errors.append(f"{node}: the recorded choice {decision!r} is not one of the {profile} options ({', '.join(mech)}); a connector of another engine is never used here")
    return errors


# ---------------------------------------------------------------- files & identity
def project_dir(slug: str) -> Path:
    """Directory of the generated project for a slug: projects/<slug>."""
    return PROJECTS_DIR / slug


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def atomic_write(path: Path, content: str) -> None:
    tmp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def load_json(path, label: str = "file") -> dict:
    p = Path(path)
    if not p.exists():
        print(f"ERROR: {label} not found: {path}", file=sys.stderr)
        sys.exit(1)
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        print(f"ERROR: {label} is not valid JSON: {e}", file=sys.stderr)
        sys.exit(1)


def slugify_project_name(project_name: str) -> str:
    """Canonical project slug. Mirrors slugify() in generation-state/engine.js; test_slug_parity.py enforces it."""
    plain = "".join(c for c in unicodedata.normalize("NFKD", project_name) if not "̀" <= c <= "ͯ")
    slug = re.sub(r"[^a-z0-9]+", "-", plain.lower()).strip("-")[:SLUG_MAX_LENGTH].rstrip("-")
    if not slug:
        raise ValueError("The BRD project title does not contain a usable project name")
    return slug


def resolve_project_identity(project_name, requested_slug=None):
    """The canonical slug is always derived from the BRD project title, never from a folder name."""
    project_name = (project_name or "").strip()
    if not project_name:
        raise ValueError("--project-name is required and must be the project/application title read from BRD content")
    if _GENERIC_PROJECT_NAME_RE.fullmatch(project_name):
        raise ValueError(f"'{project_name}' is a generic folder/sequence name, not a BRD project title")
    canonical = slugify_project_name(project_name)
    if requested_slug and requested_slug != canonical:
        print(f"WARN: ignoring supplied slug '{requested_slug}'; using BRD-derived slug '{canonical}'.", file=sys.stderr)
    return project_name, canonical


def natural_path_key(path) -> list:
    """Sort key that puts page-2 before page-10, folder by folder, ignoring case. document_guard.natural_key gives the same order."""
    return [[(0, int(t), "") if t.isdigit() else (1, 0, t) for t in re.split(r"(\d+)", seg.casefold()) if t] for seg in Path(path).parts]


def _is_pega_graph(path: Path) -> bool:
    """The one JSON source accepted: the Pega application graph (structure checked in pega_graph.py). SUPPORTED_EXTS stays without .json."""
    import pega_graph

    return path.suffix.lower() == ".json" and pega_graph.is_pega_graph(path)


def collect_sources(sources_arg) -> list[Path]:
    paths, seen = [], set()
    for s in sources_arg:
        p = Path(s)
        if p.is_dir():
            found = []
            for ext in SUPPORTED_EXTS:
                for f in list(p.glob(f"*{ext}")) + list(p.glob(f"**/*{ext}")):
                    rp = f.resolve()
                    if rp not in seen:
                        seen.add(rp)
                        found.append(f)
            for f in list(p.glob("*.json")) + list(p.glob("**/*.json")):
                rp = f.resolve()
                if rp not in seen and _is_pega_graph(f):
                    seen.add(rp)
                    found.append(f)
            # A folder of page images reads in page order: page-2 before page-10, folder by folder.
            paths.extend(sorted(found, key=lambda f: natural_path_key(f.relative_to(p))))
        elif p.exists() and (p.suffix.lower() in SUPPORTED_EXTS or _is_pega_graph(p)):
            rp = p.resolve()
            if rp not in seen:
                seen.add(rp)
                paths.append(p)
        else:
            why = " (JSON is accepted only as a Pega application graph, and this file is not one)" if p.suffix.lower() == ".json" else ""
            print(f"  WARN: skipping {p}{why}")
    return paths


# ---------------------------------------------------------------- parsing
def _parse_pdf(path):
    if not PDF_SUPPORT:
        raise ImportError("pip install pymupdf")
    doc = pymupdf.open(str(path))
    pages, full_parts = [], []
    for pn, page in enumerate(doc, 1):
        pblocks, pparts = [], []
        for blk in page.get_text("blocks"):
            if blk[6] == 0 and blk[4].strip():
                pparts.append(blk[4].strip())
                pblocks.append({"text": blk[4].strip(), "bbox": [blk[0], blk[1], blk[2], blk[3]]})
        pages.append({"page": pn, "text": "\n".join(pparts), "blocks": pblocks})
        full_parts.append(f"[Page {pn}]\n" + "\n".join(pparts))
    doc.close()
    return "\n\n".join(full_parts), pages


def _parse_docx(path):
    if not DOCX_SUPPORT:
        raise ImportError("pip install python-docx")
    doc = DocxDocument(str(path))
    lines = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
    # Text kept in embedded HTML parts is part of the document too (Pega's application document keeps all of it there).
    from docx_chunks import html_chunks, html_to_markdown

    for html in html_chunks(path):
        lines.extend(ln.strip() for ln in html_to_markdown(html).splitlines() if ln.strip())
    full = "\n".join(lines)
    return full, [{"page": None, "text": full, "blocks": [{"text": t, "bbox": None} for t in lines]}]


def _parse_image(path):
    if not OCR_SUPPORT:
        raise ImportError("pip install Pillow pytesseract")
    img = Image.open(str(path))
    data = pytesseract.image_to_data(img, output_type=pytesseract.Output.DICT)
    lines, bboxes = {}, {}
    for i, text in enumerate(data["text"]):
        if text.strip():
            ln = data["line_num"][i]
            lines.setdefault(ln, []).append(text)
            x, y, w, h = data["left"][i], data["top"][i], data["width"][i], data["height"][i]
            bboxes.setdefault(ln, [x, y, x + w, y + h])
    blocks, parts = [], []
    for ln in sorted(lines):
        t = " ".join(lines[ln])
        parts.append(t)
        blocks.append({"text": t, "bbox": bboxes.get(ln)})
    full = "\n".join(parts)
    return full, [{"page": 1, "text": full, "blocks": blocks}]


def _parse_text(path):
    text = path.read_text(encoding="utf-8", errors="replace")
    return text, [{"page": None, "text": text, "blocks": [{"text": ln, "bbox": None} for ln in text.splitlines() if ln.strip()]}]


def _convert_legacy_doc(path: Path) -> Path:
    """Convert a legacy binary .doc to .docx via LibreOffice, falling back to antiword -> text."""
    import shutil, subprocess, tempfile
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if soffice:
        out_dir = Path(tempfile.mkdtemp(prefix="doc2graph_"))
        subprocess.run([soffice, "--headless", "--convert-to", "docx", "--outdir", str(out_dir), str(path)],
                       check=True, capture_output=True, timeout=120)
        converted = out_dir / (path.stem + ".docx")
        if converted.exists():
            return converted
        raise RuntimeError(f"LibreOffice conversion did not produce output for {path}")
    antiword = shutil.which("antiword")
    if antiword:
        result = subprocess.run([antiword, str(path)], capture_output=True, timeout=60)
        if result.returncode == 0:
            tmp = Path(tempfile.mkdtemp(prefix="doc2graph_")) / (path.stem + ".txt")
            tmp.write_bytes(result.stdout)
            return tmp
    raise RuntimeError(f"Cannot parse legacy .doc file {path}: neither LibreOffice (soffice) nor antiword is installed.")


def parse_source(path: Path):
    """Return (full_text, pages). Each page is {page, text, blocks:[{text, bbox}]}."""
    ext = path.suffix.lower()
    if ext == ".pdf":
        return _parse_pdf(path)
    if ext == ".docx":
        return _parse_docx(path)
    if ext == ".doc":
        converted = _convert_legacy_doc(path)
        return _parse_docx(converted) if converted.suffix.lower() == ".docx" else _parse_text(converted)
    if ext in (".png", ".jpg", ".jpeg", ".jfif", ".webp", ".tiff"):
        return _parse_image(path)
    if ext in (".md", ".txt"):
        return _parse_text(path)
    if ext == ".json":
        import pega_graph

        if pega_graph.is_pega_graph(path):
            return pega_graph.render_pega_graph(path)
        raise ValueError("Unsupported source type: .json (JSON is accepted only as a Pega application graph, and this file is not one)")
    raise ValueError(f"Unsupported source type: {ext}")


def find_bbox(fragment, pages):
    """Locate the first block containing the fragment prefix -> (page, line, bbox)."""
    if not fragment:
        return None, None, None
    needle = fragment.lower().strip()[:60]
    for pd in pages:
        for li, blk in enumerate(pd["blocks"]):
            if needle in blk.get("text", "").lower():
                return pd["page"], li + 1, blk.get("bbox")
    return None, None, None


def fragment_verified(fragment, full_text) -> bool:
    if not fragment:
        return False
    return re.sub(r"\s+", " ", fragment.strip().lower())[:200] in re.sub(r"\s+", " ", (full_text or "").lower())


PLACEHOLDER_MODEL, PLACEHOLDER_MODEL_VERSION = "claude-code", "current-session"


def apply_model_id(model, model_version, model_id):
    """The real model id (from --model-id) in place of the placeholder provenance; anything else is left as it is."""
    if not model_id:
        return model, model_version
    return (model_id if model == PLACEHOLDER_MODEL else model,
            model_id if model_version == PLACEHOLDER_MODEL_VERSION else model_version)


def _facts_digest(facts: Path) -> str | None:
    """The hash of the facts beside a Pega graph, or None when there are none to count. It hashes what the facts say, not how the file is written, so
    adding a fact and removing it again (or a tool that lays the file out differently) brings the graph back to the hash it was extracted with.
    A file left with an empty list, as removing the last fact does, counts as no file; an unreadable one is hashed as it is, never taken for nothing."""
    if not facts.is_file():
        return None
    try:
        data = json.loads(facts.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return sha256_file(facts)
    if isinstance(data, dict) and data.get("facts") == []:
        return None
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode("ascii")).hexdigest()


def source_sha256(path: Path) -> str:
    """Hash of a requirements source as the staleness check sees it. A file is its own sha256. A Pega application graph also counts the facts file
    beside it (pega-operational-facts.json: SLA, routing and timer facts a person, document or screenshot supplied), so adding or editing a fact after
    extraction makes Stage 1 stale. A graph with no facts hashes exactly as before."""
    path = Path(path)
    digest = sha256_file(path)
    if path.suffix.lower() == ".json" and _is_pega_graph(path):
        facts = _facts_digest(path.with_name("pega-operational-facts.json"))
        if facts is not None:
            return hashlib.sha256((digest + ":" + facts).encode("ascii")).hexdigest()
    return digest


def make_source_ref(sid, fragment, conf, model, model_version, prompt_version, page=None, line=None, bbox=None):
    return {"ref": sid, "page": page, "line": line, "bbox": bbox, "fragment": fragment or "",
            "confidence": round(max(0.0, min(1.0, conf)), 4), "extractionModel": model,
            "extractionModelVersion": model_version, "promptVersion": prompt_version}


# ---------------------------------------------------------------- staleness
def check_staleness(graph: dict) -> list[str]:
    """Re-hash every source in graph.meta.sources[]. Empty list means fresh."""
    problems = []
    for src in graph.get("meta", {}).get("sources", []):
        file_path = Path(src.get("file", ""))
        if not file_path.exists():
            problems.append(f"MISSING  {file_path}")
            continue
        actual = source_sha256(file_path)
        if actual != src.get("sha256", ""):
            problems.append(f"CHANGED  {file_path}  (stored={src.get('sha256', '')[:12]}... actual={actual[:12]}...)")
    return problems


# ---------------------------------------------------------------- merge
DUP_THRESHOLD = 0.85
CORROBORATE_THRESHOLD = 0.55


def _node_text(n: dict) -> str:
    return " ".join([n.get("label", ""), n.get("summary", ""), n.get("text", ""),
                     " ".join(n.get("sourceTerms", [])), n.get("targetSystem", "")]).strip().lower()


def similarity(a: dict, b: dict) -> float:
    """TF-IDF char n-gram cosine when scikit-learn is present, word Jaccard otherwise."""
    ta, tb = _node_text(a), _node_text(b)
    if not ta or not tb:
        return 0.0
    if SKLEARN_AVAILABLE:
        try:
            from sklearn.feature_extraction.text import TfidfVectorizer
            from sklearn.metrics.pairwise import cosine_similarity
            tfidf = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5)).fit_transform([ta, tb])
            return float(cosine_similarity(tfidf[0], tfidf[1])[0][0])
        except (ValueError, ImportError):
            pass
    wa, wb = set(re.findall(r"\w+", ta)), set(re.findall(r"\w+", tb))
    return len(wa & wb) / len(wa | wb) if wa and wb else 0.0


def merge_nodes_and_edges(nodes, edges, skip_types=("open-question",), ref_fields=("actors", "relatedNodes")):
    """Collapse near-duplicate nodes of the same type, rewrite every reference to the survivor,
    and annotate corroborating pairs. Similarity can show duplication or corroboration but never
    contradiction: conflicts must come from the extractor as explicit open questions."""
    nodes, edges = list(nodes), list(edges)
    discarded, extra_edges = set(), []

    def rewrite(old, new):
        nonlocal edges
        edges = [{"from": new if e["from"] == old else e["from"], "to": new if e["to"] == old else e["to"], "rel": e["rel"]}
                 for e in edges]
        edges = [e for e in edges if e["from"] != e["to"]]
        for node in nodes:
            for field in ref_fields:
                if field in node:
                    swapped = [new if v == old else v for v in node[field]]
                    node[field] = list(dict.fromkeys(v for v in swapped if v != node.get("id")))

    by_type: dict[str, list] = {}
    for n in nodes:
        by_type.setdefault(n.get("type", "?"), []).append(n)
    for ntype, grp in by_type.items():
        if ntype in skip_types:
            continue
        for i, a in enumerate(grp):
            if a["id"] in discarded:
                continue
            for j, b in enumerate(grp):
                if i >= j or b["id"] in discarded or a["id"] in discarded:
                    continue
                score = similarity(a, b)
                if score >= DUP_THRESHOLD:
                    ca = max((s.get("confidence", 0) for s in a.get("sources", [])), default=0)
                    cb = max((s.get("confidence", 0) for s in b.get("sources", [])), default=0)
                    keep, drop = (a, b) if (ca >= cb or (ca == cb and a["id"] <= b["id"])) else (b, a)
                    keep.setdefault("sources", []).extend(drop.get("sources", []))
                    keep["relationship"] = "duplicate"
                    rewrite(drop["id"], keep["id"])
                    discarded.add(drop["id"])
                elif score >= CORROBORATE_THRESHOLD and "relationship" in a and "relationship" in b:
                    for nd in (a, b):
                        nd["relationship"] = "corroborating"
                        nd.setdefault("relatedNodes", [])
                    if b["id"] not in a["relatedNodes"]:
                        a["relatedNodes"].append(b["id"])
                    if a["id"] not in b["relatedNodes"]:
                        b["relatedNodes"].append(a["id"])
                    extra_edges += [{"from": a["id"], "to": b["id"], "rel": "corroborates"},
                                    {"from": b["id"], "to": a["id"], "rel": "corroborates"}]
    merged = [n for n in nodes if n["id"] not in discarded]
    seen, final = set(), []
    for e in edges + extra_edges:
        k = (e["from"], e["to"], e["rel"])
        if k not in seen and e["from"] != e["to"]:
            seen.add(k)
            final.append(e)
    return merged, final


# ---------------------------------------------------------------- renumber & validate
def renumber_nodes(nodes, prefixes: dict, ref_fields=("actors", "relatedNodes")):
    """Assign dense per-type ids (A1.., R1.., ...) and rewrite id references. Returns (nodes, idmap)."""
    counts, idmap = {}, {}
    for n in nodes:
        t = n.get("type", "?")
        counts[t] = counts.get(t, 0) + 1
        idmap[n["id"]] = f"{prefixes.get(t, 'X')}{counts[t]}"
    out = []
    for n in nodes:
        nd = dict(n)
        nd["id"] = idmap[n["id"]]
        for field in ref_fields:
            if field in nd:
                nd[field] = [idmap.get(r, r) for r in nd[field]]
        out.append(nd)
    seq = 1
    for n in out:
        if n.get("type") == "step":
            n["seq"] = seq
            seq += 1
    return out, idmap


def remap_edges(edges, idmap):
    seen, out = set(), []
    for e in edges:
        f, t = idmap.get(e["from"], e["from"]), idmap.get(e["to"], e["to"])
        k = (f, t, e["rel"])
        if k not in seen and f != t:
            seen.add(k)
            out.append({"from": f, "to": t, "rel": e["rel"]})
    return out


_MESSAGE_LIMIT = 160


def _reasons(error):
    """
    The specific problems inside a schema error. A oneOf/anyOf mismatch carries every branch that failed, and its own
    message is the whole document; only the branch the instance was aiming for (by its `type`) is worth reporting.
    """
    if not error.context:
        yield error
        return
    branches: dict = {}
    for sub in error.context:
        branches.setdefault(sub.schema_path[0], []).append(sub)
    aimed = [
        subs for subs in branches.values()
        if not any(s.validator in ("enum", "const") and list(s.relative_path)[-1:] == ["type"] for s in subs)
    ]
    # The branch the document got furthest into is the one it was meant to match; ties go to the fewest problems.
    closest = min(aimed or list(branches.values()), key=lambda subs: (-max(len(s.absolute_path) for s in subs), len(subs)))
    for sub in closest:
        yield from _reasons(sub)


def _location(path) -> str:
    return "".join(f"[{p}]" if isinstance(p, int) else f".{p}" for p in path).lstrip(".") or "(root)"


def validate_schema(data, schema_path: Path) -> list[str]:
    """Readable schema violations, one line each. Repeats of one problem are counted, and long messages are cut."""
    # A missing validator or schema is a failure, never a pass: nothing was checked.
    if not SCHEMA_VALIDATION:
        return ["the jsonschema package is missing, so nothing was validated: install .claude/skills/orkest-core/scripts/requirements.txt"]
    if not schema_path.exists():
        return [f"the schema file {schema_path} is missing, so nothing was validated"]
    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        found: dict[tuple[str, str], list[str]] = {}
        for error in jsonschema.Draft7Validator(schema).iter_errors(data):
            for reason in _reasons(error):
                message = reason.message if len(reason.message) <= _MESSAGE_LIMIT else reason.message[: _MESSAGE_LIMIT - 3] + "..."
                kind = re.sub(r"\[\d+\]", "[]", _location(reason.absolute_path))
                found.setdefault((kind, message), []).append(_location(reason.absolute_path))
        return [
            f"{where[0]}: {message}" + (f" (and {len(where) - 1} more like it)" if len(where) > 1 else "")
            for (_, message), where in sorted(found.items())
        ]
    except Exception as ex:  # noqa: BLE001
        return [str(ex)]


# ---------------------------------------------------------------- Stage 8 phases and report names
# Stage 8 runs in two phases around the security review: `code` (the code is complete and passes the static gates) and
# `tests` (the tests were actually executed). Each phase has its own report file.
PHASE_CODE = "code"
PHASE_TESTS = "tests"
PHASES = (PHASE_CODE, PHASE_TESTS, "all")


DB_SKIP_MESSAGE = ("The requirements say the system keeps data, but the database stages were skipped: ask the person; a skip needs their decision")


def database_stages_skipped(graph, project):
    """A plain message when the requirements graph says the system keeps data (capabilityFlags has.persistence, read from the graph itself, never from
    the bindings overrides) but the project's generation state has db-design or db-implementation skipped; else None (no state file, flag false, not skipped)."""
    if not isinstance(graph, dict) or not (graph.get("capabilityFlags") or {}).get("has.persistence"):
        return None
    try:
        state = json.loads((Path(project) / _paths().STATE_DIR / "generation-state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    stages = state.get("stages") if isinstance(state, dict) else None
    if not isinstance(stages, dict):
        return None
    skipped = [s for s in ("db-design", "db-implementation") if isinstance(stages.get(s), dict) and stages[s].get("status") == "skipped"]
    return DB_SKIP_MESSAGE if skipped else None


def report_name(slug):
    return f"{slug}-graph-check-report.jsonl"


def tests_report_name(slug):
    return f"{slug}-graph-check-tests-report.jsonl"


def checks_sidecar(report_path):
    """`<slug>-graph-check-report.jsonl` keeps one row per finding (its contract); what ran and what was skipped goes beside it."""
    p = Path(report_path)
    return p.with_name(p.name[: -len(".jsonl")] + ".checks.json")


def phases_to_run(phase):
    """The report files a run writes: `all` is the complete check in one report (the code phase's file), the way it always ran."""
    return (PHASE_CODE,) if phase == "all" else (phase,)


def nodes_of(graph, node_type):
    """The nodes of one type in a requirements graph (used by the Temporal and Kogito graph tools)."""
    return [n for n in graph.get("nodes", []) if n.get("type") == node_type]


# ---------------------------------------------------------------- shared by the Kogito and Temporal graph tools
def print_table(rows, keys):
    if not rows:
        return
    widths = {k: max(len(k), *(len(str(r.get(k, ""))) for r in rows)) for k in keys}
    print(" | ".join(k.ljust(widths[k]) for k in keys))
    print("-+-".join("-" * widths[k] for k in keys))
    for r in rows:
        print(" | ".join(str(r.get(k, "")).ljust(widths[k]) for k in keys))


class Ledger:
    """Which checks of a gate RAN and which were SKIPPED (with the reason). Printed by the gate and written into its report, so a
    green result always says what it covers. A check that cannot run because its toolchain is missing is an error, not a skip."""

    def __init__(self):
        self.ran: list[dict] = []
        self.skipped: list[dict] = []

    def did_run(self, check, name, phase=PHASE_CODE):
        self.ran.append({"check": str(check), "name": name, "phase": phase})

    def skip(self, check, name, reason, phase=PHASE_CODE):
        # a check that began and then found it could not run is a skip, not a run
        self.ran = [r for r in self.ran if not (r["check"] == str(check) and r["phase"] == phase)]
        self.skipped.append({"check": str(check), "name": name, "reason": reason, "phase": phase})
        print(f"  SKIP  [{check}] {name}: {reason}")

    def note_phase(self, phase, tests_check, tests_name="test execution"):
        """The half of Stage 8 that a --phase run leaves to the other phase."""
        if phase == PHASE_CODE:
            self.skip(tests_check, tests_name, "runs in --phase tests, after the security review", PHASE_CODE)
        elif phase == PHASE_TESTS:
            self.skip("1-n", "static code checks", "ran in --phase code, before the security review", PHASE_TESTS)

    def record(self, gate, phase=None):
        pick = lambda rows: [{k: v for k, v in r.items() if k != "phase"} for r in rows if phase is None or r["phase"] == phase]  # noqa: E731
        return {"gate": gate, "checksRan": pick(self.ran), "checksSkipped": pick(self.skipped)}

    def print_summary(self):
        print("\nChecks that RAN    : " + (", ".join(f"[{r['check']}] {r['name']}" for r in self.ran) or "none"))
        print("Checks SKIPPED     : " + ("; ".join(f"[{r['check']}] {r['name']} ({r['reason']})" for r in self.skipped) or "none"))


class Report:
    def __init__(self, slug):
        self.slug = slug
        self.checks: list[dict] = []
        self.current: dict | None = None
        self.ledger = Ledger()

    def begin(self, number, name, phase=PHASE_CODE):
        self.ledger.did_run(number, name, phase)
        print(f"\n[{number}] {name}")
        self.current = {"check": number, "name": name, "status": "PASS", "detail": "", "issues": [], "phase": phase}
        self.checks.append(self.current)

    def _add(self, level, msg, detail=""):
        self.current["issues"].append({"level": level, "message": msg, "detail": detail})
        if level == "ERROR" or (level == "WARNING" and self.current["status"] == "PASS"):
            self.current["status"] = "ERROR" if level == "ERROR" else "WARN"
        print(f"  {'ERROR' if level == 'ERROR' else 'WARN '} {msg}" + (f" | {detail}" if detail else ""))

    def error(self, msg, detail=""):
        self._add("ERROR", msg, detail)

    def warn(self, msg, detail=""):
        self._add("WARNING", msg, detail)

    def ok(self, msg):
        self.current["detail"] = msg
        print(f"  OK    {msg}")

    @property
    def error_count(self):
        return sum(1 for c in self.checks for i in c["issues"] if i["level"] == "ERROR")

    def summary(self):
        warns = sum(1 for c in self.checks for i in c["issues"] if i["level"] == "WARNING")
        print(f"\n{'=' * 60}\nERRORS   : {self.error_count}\nWARNINGS : {warns}")
        for c in self.checks:
            for i in c["issues"]:
                if i["level"] == "ERROR":
                    print(f"  [{c['check']}] {i['message']}")
        self.ledger.print_summary()
        return 1 if self.error_count else 0

    def write(self, project, phases=(PHASE_CODE,)):
        """Writes the report of each phase that ran: the code phase (or the complete check) to `<slug>-graph-check-report.jsonl`
        (the Code row), the tests phase to `<slug>-graph-check-tests-report.jsonl`. A run that rewrites the code report removes an
        older tests report: it described code that has changed."""
        if PHASE_CODE in phases:
            (Path(project) / tests_report_name(self.slug)).unlink(missing_ok=True)
            checks_sidecar(Path(project) / tests_report_name(self.slug)).unlink(missing_ok=True)
        for phase, name in ((PHASE_CODE, report_name(self.slug)), (PHASE_TESTS, tests_report_name(self.slug))):
            if phase not in phases:
                continue
            out = Path(project) / name
            rows = [c for c in self.checks if c.get("phase", PHASE_CODE) == phase]
            out.parent.mkdir(parents=True, exist_ok=True)
            with open(out, "w", encoding="utf-8") as f:
                for c in rows:
                    if not c["detail"] and c["status"] != "PASS":
                        c["detail"] = f"{sum(1 for i in c['issues'] if i['level'] == 'ERROR')} error(s), {sum(1 for i in c['issues'] if i['level'] == 'WARNING')} warning(s)"
                    f.write(json.dumps({k: v for k, v in c.items() if k != "phase"}) + "\n")
            checks_sidecar(out).write_text(json.dumps(self.ledger.record("graph_check", phase), indent=2) + "\n", encoding="utf-8")
            print(f"\nReport: {out} (checks that ran and were skipped: {checks_sidecar(out).name})")
