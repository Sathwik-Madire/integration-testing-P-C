#!/usr/bin/env python3
"""
temporal_quality_gate.py  --  Quality & Determinism Gate for Generated Temporal Projects

Validates Temporal workflow and activity code across SDKs (TypeScript, Python, Java, Go):
  1. Determinism Audit: forbidden non-deterministic calls inside *workflow code only*
     (I/O, env reads, unsandboxed clock/random, native threads/goroutines). Workflow code is
     detected by content (SDK imports/decorators), not by file name. In TypeScript the V8
     sandbox already makes Date and Math.random deterministic, so they are not flagged.
  2. Activity Timeout Gate: every proxyActivities / execute_activity / ActivityOptions call
     must set startToClose or scheduleToClose (checked per call, not per file).
  3. Task Queue Alignment: every literal task queue used by clients/workflows is polled by a worker.
  4. Signal / Query / Update Registration: every defineSignal/Query/Update has a setHandler (TS).
  5. Test Seams: test suites exist and include a Temporal test environment and a replay test.

Usage:
    python .claude/skills/temporal-e2e-pipeline/scripts/temporal_quality_gate.py --project <path-to-project-dir>
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations
import argparse, re, sys
from pathlib import Path

SKIP_DIRS = {"node_modules", "dist", "lib", "build", ".venv", "venv", "__pycache__", ".git", "target", ".temporal"}
SRC_EXTS = {".ts", ".js", ".mjs", ".py", ".java", ".go"}

TS_FORBIDDEN_MODULES = r"axios|node-fetch|got|fs|fs/promises|http|https|net|child_process|crypto|uuid|pg|mysql2?|mongodb|mongoose|redis|ioredis|@prisma/client|knex|typeorm|sequelize|@aws-sdk/[\w-]+"

# (regex, message) — applied to workflow code with comments stripped
TS_WORKFLOW_VIOLATIONS = [
    (re.compile(rf"""(?:from\s+|require\s*\(\s*)['"](?:node:[\w/]+|{TS_FORBIDDEN_MODULES})['"]"""),
     "Workflow imports an I/O or Node built-in module. Workflows run in a V8 sandbox; move this to an Activity."),
    (re.compile(r"\bprocess\.env\b"), "process.env is not available in the workflow sandbox. Pass config as workflow input."),
    (re.compile(r"(?<![\w.])(?:globalThis\.|window\.)?XMLHttpRequest\b"), "Direct HTTP in workflow. Move network calls to Activities."),
]

PY_WORKFLOW_VIOLATIONS = [
    (re.compile(r"\bdatetime\.(?:datetime\.)?(?:now|utcnow|today)\s*\(|\bdate\.today\s*\("), "datetime.now()/today() is non-deterministic. Use workflow.now()."),
    (re.compile(r"\btime\.(?:time|time_ns|monotonic|perf_counter)\s*\("), "time.time() is non-deterministic. Use workflow.now()."),
    (re.compile(r"\btime\.sleep\s*\("), "time.sleep() blocks the event loop and is not durable. Use asyncio.sleep() / workflow.sleep()."),
    (re.compile(r"(?<![\w.])random\.\w+\s*\("), "random module is non-deterministic. Use workflow.random()."),
    (re.compile(r"\buuid\.uuid[14]\s*\("), "uuid.uuid4() is non-deterministic. Use workflow.uuid4()."),
    (re.compile(r"\b(?:requests|httpx|aiohttp|urllib\.request|urllib3)\b\.?"), "HTTP client used in workflow. All I/O must be in Activities."),
    (re.compile(r"(?<![\w.])open\s*\("), "File access in workflow. Move file I/O to Activities."),
    (re.compile(r"\bos\.(?:environ|getenv)\b"), "Environment read in workflow breaks replay. Pass config as workflow input."),
    (re.compile(r"\b(?:subprocess|threading\.Thread|multiprocessing)\b"), "Native processes/threads in workflow. Use Temporal primitives."),
]

JAVA_WORKFLOW_VIOLATIONS = [
    (re.compile(r"\bSystem\.(?:currentTimeMillis|nanoTime)\s*\("), "Use Workflow.currentTimeMillis()."),
    (re.compile(r"\b(?:Instant|LocalDateTime|LocalDate|ZonedDateTime|OffsetDateTime)\.now\s*\(|\bnew\s+Date\s*\(\s*\)"), "Use Workflow.currentTimeMillis()."),
    (re.compile(r"\bMath\.random\s*\(|\bnew\s+Random\s*\(|\bUUID\.randomUUID\s*\("), "Use Workflow.newRandom() / Workflow.randomUUID()."),
    (re.compile(r"\bThread\.sleep\s*\(|\bnew\s+Thread\s*\(|\bExecutors\.|\bCompletableFuture\."), "Use Workflow.sleep() / Async / Promise."),
    (re.compile(r"\b(?:HttpClient|RestTemplate|WebClient|OkHttpClient|JdbcTemplate|DriverManager)\b"), "I/O client in workflow. Move to an Activity."),
    (re.compile(r"\bSystem\.getenv\s*\("), "Environment read in workflow breaks replay. Pass config as input."),
]

