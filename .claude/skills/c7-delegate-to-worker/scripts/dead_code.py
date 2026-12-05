#!/usr/bin/env python3
"""
dead_code.py -- Stage 5/7 no-dead-code gate for the generated Spring Boot app.

    python .claude/skills/c7-delegate-to-worker/scripts/dead_code.py --project projects/<slug> [--record]

Reports four lists (see find_dead):
  unusedBeans            @Service/@Component classes/records that nothing references. A bean is
                         USED when (a) its simple name appears in another file under app/src/main
                         (references from src/test do not count: a bean only its own unit test
                         mentions is still unused), (b) a superclass/interface it extends/implements is named
                         in another file (injection by interface type), or (c) it is a framework
                         entry point: it declares a framework-invoked method (see below) or is
                         also annotated @ConfigurationProperties/@RestController/@Controller/
                         @Configuration/@ControllerAdvice. Only METHOD-level annotations count for
                         "framework-invoked"; field annotations (@Getter, @Timed) do not. @JobWorker classes under app/src/
                         .../worker/ are excluded (Zeebe, not Java code, calls them).
  unusedServiceMethods   public methods of @Service classes whose name occurs only at its
                         declaration (`Class.method`). Skipped: @Override methods and methods
                         carrying any annotation other than the neutral wrappers (@Deprecated,
                         @SuppressWarnings, @SafeVarargs, @Transactional, @Cacheable, @CacheEvict,
                         @CachePut, @Valid, @Validated, @NonNull, @Nullable) -- an annotation such
                         as @Scheduled, @EventListener, @PostConstruct, @Bean, @Async,
                         @KafkaListener or @JobWorker means the framework invokes the method.
  stubWorkers            job types whose binding status is "stub" or whose worker file still
                         contains the generator marker "STUB for job type".
  deletionCandidates     C7 classes (FQN) already migrated to an `implemented` worker and no
                         longer referenced anywhere in app/src. Resolved from
                         jobTypeBindings[].c7Reference (a FQN, or a ${bean}/#{bean} name matched
                         against inventory javaClass nodes by fqcn, beanName or decapitalised
                         simple name). They need user confirmation: `--record` writes them to
                         bindings `deletionCandidates` with status "candidate"; no file is ever
                         deleted by this tool.

Exit 1 means "review these candidates" (any of the first three lists non-empty), not proof of
dead code; deletionCandidates alone never fail. Exit 2 = invalid bindings (bad deadCode.allow).

Suppression: bindings `deadCode.allow` = [{"name": "<FQN | Class.method | job type>",
"reason": "<non-empty text>"}]. Listed names are dropped from unusedBeans / unusedServiceMethods /
stubWorkers. An entry without a non-empty reason is rejected with an error.

Limitations: name-token scan with regexes, no parser. Comments are stripped before matching; string
literals are not, so a name inside a string counts as a reference (hides dead code). Reflection,
XML wiring and @Import/@ComponentScan-only wiring cannot be seen, so they can produce false
positives -- use deadCode.allow for those. One top-level class per file is assumed for method
analysis; every @Service/@Component in a file is still checked as a bean. Same-named methods on
other classes count as uses. A superclass/interface name (e.g. Serializable, Runnable) appearing in
any other file counts as a use of every bean that implements it, which can hide dead code.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))

from c7c8.common import Project, read_json  # noqa: E402

STUB_MARKER = "STUB for job type"
COMMENT = re.compile(r"/\*.*?\*/|//[^\n]*", re.S)
BEAN = re.compile(r"@(Service|Component)\b(?:\([^)]*\))?\s*(?:@\w+(?:\([^)]*\))?\s*)*"
                  r"(?:(?:public|final|abstract|static)\s+)*(?:class|record)\s+(\w+)([^{;]*)")
PACKAGE = re.compile(r"^\s*package\s+([\w.]+)\s*;", re.M)
METHOD = re.compile(r"\bpublic\s+(?:static\s+)?(?:final\s+)?[\w<>\[\],.?\s]+?\s+(\w+)\s*\(")
JOBWORKER_TYPE = re.compile(r'@JobWorker\s*\(([^)]*)\)\s*(?:public\s+)?[\w<>,\s?]+\s+(\w+)\s*\(', re.S)
ANNOTATION = re.compile(r"@(\w+)")
NEUTRAL = {"Deprecated", "SuppressWarnings", "SafeVarargs", "Transactional", "Cacheable", "CacheEvict",
           "CachePut", "Valid", "Validated", "NonNull", "Nullable"}
INJECTION = {"Autowired", "Value", "Qualifier", "Inject", "Resource", "Lazy", "Primary"}
ENTRY_CLASS = {"ConfigurationProperties", "RestController", "Controller", "Configuration", "ControllerAdvice"}


def _strip(text: str) -> str:
    return COMMENT.sub("", text)


def load_sources(src: Path) -> dict[Path, str]:
    """Raw text of every *.java under src (main and test)."""
    if not src.is_dir():
        return {}
    return {f: f.read_text(encoding="utf-8", errors="replace") for f in sorted(src.rglob("*.java"))}


def _count(token: str, texts) -> int:
    pat = re.compile(rf"\b{re.escape(token)}\b")
    return sum(len(pat.findall(t)) for t in texts)


def _is_worker(path: Path, text: str, root: Path) -> bool:
    try:
        parts = path.relative_to(root).parts
    except ValueError:
        parts = path.parts
    return "worker" in [p.lower() for p in parts] and "@JobWorker" in text


def _is_test(path: Path, root: Path) -> bool:
    try:
        return path.relative_to(root).parts[:1] == ("test",)
    except ValueError:
        return False


def _leading(text: str, start: int) -> str:
    """Text between the previous statement/member boundary and `start` (annotations before it)."""
    cut = max(text.rfind(c, 0, start) for c in ";{}")
    return text[cut + 1:start]


def _framework_annotated(segment: str) -> bool:
    names = set(ANNOTATION.findall(segment))
    return "Override" in names or bool(names - NEUTRAL)


MEMBER = re.compile(r"(?:\b(?:public|protected|private|static|final|synchronized|abstract|default)\s+)*"
                    r"[\w<>\[\],.?]+(?:\s*<[^>]*>)?\s+\w+\s*\(")


def _method_entry(body: str) -> bool:
    """True when a METHOD in the bean body carries a framework annotation (@Scheduled, @EventListener,
    @Bean, @PostConstruct ...). Field and parameter annotations (@Getter, @Timed on a field) do not count:
    only the leading annotations of each method declaration are read."""
    for m in MEMBER.finditer(body):
        lead = _leading(body, m.start())
        if "=" in re.sub(r"\([^()]*\)", "", lead):  # `Foo x = new Foo(`: an initializer, not a method
            continue
        if set(ANNOTATION.findall(lead)) - NEUTRAL - INJECTION - {"Override"}:
            return True
    return False


def _bean_blocks(text: str):
    """Yield (name, supertypes, body, entry_point) for each @Service/@Component in a file."""
    matches = list(BEAN.finditer(text))
    for i, m in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        body = text[m.end():end]
        header = m.group(3)
        supers = set()
        for clause in re.findall(r"\b(?:extends|implements)\b([^{]*)", header):
            supers.update(re.findall(r"\b[A-Z]\w*", clause))
        lead = set(ANNOTATION.findall(_leading(text, m.start()) + text[m.start():m.end()]))
        body_entry = _method_entry(body)
        yield m.group(1), m.group(2), supers, body, bool(lead & ENTRY_CLASS) or body_entry


def scan_unused_beans(sources: dict[Path, str], root: Path) -> list[str]:
    stripped = {p: _strip(t) for p, t in sources.items()}
    out = []
    main = {p: t for p, t in stripped.items() if not _is_test(p, root)}
    for path, text in main.items():
        if _is_worker(path, text, root) or "@SpringBootApplication" in text:
            continue
        others = [t for p, t in main.items() if p != path]
        for _kind, name, supers, _body, entry in _bean_blocks(text):
            if entry or _count(name, others) or any(_count(s, others) for s in supers):
                continue
            pkg = PACKAGE.search(text)
            out.append(f"{pkg.group(1)}.{name}" if pkg else name)
    return sorted(out)


def scan_unused_service_methods(sources: dict[Path, str]) -> list[str]:
    stripped = {p: _strip(t) for p, t in sources.items()}
    out = []
    for text in stripped.values():
        for kind, cls, _supers, body, _entry in _bean_blocks(text):
            if kind != "Service":
                continue
            for m in METHOD.finditer(body):
                name = m.group(1)
                if _framework_annotated(_leading(body, m.start())):
                    continue
                if _count(name, stripped.values()) <= 1:
                    out.append(f"{cls}.{name}")
    return sorted(set(out))


def scan_stub_workers(sources: dict[Path, str], bindings: dict) -> list[str]:
    stubs = {j["jobType"] for j in bindings.get("jobTypeBindings", []) if j.get("status") == "stub"}
    for text in sources.values():
        if STUB_MARKER in text:
            for m in JOBWORKER_TYPE.finditer(text):
                tm = re.search(r'type\s*=\s*"([^"]+)"', m.group(1))
                stubs.add(tm.group(1) if tm else m.group(2))
    return sorted(stubs)


def _decap(s: str) -> str:
    return s[:1].lower() + s[1:]


def _resolve_c7_class(ref: str, classes: list[dict]) -> str | None:
    name = re.sub(r"^[#$]\{|\}$", "", ref.strip())
    for c in classes:
        fq = c.get("fqcn") or ""
        simple = fq.rsplit(".", 1)[-1]
        if name in (fq, c.get("beanName")) or name == _decap(simple):
            return fq
    return None


def scan_deletion_candidates(sources: dict[Path, str], bindings: dict, classes: list[dict]) -> list[str]:
    stripped = list(_strip(t) for t in sources.values())
    out = set()
    for jb in bindings.get("jobTypeBindings", []):
        ref = jb.get("c7Reference")
        if jb.get("status") != "implemented" or not ref:
            continue
        fq = ref if re.fullmatch(r"[\w.]+\.[A-Z]\w*", ref) else _resolve_c7_class(ref, classes)
        if fq and _count(fq.rsplit(".", 1)[-1], stripped) == 0:
            out.add(fq)
    return sorted(out)


def allowed_names(bindings: dict) -> set[str]:
    """Names from bindings deadCode.allow; every entry needs a non-empty reason."""
    names = set()
    for e in (bindings.get("deadCode") or {}).get("allow", []):
        if not isinstance(e, dict) or not e.get("name") or not str(e.get("reason") or "").strip():
            raise ValueError(f"deadCode.allow entry needs a name and a non-empty reason: {e!r}")
        names.add(e["name"])
    return names


def find_dead(project: Project) -> dict:
    src = project.app / "src"
    sources = load_sources(src)
    bindings = read_json(project.bindings, "bindings") if project.bindings.is_file() else {}
    allow = allowed_names(bindings)
    classes: list[dict] = []
    if project.inventory.is_file():
        classes = [n for n in read_json(project.inventory, "inventory")["nodes"] if n.get("type") == "javaClass"]
    dead = {
        "unusedBeans": scan_unused_beans(sources, src),
        "unusedServiceMethods": scan_unused_service_methods(sources),
        "stubWorkers": scan_stub_workers(sources, bindings),
        "deletionCandidates": scan_deletion_candidates(sources, bindings, classes),
    }
    for key in ("unusedBeans", "unusedServiceMethods", "stubWorkers"):
        dead[key] = [x for x in dead[key] if x not in allow]
    return dead


def record_candidates(project: Project, candidates: list[str]) -> None:
    """Merge candidates into bindings.deletionCandidates (status "candidate"); never deletes files."""
    b = read_json(project.bindings, "bindings")
    entries = b.setdefault("deletionCandidates", [])
    known = {e["c7Class"] for e in entries}
    entries.extend({"c7Class": c, "status": "candidate"} for c in candidates if c not in known)
    project.bindings.write_text(json.dumps(b, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main(argv: list[str]) -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    record = "--record" in argv
    args = [a for a in argv if a != "--record"]
    if len(args) != 2 or args[0] != "--project":
        print(__doc__)
        return 1
    project = Project(Path(args[1]).resolve())
    try:
        dead = find_dead(project)
    except ValueError as err:
        print(f"error: {err}")
        return 2
    titles = {"unusedBeans": "Unused beans", "unusedServiceMethods": "Unused service methods",
              "stubWorkers": "Stub workers (TODO business logic)",
              "deletionCandidates": "C7 deletion candidates (need user confirmation)"}
    for key, title in titles.items():
        print(f"{title}: {len(dead[key])}")
        for item in dead[key]:
            print(f"  - {item}")
    if record and dead["deletionCandidates"]:
        record_candidates(project, dead["deletionCandidates"])
        print(f"recorded {len(dead['deletionCandidates'])} candidate(s) in {project.bindings.name}; no file deleted")
    failing = dead["unusedBeans"] or dead["unusedServiceMethods"] or dead["stubWorkers"]
    print("REVIEW the candidates above (dead code suspected)" if failing else "no dead code")
    return 1 if failing else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
