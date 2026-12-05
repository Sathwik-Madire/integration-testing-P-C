"""
doc_to_graph.py  --  BRD => Source-Traceable Knowledge Graph (schema v1.2)

7-layer extraction pipeline:
  Layer 1 -- PARSE       : ingest PDF/DOCX/MD/image, compute SHA-256, extract bboxes
  Layer 2 -- EXTRACT     : Claude Code semantic extraction supplied as JSON
  Layer 3 -- NORMALISE   : canonicalise labels, fill aiTier, classify decisions
  Layer 4 -- CONNECT     : derive edges from co-occurrence / explicit references
  Layer 5 -- FLAG        : compute capabilityFlags from node types
  Layer 6 -- MERGE       : multi-source dedup with correct edge rewriting (no dangling refs)
  Layer 7 -- EMIT        : write all graph artifacts under projects/<slug>/requirements/

Usage:
    python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" --prepare-extraction
    # Claude Code reads customer-onboarding/requirements/customer-onboarding-extraction-input.json
    # and writes customer-onboarding/requirements/customer-onboarding-semantic-extraction.json.
    python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" \
      --semantic-extraction customer-onboarding/requirements/customer-onboarding-semantic-extraction.json
    python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" --dry-run

Requirements:
    pip install -r .claude/skills/orkest-core/scripts/requirements.txt

Output:
    projects/<slug>/requirements/<slug>-req-graph.json          (IMMUTABLE once Stage 1 is approved)
    projects/<slug>/requirements/<slug>-design-bindings.json    (mutable per stage)
"""
from __future__ import annotations
__version__ = "doc_to_graph-v1.2"
import argparse, json, re, sys
from datetime import datetime, timezone
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import agentic  # noqa: E402


SCHEMA_VERSION = "1.2"
_SCHEMA_PATH = Path(__file__).parent / "graph_schema.json"
# The graph of a Camunda 7 project (or Pega to Camunda 7) carries no Camunda 8 vocabulary: connector nodes keep protocol, direction and targetSystem only
# (no ootbTemplateHint, no pathHint) and has.ootbConnectors / has.customConnectors stay false. set by --connector-profile.
PROFILES = ("camunda8", "camunda7", "kogito", "temporal")
_C7_SCHEMA_PATH = _SKILLS / "camunda7-e2e-pipeline" / "scripts" / "graph_schema.json"


def schema_path(profile="camunda8"):
    """Camunda 8 graphs follow the Camunda 8 schema; every other profile has no Camunda 8 vocabulary and follows the Camunda 7 one (the neutral shape)."""
    return _SCHEMA_PATH if profile == "camunda8" else _C7_SCHEMA_PATH


def neutralize_connector_nodes(nodes, profile="camunda8"):
    """Drop the Camunda 8 hints from connector nodes when the profile is not camunda8."""
    if profile != "camunda8":
        for n in nodes:
            if n.get("type") == "connector":
                n.pop("ootbTemplateHint", None); n.pop("pathHint", None)
    return nodes






_ROLE_WORDS = (
    "customer", "client", "user", "applicant", "agent", "manager", "administrator",
    "admin", "reviewer", "approver", "analyst", "officer", "employee", "operator",
    "supervisor", "system", "service", "team", "department", "clerk", "auditor",
    "requester", "vendor", "supplier", "processor", "coordinator",
)
_MODAL_RE = re.compile(r"\b(shall|will|must|should|can|may)\b", re.IGNORECASE)
_DECISION_KEYWORDS = ("if ", "decision", "approve", "reject", "eligib", "criteria",
                      "rule", "tier", "threshold", "classify", "route", "condition")
_CONNECTOR_KEYWORDS = {
    "rest": ("api", "rest", "http", "endpoint"),
    "smtp": ("email", "smtp", "notify by mail", "send mail"),
    "kafka": ("kafka", "topic", "event stream"),
    "jdbc": ("database", "sql", "jdbc", "persist", "store record"),
    "other": ("slack", "webhook", "third-party", "external system", "s3", "aws", "integration"),
}
_OPEN_QUESTION_KEYWORDS = ("tbd", "to be determined", "unclear", "unknown", "todo", "open question")
_ACTION_VERBS = (
    "submit", "send", "call", "return", "fetch", "process", "generate", "notify",
    "complete", "initiate", "create", "update", "review", "approve", "reject",
    "receive", "validate", "calculate", "confirm", "record", "assign", "escalate",
    "verify", "check", "trigger", "execute", "perform", "provide", "issue",
)