GO_WORKFLOW_VIOLATIONS = [
    (re.compile(r"\btime\.Now\s*\("), "Use workflow.Now(ctx)."),
    (re.compile(r"\btime\.(?:Sleep|After|NewTimer|Tick)\s*\("), "Use workflow.Sleep / workflow.NewTimer."),
    (re.compile(r"\brand\.\w+\s*\("), "Use workflow.SideEffect for random values."),
    (re.compile(r"^\s*go\s+(?:func\b|\w+\s*\()", re.M), "Native goroutine in workflow. Use workflow.Go."),
    (re.compile(r"\bhttp\.\w+|\bsql\.Open\b"), "I/O in workflow. Move to an Activity."),
    (re.compile(r"\bos\.(?:Getenv|LookupEnv)\s*\("), "Environment read in workflow breaks replay."),
]


def strip_comments(text: str, lang: str) -> str:
    """Blank out comments while keeping line numbers stable."""
    keep_newlines = lambda m: re.sub(r"[^\n]", " ", m.group(0))
    if lang == "py":
        return re.sub(r"#[^\n]*", keep_newlines, text)
    text = re.sub(r"/\*.*?\*/", keep_newlines, text, flags=re.S)
    return re.sub(r"(?<![:\"'])//[^\n]*", keep_newlines, text)


def balanced(text: str, start: int, open_ch: str = "(", close_ch: str = ")") -> str:
    """Return the text from the first open_ch at/after start up to its matching close_ch."""
    i = text.find(open_ch, start)
    if i == -1:
        return ""
    depth = 0
    for j in range(i, len(text)):
        if text[j] == open_ch:
            depth += 1
        elif text[j] == close_ch:
            depth -= 1
            if depth == 0:
                return text[i:j + 1]
    return text[i:]


def line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