def _split_sentences(text):
    text = re.sub(r"\s+", " ", text or "").strip()
    if not text:
        return []
    parts = re.split(r"(?<=[.!?])\s+", text)
    return [p.strip() for p in parts if p.strip()]

_CLAUDE_CODE_EXTRACTION_INSTRUCTIONS = """Extract only source-supported business requirements. For every source, return an object with this exact structure:
{{
  "actors": [{{"id":"A<N>","label":"<role>","sourceTerms":["<verbatim>"],"fragment":"<exact sentence>","page":<int|null>,"line":<int|null>,"bbox":[x0,y0,x1,y1]|null,"confidence":0.0}}],
  "steps": [{{"id":"R<N>","seq":<int>,"summary":"<near-verbatim>","actors":["A<N>"],"rules":["<rule>"],"openItems":[{{"text":"<oi>","severity":"blocking|informational"}}],"fragment":"<exact>","page":<int|null>,"line":<int|null>,"bbox":null,"confidence":0.0,"aiTier":"full-agent|llm-tool-call|none","aiTierRationale":""}}],
  "decisions": [{{"id":"D<N>","label":"<label>","classification":"required|candidate|not-required|blocked","classificationReason":"","inputs":[],"outputs":[],"hitPolicyHint":"UNIQUE|ANY|FIRST|RULE ORDER|COLLECT|","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}}],
  "connectors": [{{"id":"C<N>","protocol":"rest|soap|kafka|smtp|jdbc|grpc|other","direction":"outbound|inbound","targetSystem":"","ootbTemplateHint":"","pathHint":"ootb|custom-template|custom-java|app-local-worker|job-worker","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}}],
  "openQuestions": [{{"id":"Q<N>","text":"","severity":"blocking|informational","fragment":"","page":null,"line":null,"bbox":null,"confidence":1.0}}]
}}
Use IDs unique within each source. Preserve exact supporting fragments. Do not infer missing requirements; create blocking or informational openQuestions instead. Return valid JSON only.
"""



# --- Layer 1: PARSE ---







# --- Layer 2: EXTRACT ---

def _heuristic_extract(full_text):
    """Regex/keyword-based extraction used when no LLM is available (no API key / --dry-run).
    Generic, source-driven: never hardcodes client- or fixture-specific terms."""
    sentences = _split_sentences(full_text)
    actors, steps, decisions, connectors, open_questions = [], [], [], [], []
    seen_actor_labels = set()
    a_n = s_n = d_n = c_n = q_n = 0

    for sent in sentences:
        low = sent.lower()

        for role in _ROLE_WORDS:
            if re.search(rf"\b{re.escape(role)}\b", low):
                label = role.capitalize()
                if label not in seen_actor_labels:
                    seen_actor_labels.add(label)
                    a_n += 1
                    actors.append({
                        "id": f"A{a_n}", "label": label, "sourceTerms": [role],
                        "fragment": sent, "page": None, "line": None, "bbox": None,
                        "confidence": 0.55,
                    })

        has_actor_mention = any(re.search(rf"\b{re.escape(role)}\b", low) for role in _ROLE_WORDS)
        has_action_verb = any(re.search(rf"\b{re.escape(v)}s?\b", low) for v in _ACTION_VERBS)
        is_step = (
            bool(_MODAL_RE.search(sent))
            or bool(re.match(r"^\s*\d+[.)]\s", sent))
            or (has_actor_mention and has_action_verb)
        )
        is_decision = any(k in low for k in _DECISION_KEYWORDS)
        is_question = any(k in low for k in _OPEN_QUESTION_KEYWORDS) or low.rstrip().endswith("?")
        connector_hit = None
        for proto, kws in _CONNECTOR_KEYWORDS.items():
            if any(k in low for k in kws):
                connector_hit = proto
                break

        if is_question:
            q_n += 1
            severity = "blocking" if any(k in low for k in ("tbd", "unclear", "unknown")) else "informational"
            open_questions.append({
                "id": f"Q{q_n}", "text": sent, "severity": severity,
                "fragment": sent, "page": None, "line": None, "bbox": None, "confidence": 0.6,
            })
            continue

        if is_step:
            s_n += 1
            matched_actor_ids = [a["id"] for a in actors if a["sourceTerms"][0] in low]
            steps.append({
                "id": f"R{s_n}", "seq": s_n, "summary": sent[:280],
                "actors": matched_actor_ids, "rules": [sent] if is_decision else [],
                "openItems": [], "fragment": sent, "page": None, "line": None, "bbox": None,
                "confidence": 0.55, "aiTier": "none", "aiTierRationale": "",
            })

        if is_decision:
            d_n += 1
            decisions.append({
                "id": f"D{d_n}", "label": sent[:80], "classification": "candidate",
                "classificationReason": "Heuristic keyword match; needs human/LLM confirmation.",
                "inputs": [], "outputs": [], "hitPolicyHint": "",
                "fragment": sent, "page": None, "line": None, "bbox": None, "confidence": 0.5,
            })

        if connector_hit:
            c_n += 1
            connectors.append({
                "id": f"C{c_n}", "protocol": connector_hit, "direction": "outbound",
                "targetSystem": "", "ootbTemplateHint": "", "pathHint": "ootb",
                "fragment": sent, "page": None, "line": None, "bbox": None, "confidence": 0.5,
            })

    return {"actors": actors, "steps": steps, "decisions": decisions,
            "connectors": connectors, "openQuestions": open_questions}