class QualityGate:
    def __init__(self, project_path: Path):
        self.project_path = project_path
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def error(self, code: str, msg: str, file: Path | None = None):
        self.errors.append(f"ERROR {code}{self._loc(file)}: {msg}")

    def warn(self, code: str, msg: str, file: Path | None = None):
        self.warnings.append(f"WARN {code}{self._loc(file)}: {msg}")

    def _loc(self, file: Path | None) -> str:
        if not file:
            return ""
        try:
            return f" [{file.relative_to(self.project_path).as_posix()}]"
        except ValueError:
            return f" [{file.name}]"

    # ---- file discovery
    def _rel_parts(self, f: Path) -> set[str]:
        return set(f.relative_to(self.project_path).parts)

    def sources(self) -> list[Path]:
        if not hasattr(self, "_sources"):
            self._sources = [f for f in self.project_path.rglob("*")
                             if f.is_file() and f.suffix in SRC_EXTS and not (self._rel_parts(f) & SKIP_DIRS)]
        return self._sources

    def is_test(self, f: Path) -> bool:
        name = f.name.lower()
        return bool(re.search(r"(\.test\.|\.spec\.|^test_|_test\.(py|go)$|tests?\.java$)", name)) or \
            bool(self._rel_parts(f) & {"test", "tests", "__tests__", "testing"})

    def read(self, f: Path) -> str:
        return f.read_text(encoding="utf-8", errors="replace")

    @staticmethod
    def lang(f: Path) -> str:
        return {".ts": "ts", ".js": "ts", ".mjs": "ts", ".py": "py", ".java": "java", ".go": "go"}[f.suffix]

    def workflow_regions(self, f: Path, text: str) -> list[tuple[int, str]]:
        """Return (offset, code) regions that are workflow code, per SDK."""
        lang = self.lang(f)
        if lang == "ts":
            if re.search(r"""from\s+['"]@temporalio/workflow['"]""", text) and \
                    not re.search(r"""from\s+['"]@temporalio/(?:worker|client|activity|testing)['"]""", text):
                return [(0, text)]
            return []
        if lang == "py":
            regions = []
            for m in re.finditer(r"^@workflow\.defn\b[^\n]*\n", text, re.M):
                body_start = m.end()
                # skip the class line itself, then stop at the next top-level statement
                nxt = re.search(r"\n(?=[^\s#\n])", text[body_start:])
                stop = body_start + nxt.start() if nxt else len(text)
                regions.append((m.start(), text[m.start():stop]))
            return regions
        if lang == "java":
            if re.search(r"@WorkflowImpl\b", text) or re.search(r"class\s+\w+\s+implements\s+[\w,\s]*Workflow\b", text):
                return [(0, text)]
            return []
        if lang == "go":
            regions = []
            for m in re.finditer(r"^func\s+[^\n]*\bworkflow\.Context\b[^\n]*\{", text, re.M):
                body = balanced(text, m.end() - 1, "{", "}")
                regions.append((m.start(), text[m.start():m.end() - 1] + body))
            return regions
        return []

    # ---- checks
    def run_all_checks(self) -> int:
        print(f"Running Temporal Quality Gate on project: {self.project_path}...")
        self.ran, self.skipped = [], []
        if not self.check_project_structure():
            self.skipped.append(("every check", "the project folder does not exist"))
            return self.summary()
        self.check_workflow_determinism()
        self.check_activity_timeouts()
        self.check_task_queues()
        self.check_handler_registration()
        self.check_test_coverage()
        self.ran += ["workflow determinism", "activity timeouts", "task queues", "handler registration", "test coverage"]
        return self.summary()

    def summary(self) -> int:
        print("\n--- Quality Gate Summary ---")
        print("Checks that RAN: " + (", ".join(getattr(self, "ran", [])) or "none"))
        print("Checks SKIPPED : " + ("; ".join(f"{n} ({why})" for n, why in getattr(self, "skipped", [])) or "none"))
        if self.warnings:
            print(f"Warnings ({len(self.warnings)}):")
            for w in self.warnings:
                print(f"  {w}")
        if self.errors:
            print(f"Errors ({len(self.errors)}):")
            for e in self.errors:
                print(f"  {e}")
            print("\nRESULT: FAILED (Quality gate blocked)")
            return 1
        print("RESULT: PASSED (All checks clean)")
        return 0

    def check_project_structure(self) -> bool:
        if not self.project_path.is_dir():
            self.error("MISSING_PROJECT", f"Project directory does not exist: {self.project_path}")
            return False
        self.wf_files = {}
        for f in self.sources():
            if self.is_test(f):
                continue
            text = strip_comments(self.read(f), self.lang(f))
            regions = self.workflow_regions(f, text)
            if regions:
                self.wf_files[f] = (text, regions)
        if not self.wf_files:
            self.error("NO_WORKFLOW_FILES", "No workflow code found (no @temporalio/workflow import, @workflow.defn, "
                                            "@WorkflowImpl, or func(ctx workflow.Context))")
        return True

    def check_workflow_determinism(self):
        rules = {"ts": TS_WORKFLOW_VIOLATIONS, "py": PY_WORKFLOW_VIOLATIONS,
                 "java": JAVA_WORKFLOW_VIOLATIONS, "go": GO_WORKFLOW_VIOLATIONS}
        for f, (text, regions) in self.wf_files.items():
            lang = self.lang(f)
            for offset, code in regions:
                for regex, msg in rules[lang]:
                    for m in regex.finditer(code):
                        self.error("DETERMINISM_VIOLATION", f"L{line_of(text, offset + m.start())}: {msg}", f)
            if lang == "ts":
                self._check_ts_global_fetch(f, text)

    def _check_ts_global_fetch(self, f: Path, text: str):
        # fetch(...) is only a violation when it is NOT an activity proxied into scope
        proxied = set()
        for m in re.finditer(r"const\s*\{([^}]*)\}\s*=\s*proxy(?:Local)?Activities", text):
            proxied |= {p.split(":")[-1].strip() for p in m.group(1).split(",") if p.strip()}
        if "fetch" in proxied:
            return
        for m in re.finditer(r"(?<![\w.])fetch\s*\(", text):
            self.error("DETERMINISM_VIOLATION", f"L{line_of(text, m.start())}: global fetch() in workflow. Move network calls to Activities.", f)

    def check_activity_timeouts(self):
        required = {
            "ts": (re.compile(r"\bproxy(?:Local)?Activities\s*(?:<[^>]*>)?\s*\("), ("startToCloseTimeout", "scheduleToCloseTimeout"), "("),
            "py": (re.compile(r"\b(?:execute|start)_(?:local_)?activity(?:_method|_class)?\s*\("), ("start_to_close_timeout", "schedule_to_close_timeout"), "("),
            "go": (re.compile(r"\bworkflow\.(?:Local)?ActivityOptions\s*\{"), ("StartToCloseTimeout", "ScheduleToCloseTimeout"), "{"),
        }
        for f in self.sources():
            if self.is_test(f):
                continue
            lang = self.lang(f)
            text = strip_comments(self.read(f), lang)
            if lang == "java":
                for m in re.finditer(r"\b(?:Local)?ActivityOptions\.newBuilder\s*\(", text):
                    chunk = text[m.start(): text.find(".build()", m.start()) + 1 or len(text)]
                    if not re.search(r"set(?:StartToClose|ScheduleToClose)Timeout", chunk):
                        self.error("MISSING_ACTIVITY_TIMEOUT", f"L{line_of(text, m.start())}: ActivityOptions without StartToClose/ScheduleToClose timeout", f)
                continue
            if lang not in required:
                continue
            regex, keys, opener = required[lang]
            for m in regex.finditer(text):
                if lang == "ts" and re.search(r"function\s+$", text[max(0, m.start() - 20):m.start()]):
                    continue
                args = balanced(text, m.end() - 1, opener, ")" if opener == "(" else "}")
                if not any(k in args for k in keys):
                    self.error("MISSING_ACTIVITY_TIMEOUT", f"L{line_of(text, m.start())}: activity call/options without {keys[0]} or {keys[1]}", f)

    def check_task_queues(self):
        worker_q, used_q = set(), set()
        worker_markers = re.compile(r"\bWorker\.create\s*\(|\bWorker\s*\(|\bworker\.New\s*\(|\bnewWorker\s*\(|@WorkflowImpl\s*\(")
        queue_res = [
            re.compile(r"""\btaskQueue\s*:\s*['"`]([\w.\-]+)['"`]"""),
            re.compile(r"""\btask_queue\s*=\s*['"]([\w.\-]+)['"]"""),
            re.compile(r"""\bTaskQueue\s*:\s*"([\w.\-]+)\""""),
            re.compile(r"""\bworker\.New\s*\(\s*\w+\s*,\s*"([\w.\-]+)\""""),
            re.compile(r"""\bnewWorker\s*\(\s*"([\w.\-]+)\""""),
            re.compile(r"""\btaskQueues\s*=\s*\{?\s*"([\w.\-]+)\""""),
            re.compile(r"""\bsetTaskQueue\s*\(\s*"([\w.\-]+)\""""),
        ]
        for f in self.sources():
            if self.is_test(f):
                continue
            text = strip_comments(self.read(f), self.lang(f))
            found = {m.group(1) for r in queue_res for m in r.finditer(text)}
            (worker_q if worker_markers.search(text) else used_q).update(found)
        if not worker_q:
            self.warn("NO_WORKER_QUEUE", "No literal task queue found in worker code (constants are not resolved); queue alignment not verified")
            return
        for q in sorted(used_q - worker_q):
            self.error("TASK_QUEUE_MISMATCH", f"Task queue '{q}' is used by a client/workflow but no worker polls it (workers: {sorted(worker_q)})")

    def check_handler_registration(self):
        for f, (text, _) in self.wf_files.items():
            if self.lang(f) != "ts":
                continue
            for m in re.finditer(r"\b(?:export\s+)?const\s+(\w+)\s*=\s*define(Signal|Query|Update)\b", text):
                var, kind = m.group(1), m.group(2)
                if not re.search(rf"\bsetHandler\s*\(\s*{re.escape(var)}\b", text):
                    self.error("UNREGISTERED_HANDLER", f"L{line_of(text, m.start())}: {kind} '{var}' is defined but never registered with setHandler()", f)

    def check_test_coverage(self):
        tests = [t for t in self.sources() if self.is_test(t)]
        if not tests:
            self.warn("NO_TESTS_FOUND", "No test files detected. Temporal workflows must be tested with time-skipping and replay.")
            return
        content = "\n".join(self.read(t) for t in tests)
        if not re.search(r"TestWorkflowEnvironment|WorkflowEnvironment|TestWorkflowExtension|TestWorkflowRule|WorkflowTestSuite", content):
            self.warn("NO_TEST_ENVIRONMENT", "Tests do not use a Temporal test environment (time-skipping / local).")
        if not re.search(r"runReplayHistor|Replayer\b|WorkflowReplayer|NewWorkflowReplayer|replayWorkflowExecution", content):
            self.warn("NO_REPLAY_TEST", "No replay test found. Add one before changing workflow code with running executions.")


def main():
    parser = argparse.ArgumentParser(description="Temporal Quality & Determinism Gate.")
    parser.add_argument("--project", required=True, help="Path to the generated project directory (projects/<slug>)")
    args = parser.parse_args()
    return QualityGate(Path(args.project)).run_all_checks()


if __name__ == "__main__":
    sys.exit(main())