def extract_from_source(source_id, source_file, full_text, pages, dry_run=False, semantic_result=None):
    """Use deterministic test extraction or Claude Code's supplied extraction.

    No model or API is called here. Claude Code is the reasoning runtime and supplies
    semantic_result through --semantic-extraction.
    """
    if dry_run:
        print(f"  [heuristic] --dry-run requested; using deterministic keyword-based extraction for {source_file}")
        return _heuristic_extract(full_text), "heuristic", "n/a"
    if semantic_result is None:
        raise RuntimeError(
            "Semantic extraction is required. Run --prepare-extraction, have Claude Code "
            "write the semantic extraction JSON, then pass --semantic-extraction <file>."
        )
    raw = semantic_result.get("extraction", semantic_result)
    model = semantic_result.get("extractionModel", "claude-code")
    version = semantic_result.get("extractionModelVersion", "current-session")
    required = {"actors", "steps", "decisions", "connectors", "openQuestions"}
    missing = required - set(raw)
    if missing:
        raise ValueError(f"Semantic extraction for {source_id} is missing: {sorted(missing)}")
    return raw, model, version


def extraction_instructions(profile="camunda8"):
    """The extraction prompt. The Camunda 8 connector hints (ootbTemplateHint, pathHint) are shown only for a camunda8 project; any other profile never sees them."""
    text = _CLAUDE_CODE_EXTRACTION_INSTRUCTIONS
    if profile != "camunda8":
        text = text.replace('"ootbTemplateHint":"","pathHint":"ootb|custom-template|custom-java|app-local-worker|job-worker",', "")
    return text


def prepare_extraction_bundle(source_paths, slug, project_name=None, output=None, profile="camunda8"):
    """Parse client files into a single bundle for Claude Code semantic reasoning."""
    out = Path(output) if output else gc.project_dir(slug) / pp.REQUIREMENTS_DIR / f"{slug}-extraction-input.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    sources = []
    for idx, src in enumerate(source_paths):
        full_text, pages = gc.parse_source(src)
        sources.append({
            "id": f"S{idx+1}", "file": str(src), "sha256": gc.source_sha256(src),
            "text": full_text, "pages": pages,
        })
    bundle = {
        "schemaVersion": SCHEMA_VERSION, "slug": slug,
        "projectName": project_name or re.sub(r"[-_]", " ", slug).title(),
        "promptVersion": __version__,
        "instructions": extraction_instructions(profile),
        "outputContract": {
            "extractionModel": "claude-code",
            "extractionModelVersion": "current-session",
            "sources": {"S1": {"sourceSha256": "copy from input source", "extraction": {"actors": [], "steps": [], "decisions": [], "connectors": [], "openQuestions": []}}},
        },
        "sources": sources,
    }
    gc.atomic_write(out, json.dumps(bundle, indent=2, ensure_ascii=False))
    print(f"Claude Code extraction bundle written: {out}")
    return out


def load_semantic_extraction(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data.get("sources"), dict):
        raise ValueError("Semantic extraction must contain a sources object keyed by S1, S2, ...")
    return data

# --- Layer 3: NORMALISE ---
def _sref(sid, fragment, conf, model, model_version="n/a", page=None, line=None, bbox=None):
    return {"ref":sid,"page":page,"line":line,"bbox":bbox,"fragment":fragment or "","confidence":round(max(0.0,min(1.0,conf)),4),"extractionModel":model,"extractionModelVersion":model_version,"promptVersion":__version__}


def normalise_extraction(raw, source_id, pages, extraction_model, extraction_model_version, id_prefix, full_text=""):
    nodes = []
    def remap(nid): return f"{nid}_{id_prefix}" if not nid.endswith(f"_{id_prefix}") else nid
    def verify_status(fragment, default="clean"):
        return default if gc.fragment_verified(fragment, full_text) else "unverified"
    for n in raw.get("actors",[]):
        pg,ln,bb = gc.find_bbox(n.get("fragment",""),pages)
        nodes.append({"id":remap(n.get("id",f"A_x_{id_prefix}")),"type":"actor","label":n.get("label",""),"sourceTerms":n.get("sourceTerms",[]),"sources":[_sref(source_id,n.get("fragment",""),n.get("confidence",0.8),extraction_model,extraction_model_version,n.get("page",pg),n.get("line",ln),n.get("bbox",bb))],"relationship":"clean","relatedNodes":[],"resolutionStatus":verify_status(n.get("fragment",""))})
    for n in raw.get("steps",[]):
        pg,ln,bb = gc.find_bbox(n.get("fragment",""),pages)
        ai = n.get("aiTier","none") if n.get("aiTier") in ("full-agent","llm-tool-call","none") else "none"
        nodes.append({"id":remap(n.get("id",f"R_x_{id_prefix}")),"type":"step","seq":n.get("seq",0),"summary":n.get("summary",""),"actors":[remap(a) for a in n.get("actors",[])],"rules":n.get("rules",[]),"openItems":n.get("openItems",[]),"sources":[_sref(source_id,n.get("fragment",""),n.get("confidence",0.8),extraction_model,extraction_model_version,n.get("page",pg),n.get("line",ln),n.get("bbox",bb))],"aiTier":ai,"aiTierRationale":n.get("aiTierRationale",""),"relationship":"clean","relatedNodes":[],"resolutionStatus":verify_status(n.get("fragment",""))})
    for n in raw.get("decisions",[]):
        pg,ln,bb = gc.find_bbox(n.get("fragment",""),pages)
        cls = n.get("classification","candidate") if n.get("classification") in ("required","candidate","not-required","blocked") else "candidate"
        hp = n.get("hitPolicyHint","") if n.get("hitPolicyHint") in ("UNIQUE","ANY","FIRST","RULE ORDER","COLLECT","") else ""
        nodes.append({"id":remap(n.get("id",f"D_x_{id_prefix}")),"type":"decision","label":n.get("label",""),"classification":cls,"classificationReason":n.get("classificationReason",""),"inputs":n.get("inputs",[]),"outputs":n.get("outputs",[]),"hitPolicyHint":hp,"sources":[_sref(source_id,n.get("fragment",""),n.get("confidence",0.8),extraction_model,extraction_model_version,n.get("page",pg),n.get("line",ln),n.get("bbox",bb))],"relationship":"clean","relatedNodes":[],"resolutionStatus":verify_status(n.get("fragment",""))})
    for n in raw.get("connectors",[]):
        pg,ln,bb = gc.find_bbox(n.get("fragment",""),pages)
        dir_ = n.get("direction","outbound") if n.get("direction") in ("outbound","inbound") else "outbound"
        ph = n.get("pathHint","ootb") if n.get("pathHint") in ("ootb","custom-template","custom-java","app-local-worker","job-worker") else "ootb"
        nodes.append({"id":remap(n.get("id",f"C_x_{id_prefix}")),"type":"connector","protocol":n.get("protocol","rest"),"direction":dir_,"targetSystem":n.get("targetSystem",""),"ootbTemplateHint":n.get("ootbTemplateHint",""),"pathHint":ph,"sources":[_sref(source_id,n.get("fragment",""),n.get("confidence",0.8),extraction_model,extraction_model_version,n.get("page",pg),n.get("line",ln),n.get("bbox",bb))],"relationship":"clean","relatedNodes":[],"resolutionStatus":verify_status(n.get("fragment",""))})
    for n in raw.get("openQuestions",[]):
        pg,ln,bb = gc.find_bbox(n.get("fragment",""),pages)
        sev = n.get("severity","informational") if n.get("severity") in ("blocking","informational") else "informational"
        nodes.append({"id":remap(n.get("id",f"Q_x_{id_prefix}")),"type":"open-question","text":n.get("text",""),"severity":sev,"sources":[_sref(source_id,n.get("fragment",""),n.get("confidence",1.0),extraction_model,extraction_model_version,n.get("page",pg),n.get("line",ln),n.get("bbox",bb))],"resolutionStatus":"unresolved"})
    return {"nodes": nodes}

# --- Layer 4: CONNECT ---
def derive_edges(nodes):
    edges = []; by_id = {n["id"]:n for n in nodes}; seen = set()
    def add(f,t,r):
        k=(f,t,r)
        if k not in seen and f!=t: seen.add(k); edges.append({"from":f,"to":t,"rel":r})
    for node in nodes:
        nt = node.get("type"); nid = node["id"]
        if nt == "step":
            for a in node.get("actors",[]): (a in by_id) and add(nid,a,"performed-by")
        elif nt == "connector":
            tgt = node.get("targetSystem","").lower()
            if tgt:
                for o in nodes:
                    if o.get("type")=="step":
                        sl = o.get("summary","").lower()
                        if tgt in sl or any(tgt in r.lower() for r in o.get("rules",[])): add(o["id"],nid,"triggers-connector")
        elif nt == "decision":
            lbl = node.get("label","").lower()
            if lbl:
                for o in nodes:
                    if o.get("type")=="step":
                        if lbl in o.get("summary","").lower() or any(lbl in r.lower() for r in o.get("rules",[])): add(o["id"],nid,"requires-decision")
        elif nt == "open-question":
            for o in nodes:
                if o.get("type")=="step":
                    for oi in o.get("openItems",[]):
                        if node.get("text","") in oi.get("text",""): add(o["id"],nid,"has-open-question")
    return edges

# --- Layer 5: FLAG ---
def compute_capability_flags(nodes, profile="camunda8"):
    flags = {"has.dmn":False,"has.feelAuthoring":False,"has.camundaForms":False,"has.aiAgentSubprocess":False,"has.integrationCandidates":False,"has.ootbConnectors":False,"has.customConnectors":False,"has.multiInstance":False,"has.embeddedSubprocess":False,"has.callActivity":False,"has.eventSubprocess":False,"has.adHocSubprocess":False,"has.serviceWorkers":False,"has.userTasks":False,"has.persistence":False,"has.messageCatch":False}
    for n in nodes:
        t = n.get("type")
        if t == "decision":
            if n.get("classification")=="required": flags["has.dmn"]=True
            if n.get("classification") in ("required","candidate"): flags["has.feelAuthoring"]=True
        elif t == "connector":
            flags["has.integrationCandidates"]=True
            ph = n.get("pathHint","") if profile == "camunda8" else ""
            if ph=="ootb": flags["has.ootbConnectors"]=True
            elif ph in ("custom-template","custom-java"): flags["has.customConnectors"]=True
            elif ph in ("app-local-worker","job-worker"): flags["has.serviceWorkers"]=True
        elif t == "step":
            ai = n.get("aiTier","none")
            if ai=="full-agent": flags["has.aiAgentSubprocess"]=True; flags["has.adHocSubprocess"]=True
            sl = n.get("summary","").lower()
            if any(k in sl for k in ("user task","form","manual review","human","approve","reject")): flags["has.userTasks"]=True; flags["has.camundaForms"]=True
            if any(k in sl for k in ("database","persist","store","save","record")): flags["has.persistence"]=True
            if any(k in sl for k in ("message","event catch","boundary")): flags["has.messageCatch"]=True
    return flags

def compute_ai_hints(nodes):
    highest="none"; evidence=[]
    for n in nodes:
        if n.get("type")=="step":
            t=n.get("aiTier","none")
            if t=="full-agent": highest="full-agent"; evidence.append(n["id"])
            elif t=="llm-tool-call" and highest!="full-agent": highest="llm-tool-call"; evidence.append(n["id"])
    return {"tier":highest,"rationale":"Derived from step nodes.","evidenceNodes":evidence}

# --- Layer 6: MERGE ---





def add_candidate_decision_questions(nodes, edges):
    """Every 'candidate' decision (rules not enumerated) must raise an open question."""
    has_question = {e["from"] for e in edges if e["rel"] == "has-open-question"}
    qn = sum(1 for n in nodes if n.get("type") == "open-question") + 1
    new_nodes, new_edges = [], []
    for n in nodes:
        if n.get("type") == "decision" and n.get("classification") == "candidate" and n["id"] not in has_question:
            reason = (n.get("classificationReason") or "").lower()
            severity = "informational" if "informational" in reason else "blocking"
            qid = f"Q{qn}"; qn += 1
            new_nodes.append({
                "id": qid, "type": "open-question",
                "text": f"Decision '{n.get('label','')}' ({n['id']}) is a DMN candidate; enumerate its rules or confirm routing logic.",
                "severity": severity, "sources": n.get("sources", [])[:1],
                "resolutionStatus": "unresolved",
            })
            new_edges.append({"from": n["id"], "to": qid, "rel": "has-open-question"})
    return nodes + new_nodes, edges + new_edges

# --- Layer 7: EMIT ---
def _renumber(nodes):
    cnt={"actor":0,"step":0,"decision":0,"connector":0,"open-question":0}; px={"actor":"A","step":"R","decision":"D","connector":"C","open-question":"Q"}; idmap={}
    for n in nodes: t=n.get("type","actor"); cnt[t]=cnt.get(t,0)+1; idmap[n["id"]]=f"{px.get(t,'X')}{cnt[t]}"
    renamed=[]
    for n in nodes:
        nd=dict(n); nd["id"]=idmap[n["id"]]
        if "relatedNodes" in nd: nd["relatedNodes"]=[idmap.get(r,r) for r in nd["relatedNodes"]]
        if nd.get("type")=="step" and "actors" in nd: nd["actors"]=[idmap.get(a,a) for a in nd["actors"]]
        renamed.append(nd)
    seq=1
    for n in renamed:
        if n.get("type")=="step": n["seq"]=seq; seq+=1
    return renamed, idmap


def build_req_graph(slug, project_name, source_metas, nodes, edges, gv=1, profile="camunda8"):
    nodes,idmap=_renumber(nodes); edges=gc.remap_edges(edges,idmap)
    return {"meta":{"schemaVersion":SCHEMA_VERSION,"slug":slug,"projectName":project_name,"sources":source_metas,"graphVersion":gv,"lastModified":datetime.now(timezone.utc).isoformat()},"nodes":nodes,"edges":edges,"aiHints":compute_ai_hints(nodes),"capabilityFlags":compute_capability_flags(nodes,profile)}

def build_empty_bindings(slug, gv=1, project_name=None):
    meta={"schemaVersion":SCHEMA_VERSION,"slug":slug,"reqGraphVersion":gv,"lastModified":datetime.now(timezone.utc).isoformat()}
    if project_name: meta["projectName"]=project_name
    bindings={"meta":meta,"stepBindings":[],"connectorBindings":[],"workerBindings":[],"decisionBindings":[],"openQuestionResolutions":[],"capabilityOverrides":{"has.integrationCandidates":False,"has.ootbConnectors":False,"has.customConnectors":False,"has.serviceWorkers":False,**agentic.agentic_overrides(slug)},"testScenarios":[]}
    llm=agentic.llm_binding(slug)
    if llm: bindings["llm"]=llm
    return bindings



def run_pipeline(source_paths, slug, project_name, dry_run=False, force_refresh=False, output=None, semantic_extraction=None, model_id=None, profile="camunda8"):
    project_root = gc.project_dir(slug)
    requirements_dir = project_root / pp.REQUIREMENTS_DIR
    requirements_dir.mkdir(parents=True, exist_ok=True)
    rg_path=Path(output) if output else requirements_dir / f"{slug}-req-graph.json"
    try:
        rg_path.resolve().relative_to(project_root.resolve())
    except ValueError:
        raise ValueError(f"Requirements graph output must stay inside project directory '{project_root}'")
    if semantic_extraction:
        try:
            Path(semantic_extraction).resolve().relative_to(project_root.resolve())
        except ValueError:
            raise ValueError(f"Semantic extraction must stay inside project directory '{project_root}'")
    rg_path.parent.mkdir(parents=True, exist_ok=True)
    bd_path=requirements_dir / f"{slug}-design-bindings.json"
    if rg_path.exists() and not force_refresh:
        stale = gc.check_staleness(gc.load_json(rg_path, "existing req-graph"))
        if stale:
            print(f"ERROR: {rg_path} exists but its recorded sources are STALE:", file=sys.stderr)
            for s in stale: print(f"  {s}", file=sys.stderr)
            print("Re-run with --force-refresh to re-extract, or restore the original source files.", file=sys.stderr)
            sys.exit(1)
        print(f"Graph exists at {rg_path} and sources are unchanged (fresh). Use --force-refresh to re-extract."); return rg_path, bd_path
    semantic_doc = load_semantic_extraction(semantic_extraction) if semantic_extraction else None
    all_nodes=[]; all_edges=[]; smetas=[]
    for idx,src in enumerate(source_paths):
        sid=f"S{idx+1}"; print(f"\n[L1] Parsing {src.name} ...")
        try: full_text, pages = gc.parse_source(src)
        except Exception as e: print(f"  ERROR: {e}"); continue
        sha=gc.source_sha256(src); now=datetime.now(timezone.utc).isoformat()
        semantic_result = semantic_doc.get("sources", {}).get(sid) if semantic_doc else None
        default_model = "heuristic" if dry_run else "claude-code"
        default_version = "n/a" if dry_run else "current-session"
        sm={"id":sid,"file":str(src),"sha256":sha,"extractedAt":now,"extractionModel":default_model,"extractionModelVersion":default_version,"promptVersion":__version__}
        if src.suffix.lower()==".pdf" and pages: sm["pages"]=f"1-{len(pages)}"
        smetas.append(sm); print(f"  SHA-256: {sha[:12]}...")
        if semantic_result is not None and semantic_result.get("sourceSha256") != sha:
            raise ValueError(
                f"Semantic extraction for {sid} is stale or belongs to another source: "
                f"expected sourceSha256={sha}, got {semantic_result.get('sourceSha256')}"
            )
        print(f"[L2] Extracting {sid} ..."); raw,em,emv=extract_from_source(sid,str(src),full_text,pages,dry_run,semantic_result)
        em,emv=gc.apply_model_id(em,emv,model_id)
        sm["extractionModel"]=em; sm["extractionModelVersion"]=emv
        print(f"[L3] Normalising {sid} ..."); norm=normalise_extraction(raw,sid,pages,em,emv,sid,full_text)
        src_nodes=norm["nodes"]; all_nodes.extend(src_nodes)
        print(f"[L4] Deriving edges for {sid} ..."); all_edges.extend(derive_edges(src_nodes))
    print("\n[L6] Merging ..."); merged_nodes,merged_edges=gc.merge_nodes_and_edges(all_nodes,all_edges)
    merged_nodes,merged_edges=add_candidate_decision_questions(merged_nodes,merged_edges)
    print("[L7] Emitting ..."); rg=build_req_graph(slug,project_name,smetas,neutralize_connector_nodes(merged_nodes,profile),merged_edges,profile=profile)
    errs=gc.validate_schema(rg,schema_path(profile))
    if errs:
        print(f"  ERROR: {len(errs)} schema issue(s) — refusing to write an invalid graph:", file=sys.stderr)
        for e in errs[:20]: print(f"    - {e}", file=sys.stderr)
        sys.exit(1)
    print("  Schema: OK")
    bd=build_empty_bindings(slug,rg["meta"]["graphVersion"],project_name) if not bd_path.exists() else None
    if bd is not None:
        bd_errs=gc.validate_schema(bd,schema_path(profile))
        if bd_errs:
            print(f"  ERROR: {len(bd_errs)} bindings schema issue(s) — refusing to write invalid bindings:", file=sys.stderr)
            for e in bd_errs[:20]: print(f"    - {e}", file=sys.stderr)
            sys.exit(1)
    gc.atomic_write(rg_path, json.dumps(rg,indent=2,ensure_ascii=False)); print(f"  Written: {rg_path}")
    if bd is not None:
        gc.atomic_write(bd_path, json.dumps(bd,indent=2,ensure_ascii=False)); print(f"  Written: {bd_path}")
    nc={t:0 for t in ("actor","step","decision","connector","open-question")}
    for n in rg["nodes"]: nc[n.get("type","?")] = nc.get(n.get("type","?"),0)+1
    print(f"\n  Nodes: {nc}"); print(f"  Edges: {len(rg['edges'])}"); print(f"  has.integrationCandidates: {rg['capabilityFlags']['has.integrationCandidates']}")
    return rg_path, bd_path

def main():
    ap=argparse.ArgumentParser(description="BRD => Knowledge Graph extraction (schema v1.2).")
    ap.add_argument("--sources",nargs="+",required=True,help="BRD files or directory")
    ap.add_argument("--slug",help="Deprecated compatibility hint; the canonical slug is always derived from --project-name")
    ap.add_argument("--project-name",required=True,help="Human project/application title read from BRD content, never from a folder or filename")
    ap.add_argument("--output",default=None,help="Override graph path; it must remain under projects/<slug>/ (default projects/<slug>/requirements/<slug>-req-graph.json)")
    ap.add_argument("--connector-profile",choices=list(PROFILES),default=None,help="default: read from the project's generation state (the engine's connectorProfile), camunda8 when there is none. Any profile but camunda8: the graph carries no Camunda 8 connector vocabulary (ootbTemplateHint, pathHint) and is checked against the Camunda 7 schema")
    ap.add_argument("--prepare-extraction",action="store_true",help="Parse sources into a bundle for Claude Code and exit")
    ap.add_argument("--semantic-extraction",help="Claude Code-produced semantic extraction JSON")
    ap.add_argument("--dry-run",action="store_true",help="Use deterministic heuristic extraction for tests only")
    ap.add_argument("--model-id",help="The id of the model doing the extraction; recorded in place of the placeholder provenance")
    ap.add_argument("--force-refresh",action="store_true",help="Re-extract even if graph exists")
    args=ap.parse_args()
    paths=gc.collect_sources(args.sources)
    if not paths: print("ERROR: No source files found.",file=sys.stderr); sys.exit(1)
    try:
        project_name, slug = gc.resolve_project_identity(args.project_name, args.slug)
        print(f"Sources : {[str(p) for p in paths]}"); print(f"Project : {project_name}"); print(f"Slug    : {slug}\n")
        if args.prepare_extraction:
            prepare_extraction_bundle(paths, slug, project_name, profile=args.connector_profile or gc.connector_profile_for_slug(slug))
            return
        if not args.dry_run and not args.semantic_extraction:
            ap.error("--semantic-extraction is required unless --dry-run or --prepare-extraction is used")
        profile=args.connector_profile or gc.connector_profile_for_slug(slug)
        rg,bd=run_pipeline(paths,slug,project_name,args.dry_run,args.force_refresh,args.output,args.semantic_extraction,args.model_id,profile)
        print(f"\nDone.\n  Req-graph : {rg}\n  Bindings  : {bd}")
    except Exception:
        import traceback; traceback.print_exc(); sys.exit(1)

if __name__=="__main__":
    main()
