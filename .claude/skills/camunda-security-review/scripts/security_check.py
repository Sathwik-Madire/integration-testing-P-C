#!/usr/bin/env python3
"""Security scorecard for Orkest AI: a fixed OWASP ASVS 4.0.3 (level 1 areas) and OWASP Top 10 for LLM Applications 2025 checklist.

Every item is judged by running something: a live probe of the Studio app (in-process, spare loopback port, temporary
folders), the repository's own policy and document-guard code, a real `npm audit` and `pip-audit`, or a search over the
generated-app templates. Nothing is trusted from documentation. The script changes nothing in the repository.

Rules that keep the number honest:
  * percent = pass / (pass + fail); not-applicable items are never counted and need a written reason;
  * an item that cannot be evaluated (a probe that did not run, an audit without network, a missing file) is a FAIL
    with the reason "could not verify", never a silent pass;
  * a pass without evidence is a fail.

Usage:  python .claude/skills/camunda-security-review/scripts/security_check.py [--json] [--no-audit] [--work-dir DIR] [--root DIR]
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable, Iterable
from urllib.parse import urlparse
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

COULD_NOT_VERIFY = "could not verify"
STATUSES = ("pass", "fail", "not-applicable")
SCOPES = ("studio", "tooling", "generated-app")
FORMULA = (
    "percent = pass / (pass + fail), rounded to one decimal; not-applicable is never counted; "
    "an item that could not be verified counts as fail"
)
REPO = Path(__file__).resolve().parents[4]


# ----------------------------------------------------------------------------------------------- model
@dataclass
class Item:
    id: str
    framework: str
    scope: str
    title: str
    status: str
    evidence: str
    reason: str = ""
    underlying: str = ""  # the result of the real check; differs from status only for an item accepted by owner decision


@dataclass
class Outcome:
    status: str
    evidence: str = ""
    reason: str = ""


def ok(evidence: str) -> Outcome:
    return Outcome("pass", evidence)


def bad(evidence: str) -> Outcome:
    return Outcome("fail", evidence)


def na(reason: str, evidence: str = "") -> Outcome:
    return Outcome("not-applicable", evidence, reason)


class Unverifiable(Exception):
    """Raised when a check cannot look at what it needs to; the item fails as 'could not verify'."""


@dataclass
class Check:
    id: str
    framework: str
    scope: str
    title: str
    fn: Callable[["Context"], Outcome]
    accepted: str = ""  # written owner decision; the item is reported not-applicable with this reason but still evaluated


@dataclass
class Context:
    root: Path
    probes: object
    audit: bool = True
    work_dir: Path = field(default_factory=lambda: Path(tempfile.gettempdir()))


def percentage(passed: int, failed: int) -> float | None:
    total = passed + failed
    return None if total == 0 else round(100 * passed / total, 1)


def _count(items: Iterable[Item]) -> dict:
    items = list(items)
    p = sum(i.status == "pass" for i in items)
    f = sum(i.status == "fail" for i in items)
    n = sum(i.status == "not-applicable" for i in items)
    # The same items scored by their real result, so a decision that accepts a risk never hides it.
    real = [i.underlying or i.status for i in items]
    rp, rf = real.count("pass"), real.count("fail")
    accepted = sum(bool(i.underlying) and i.underlying != i.status for i in items)
    return {"pass": p, "fail": f, "not_applicable": n, "percent": percentage(p, f), "accepted": accepted, "percent_if_counted": percentage(rp, rf)}


def summarise(items: Iterable[Item]) -> dict:
    items = list(items)
    return {
        "studio_tooling": _count(i for i in items if i.scope in ("studio", "tooling")),
        "generated_app": _count(i for i in items if i.scope == "generated-app"),
        "overall": _count(items),
    }


def _fail(check: Check, why: str) -> Item:
    return Item(check.id, check.framework, check.scope, check.title, "fail", f"{COULD_NOT_VERIFY}: {why}")


def evaluate(check: Check, ctx: Context | None) -> Item:
    """Runs one check and applies the fail-closed rules, then the owner's acceptance decision, if any. Never raises."""
    item = _evaluate(check, ctx)
    item.underlying = item.status
    if check.accepted:
        item.status, item.reason = "not-applicable", check.accepted
    return item


def _evaluate(check: Check, ctx: Context | None) -> Item:
    if not check.framework.strip() or check.scope not in SCOPES:
        return _fail(check, "invalid check definition (framework or scope)")
    try:
        out = check.fn(ctx)
    except Unverifiable as e:
        return _fail(check, str(e))
    except Exception as e:  # noqa: BLE001 - any failure to run a check must fail it
        return _fail(check, f"{type(e).__name__}: {e}")
    if not isinstance(out, Outcome):
        return _fail(check, "the check returned no result")
    if out.status not in STATUSES:
        return _fail(check, f"unknown status {out.status!r}")
    if out.status == "pass" and not out.evidence.strip():
        return _fail(check, "a pass needs evidence and there was none")
    if out.status == "not-applicable" and not out.reason.strip():
        return _fail(check, "not-applicable needs a written reason and there was none")
    return Item(check.id, check.framework, check.scope, check.title, out.status, out.evidence, out.reason)


# ----------------------------------------------------------------------------------------------- live probes
PROBE_SCRIPT = _SKILLS / "camunda-security-review" / "scripts" / "security_probe" / "studio_probe.mts"


def parse_probe_output(text: str) -> dict:
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, TypeError) as e:
        raise ValueError(f"probe output is not JSON ({e})") from e
    if not isinstance(data, dict):
        raise ValueError("probe output is not an object")
    if "__fatal" in data:
        raise ValueError(str(data["__fatal"].get("evidence", "probe aborted")))
    for key, value in data.items():
        if not (isinstance(value, dict) and isinstance(value.get("ok"), bool) and isinstance(value.get("evidence"), str)):
            raise ValueError(f"probe {key!r} has the wrong shape")
    return data


def run_studio_probes(root: Path) -> dict:
    node = shutil.which("node")
    studio = root / "apps" / "studio"
    tsx = studio / "node_modules" / "tsx" / "dist" / "cli.mjs"
    script = root / PROBE_SCRIPT
    if not node:
        raise RuntimeError("node was not found on PATH")
    if not tsx.is_file():
        raise RuntimeError("apps/studio dependencies are not installed (run npm install in apps/studio)")
    if not script.is_file():
        raise RuntimeError(f"{PROBE_SCRIPT} is missing")
    proc = subprocess.run([node, str(tsx), str(script)], cwd=studio, capture_output=True, text=True, timeout=300, encoding="utf-8", errors="replace")
    return parse_probe_output(proc.stdout)


class ProbeResults:
    """Runs the probe once, on first use. A failure is remembered and raised for every item that needs a probe."""

    def __init__(self, loader: Callable[[], dict]):
        self._loader = loader
        self._data: dict | None = None
        self._error: Exception | None = None

    def get(self, key: str):
        if self._data is None and self._error is None:
            try:
                self._data = self._loader()
            except Exception as e:  # noqa: BLE001
                self._error = e
        if self._error is not None:
            raise self._error
        return (self._data or {}).get(key)


def probe_check(*keys: str) -> Callable[[Context], Outcome]:
    """Passes only when every named probe ran and held; the evidence is the probes' own output."""

    def fn(ctx: Context) -> Outcome:
        parts: list[str] = []
        good = True
        for key in keys:
            data = ctx.probes.get(key)
            if data is None:
                return bad(f"{COULD_NOT_VERIFY}: probe '{key}' returned no result")
            good = good and data["ok"]
            parts.append(data["evidence"])
        return Outcome("pass" if good else "fail", " || ".join(parts))

    return fn


# ----------------------------------------------------------------------------------------------- file search helpers
def files_matching(ctx: Context, patterns: Iterable[str], exclude: Iterable[str] = ()) -> list[Path]:
    out: list[Path] = []
    for pattern in patterns:
        for p in ctx.root.glob(pattern):
            rel = p.relative_to(ctx.root).as_posix()
            if p.is_file() and not any(fnmatch.fnmatch(rel, e) for e in exclude) and p not in out:
                out.append(p)
    if not out:
        raise Unverifiable(f"no files matched {', '.join(patterns)}, so there was nothing to inspect")
    return sorted(out)


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8", errors="replace")


def grep(ctx: Context, files: list[Path], pattern: str, flags: int = 0, code_only: bool = False) -> list[str]:
    """Matching lines as 'relative/path:line: text' (text shortened). `code_only` skips comment lines (// and block comments)."""
    rx = re.compile(pattern, flags)
    hits: list[str] = []
    for p in files:
        for n, line in enumerate(read(p).splitlines(), 1):
            if code_only and line.lstrip().startswith(("//", "*", "/*")):
                continue
            if rx.search(line):
                hits.append(f"{p.relative_to(ctx.root).as_posix()}:{n}: {line.strip()[:110]}")
    return hits


def code_lines(ctx: Context, files: list[Path], pattern: str) -> list[tuple[str, int, str]]:
    """Every line of code (comment lines left out) that matches, whole, as (relative path, line number, stripped text): for rules that judge the line itself."""
    rx = re.compile(pattern)
    return [(p.relative_to(ctx.root).as_posix(), n, line.strip())
            for p in files for n, line in enumerate(read(p).splitlines(), 1)
            if not line.lstrip().startswith(("//", "*", "/*")) and rx.search(line)]


def missing_rules(ctx: Context, rel: str, rules: list) -> list[str]:
    """What the file `rel` no longer holds of `rules`: each a pattern that must be there, or (pattern, n) that must be there exactly n times."""
    path = ctx.root / rel
    if not path.is_file():
        return [f"{rel} is missing"]
    text = read(path)
    out = []
    for rule in rules:
        pattern, wanted = rule if isinstance(rule, tuple) else (rule, None)
        found = len(re.findall(pattern, text, re.M))
        if (found == 0) if wanted is None else (found != wanted):
            out.append(f"{rel} no longer holds its rule /{pattern[:70]}/" + ("" if wanted is None else f" exactly {wanted} time(s), found {found}"))
    return out


def unlisted_lines(hits: list[tuple[str, int, str]], allowed: dict[str, list[str]], whole: bool = False) -> list[str]:
    """The hits that no allowed pattern of their file covers. Each pattern covers one line only, so a second line written like an allowed one is still found."""
    left = {rel: list(patterns) for rel, patterns in allowed.items()}
    out = []
    for rel, n, line in hits:
        match = next((p for p in left.get(rel, []) if (re.fullmatch if whole else re.search)(p, line)), None)
        if match is None:
            out.append(f"{rel}:{n}: {line[:110]}")
        else:
            left[rel].remove(match)
    return out


def searched(ctx: Context, files: list[Path]) -> str:
    return f"{len(files)} file(s) searched ({', '.join(sorted({p.relative_to(ctx.root).parts[0] + '/...' for p in files}))})"


STUDIO_SERVER = ["apps/studio/server/src/**/*.ts"]
STUDIO_WEB = ["apps/studio/web/src/**/*.ts", "apps/studio/web/src/**/*.tsx"]
WEB_EXCLUDE = ["*.test.ts", "*.test.tsx", "*/test-setup.ts"]
TEMPLATES = {
    "api": ".claude/skills/new-api/**/*.md",
    "springboot": ".claude/skills/new-springboot-app/**/*.md",
    "database": ".claude/skills/new-database/**/*.md",
    "react": ".claude/skills/new-react-app/**/*.md",
}


def templates(ctx: Context, *names: str) -> list[Path]:
    return files_matching(ctx, [TEMPLATES[n] for n in (names or TEMPLATES)])


# ----------------------------------------------------------------------------------------------- Studio static checks
def bind_check(ctx: Context) -> Outcome:
    out = probe_check("bind_loopback")(ctx)
    # The listen call lives in the entry file (main.ts today, server.ts before); the check follows it, whichever file holds it.
    server = files_matching(ctx, ["apps/studio/server/src/main.ts", "apps/studio/server/src/server.ts"])
    config = files_matching(ctx, ["apps/studio/server/src/config.ts"])
    listen = grep(ctx, server, r"\.listen\(\s*cfg\.port\s*,\s*cfg\.host")
    # Every value ever given to `host` must be the loopback address, written out or through the one constant that holds it.
    text = read(config[0])
    values = [v.strip() for v in re.findall(r"\bhost\s*:\s*([^,;}\n]+)", text) if v.strip() != "string"]
    constant = bool(re.search(r"^export const LOOPBACK_HOST\s*=\s*(['\"])127\.0\.0\.1\1;", text, re.M))
    loopback = {"'127.0.0.1'", '"127.0.0.1"'} | ({"LOOPBACK_HOST"} if constant else set())
    fixed = grep(ctx, config, r"\bhost\s*:\s*(?!string\b)\S") if values and all(v in loopback for v in values) else []
    if not listen or not fixed:
        return bad(f"{out.evidence} || source: listen(cfg.port, cfg.host) found={bool(listen)}, host fixed to 127.0.0.1 found={bool(fixed)}")
    return Outcome(out.status, f"{out.evidence} || {listen[0]} || {fixed[0]}")


def no_raw_html_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, STUDIO_WEB, WEB_EXCLUDE)
    hits = grep(ctx, files, r"dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|rehype-raw|\bdocument\.write\(")
    return bad("; ".join(hits[:5])) if hits else ok(f"no raw-HTML rendering API in {searched(ctx, files)}")


def graph_sandbox_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, ["apps/studio/server/src/app.ts"])
    hits = grep(ctx, files, r"GRAPH_CSP\s*=")
    block = read(files[0])
    m = re.search(r"const GRAPH_CSP\s*=\s*\n?\s*(['\"`])(.+?)\1", block, re.S)
    if not m:
        raise Unverifiable("GRAPH_CSP definition not found")
    policy = m.group(2)
    # The header must be set by the graph page's own route, in either quote style.
    route = re.search(r"api\.get\(\s*(['\"])/projects/:slug/graph\1(.*?)(?=\n\s*api\.|\Z)", block, re.S)
    served = bool(route and re.search(r"setHeader\(\s*(['\"])Content-Security-Policy\1\s*,\s*GRAPH_CSP\s*\)", route.group(2)))
    good = policy.startswith("sandbox") and "allow-same-origin" not in policy and "default-src 'none'" in policy and served
    return Outcome("pass" if good else "fail", f"{hits[0] if hits else 'GRAPH_CSP'} -> {policy[:120]}; served with the graph page: {served}")


def no_shell_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, STUDIO_SERVER)
    hits = grep(ctx, files, r"shell:\s*true|(?<![.\w])exec(?:Sync)?\(|import\s*\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*'node:child_process'", code_only=True)
    return bad("; ".join(hits[:5])) if hits else ok(f"no shell:true, exec or execSync in {searched(ctx, files)} (children are started with spawn and an argument list)")


SECURITY_ENGINES_JS = ("const {ENGINES}=require(process.argv[1]);"
                       "console.log(JSON.stringify(Object.fromEntries(Object.entries(ENGINES).filter(([,e])=>e.completionGates&&e.completionGates.security)"
                       ".map(([k,e])=>[k,{stage:e.stages.some((s)=>s.id==='security'),script:e.completionGates.security.script}]))))")


def engines_with_security_gate(engine_js: Path) -> dict | None:
    """The engines whose registry entry has a completion gate for the security stage, read by loading engine.js (never by searching its text). None when it cannot be loaded."""
    node = shutil.which("node")
    if not node:
        return None
    try:
        done = subprocess.run([node, "-e", SECURITY_ENGINES_JS, str(engine_js)], capture_output=True, text=True, timeout=60, encoding="utf-8", errors="replace")
        return json.loads(done.stdout) if done.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def security_stage_check(ctx: Context) -> Outcome:
    """Every build engine reviews the finished application (Stage 7b) with a gate that must pass, and the scanner makes no network call."""
    engine = files_matching(ctx, [".claude/skills/orkest-core/scripts/generation-state/engine.js"])
    gate = files_matching(ctx, [".claude/skills/camunda-security-review/scripts/security_gate.py"])
    scripts = files_matching(ctx, [".claude/skills/camunda-security-review/scripts/*.py"], ["*/security_check.py"])  # the checker itself only parses addresses (urllib.parse)
    gated = engines_with_security_gate(engine[0]) if engine else None
    registered = bool(gated) and "camunda" in gated and all(g["stage"] and g["script"][-1] == "security_gate.py" for g in gated.values())
    online = grep(ctx, scripts + gate, r"^\s*(import|from)\s+(urllib|requests|socket|http\.client|httpx|ftplib|smtplib)\b", code_only=True)
    opt_in = any("NETWORK_TOOLS" in read(p) for p in scripts if p.name == "run_all.py")
    if not registered:
        return bad("the engine registry has no security stage with a completion gate for the build engine")
    if online or not opt_in:
        return bad("; ".join(online[:5]) or "the online lookups (osv-scanner, trivy) are not behind an opt-in")
    return ok("engine.js gives the Camunda build engine a security stage whose completion runs .claude/skills/camunda-security-review/scripts/security_gate.py; "
              f"{len(scripts)} scanner script(s) import no network library and the online lookups run only with --network-tools")


def no_eval_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, STUDIO_SERVER + STUDIO_WEB, WEB_EXCLUDE)
    hits = grep(ctx, files, r"(?<![.\w])eval\(|new\s+Function\(")
    return bad("; ".join(hits[:5])) if hits else ok(f"no eval() or new Function() in {searched(ctx, files)}")


# Whatever opens a connection, or hands the global fetch to something that will.
OUTBOUND = (r"(?<![.\w])fetch\(|\bfetchImpl\(|(?:\?\?|=)\s*fetch\b(?!\()|[(,:]\s*fetch\s*[,)}]|globalThis\.fetch|https?\.(?:get|request)\(|"
            r"\bnet\.(?:connect|createConnection)\(|new\s+(?:net\.Socket|WebSocket|EventSource)\(|from\s+'node:(?:https|http2|tls|dgram)'|axios|undici|node-fetch")

_SRC = "apps/studio/server/src/"
_NO_REDIRECT = r"redirect: 'error'"
_DEFAULT_FETCH = r"\(u, i\) => fetch\(u, i\)"
# Studio's outbound calls, all of them: file -> (where they go, one pattern for each line that may open a connection, what must keep holding that destination).
OUTBOUND_CALLS: dict[str, tuple[str, list[str], dict[str, list]]] = {
    _SRC + "live.ts": ("GET health check of the running application's loopback addresses, body thrown away",
        [r"http\.request\(url, \{ method: 'GET'"],
        {_SRC + "live.ts": [r"LOCAL_HOSTS = new Set\(\['localhost', '127\.0\.0\.1', '\[::1\]'\]\)", r"url\.protocol === 'http:' && LOCAL_HOSTS\.has\(url\.hostname\)"]}),
    _SRC + "models.ts": ("the model list of a listed provider (judged by S49)",
        [r"await fetch\(url, \{.*" + _NO_REDIRECT], {}),
    _SRC + "camunda-hub.ts": ("the person's Camunda Hub catalog at fixed https://login.cloud.camunda.io and https://hub.camunda.io addresses",
        [_DEFAULT_FETCH, r"await fetchImpl\(url, \{ \.\.\.init, method, " + _NO_REDIRECT],
        {_SRC + "camunda-hub.ts": [r"if \(!isAllowed\(method, url\)\) throw", r"^const TOKEN_URL = 'https://login\.cloud\.camunda\.io/oauth/token';",
                                   r"^const API_BASE = 'https://hub\.camunda\.io/api/v2';", r"return method === 'GET' && url\.startsWith\(FILES\) && KEY\.test\("]}),
    _SRC + "marketplace.ts": ("Camunda's public index of built-in connectors and the template files it pins (JSON data, nothing is run)",
        [_DEFAULT_FETCH, _DEFAULT_FETCH, r"await fetchImpl\(url, \{ method: 'GET', " + _NO_REDIRECT],
        {_SRC + "marketplace.ts": [r"const allowed = url === INDEX_URL \|\| REF\.test\(url\);\s*\n\s*if \(!allowed\) throw",
                                   r"^const INDEX_URL = 'https://marketplace\.cloud\.camunda\.io/", r"^const REF = /\^https:\\/\\/raw\\\.githubusercontent\\\.com\\/camunda\\/connectors\\/"]}),
    _SRC + "community-marketplace.ts": ("the public Camunda Marketplace listing and the .json template files it names on raw.githubusercontent.com (data, nothing is run)",
        [_DEFAULT_FETCH, r"await fetchImpl\(url, \{ method: 'GET', " + _NO_REDIRECT],
        {_SRC + "community-marketplace.ts": [r"if \(!url\.startsWith\(`\$\{SITE\}/api/`\) && !TEMPLATE_FILE\.test\(url\)\) throw",
                                             r"^const SITE = 'https://marketplace\.camunda\.com';", r"^const TEMPLATE_FILE = /\^https:\\/\\/raw\\\.githubusercontent\\\.com\\/"]}),
    _SRC + "camunda-restart.ts": ("whether the local Camunda is up: loopback GET",
        [r"await fetch\(topologyUrlFor\(port\), \{ " + _NO_REDIRECT],
        {_SRC + "camunda-restart.ts": [r"topologyUrlFor = \(port: number\): string => `http://\$\{LOOPBACK_HOST\}:"]}),
    _SRC + "runtime.ts": ("whether the local runtime is up and its port taken: loopback only",
        [r"await fetch\(`http://\$\{LOOPBACK_HOST\}:.*" + _NO_REDIRECT, r"net\.connect\(\{ host: LOOPBACK_HOST, port \}\)"],
        {_SRC + "runtime.ts": [r"^import \{[^}]*\bLOOPBACK_HOST\b[^}]*\} from '\./config\.js';"]}),
    _SRC + "doctor.ts": ("whether Studio itself already answers: GET /api/health on its own loopback address",
        [r"await fetch\(`http://\$\{host.*:\$\{port\}/api/health`, \{ " + _NO_REDIRECT],
        {_SRC + "doctor.ts": [r"defaultStudioAnswers\)\(cfg\.port, cfg\.host\)"]}),
    _SRC + "openbao/client.ts": ("the secret store on this computer; an address that is not loopback is refused",
        [r"fetchImpl: typeof fetch = fetch\b", r"this\.fetchImpl\(`\$\{this\.config\.address\}/v1/"],
        {_SRC + "openbao/client.ts": [_NO_REDIRECT, r"const hosts = raw\.localHosts;",
                                      r"!hosts\.includes\(url\.hostname\)", r"address: url\.origin,"]}),
    _SRC + "auth/http.ts": ("the identity provider the site named in configuration/auth.json: https (a plain http address only on this computer), the certificate checked against the configured authority file, no redirect followed; its endpoints must sit on the issuer's own site",
        [r"import https from 'node:https';"],
        {_SRC + "auth/jwks.ts": [r"url\.origin !== origin", r"isSecureUrl\(url\)"],
         _SRC + "auth/config.ts": [r"export function isSecureUrl", r"url\.protocol === 'https:' \|\| \(url\.protocol === 'http:' && isLoopbackHost\(url\.hostname\)\)"]}),
    _SRC + "custom-model.ts": ("Check the connection, to the person's own model server at the checked address they typed (any host, by design; the route needs the person's proof, S53)",
        [r"const fetchImpl = deps\.fetchImpl \?\? fetch;", r"await fetchImpl\(url, \{ \.\.\.init, " + _NO_REDIRECT],
        {_SRC + "custom-model.ts": [r"cleanBaseUrl\(body\.baseUrl\)", (r"await call\(fetchImpl, ", 2), (r"await call\(fetchImpl, `\$\{input\.baseUrl\}/", 2)]}),
    _SRC + "routes-pega.ts": ("the Pega to Camunda service: this computer, or the address the person sets as PEGA_SERVICE_URL",
        [r"const f = deps\.fetchImpl \?\? fetch;"],
        {_SRC + "routes-pega.ts": [(r"(?<![.\w])f\(", 1), r"await f\(url\(slug, tail\), \{.*" + _NO_REDIRECT,
                                   r"const url = \(slug: string, tail: string\): string => `\$\{deps\.baseUrl\}/v1/projects/"],
         _SRC + "app.ts": [r"baseUrl: \(env\.PEGA_SERVICE_URL \?\? `http://127\.0\.0\.1:"]}),
    _SRC + "openbao/central-transport.ts": ("the shared vault at the one https address named in configuration/openbao.json (host and port only, no login in it), the certificate checked against the configured authority file, TLS 1.2 or newer, no redirect followed",
        [r"import https from 'node:https';", r"const outgoing = https\.request\(\{"],
        {_SRC + "openbao/central-transport.ts": [r"if \(url\.protocol !== 'https:'\) \{ reject\(new TransportError\('untrusted'\)\)", r"rejectUnauthorized: true,", r"minVersion: MIN_TLS,"],
         _SRC + "openbao/central-config.ts": [r"url\.protocol !== 'https:'\) throw new CentralConfigError\('The shared vault address must start with https://",
                                              r"The shared vault address must not hold a user name or password", r"The shared vault address is only the host and port, nothing after it"]}),
}


def no_network_client_check(ctx: Context) -> Outcome:
    """Every line of Studio's server that can open a connection is one of OUTBOUND_CALLS, and what limits its destination is still there."""
    files = files_matching(ctx, STUDIO_SERVER)
    hits = code_lines(ctx, files, OUTBOUND)
    probe = ctx.probes.get("outbound_loopback_only")
    if probe is None:
        return bad(f"{COULD_NOT_VERIFY}: probe 'outbound_loopback_only' returned no result")
    unexpected = unlisted_lines(hits, {rel: calls for rel, (_why, calls, _rules) in OUTBOUND_CALLS.items()})
    if unexpected:
        return bad(f"an outbound call exists that is not on the list: {'; '.join(unexpected[:4])}")
    used = sorted({rel for rel, _n, _line in hits})
    broken = [m for rel in used for target, rules in OUTBOUND_CALLS[rel][2].items() for m in missing_rules(ctx, target, rules)]
    if broken:
        return bad("; ".join(broken[:4]))
    listed = "; ".join(f"{rel.removeprefix(_SRC)}: {OUTBOUND_CALLS[rel][0]}" for rel in used)
    return Outcome("pass" if probe["ok"] else "fail", f"{len(hits)} listed call line(s) in {len(used)} file(s) of {searched(ctx, files)}, each held to its destination -> {listed or 'none'} || {probe['evidence']}")


def model_lookup_check(ctx: Context) -> Outcome:
    """The agentic popup's model list is Studio's one call to the internet: one fetch, fixed provider hosts, no redirect, no write, no log."""
    models = files_matching(ctx, ["apps/studio/server/src/models.ts"])
    registry = files_matching(ctx, [".claude/skills/orkest-core/scripts/llm-providers.json"])
    text = read(models[0])
    problems: list[str] = []
    fetches = len(re.findall(r"(?<![.\w])fetch\(", text))
    if fetches != 1:
        problems.append(f"expected exactly one fetch call, found {fetches}")
    if not re.search(r"redirect:\s*['\"]error['\"]", text):
        problems.append("redirects are not refused (the key could be forwarded to another address)")
    hits = grep(ctx, models, r"writeFile|appendFile|createWriteStream|\bfs\.\w*[wW]rite|console\.|process\.std(?:out|err)")
    if hits:
        problems.append(f"writes or logs: {'; '.join(hits[:3])}")
    for provider in json.loads(read(registry[0]))["providers"]:
        url = urlparse(provider["modelsUrl"])
        if provider.get("local"):
            if url.hostname not in ("localhost", "127.0.0.1", "::1"):
                problems.append(f"{provider['id']} is marked local but its address is not loopback")
        elif url.scheme != "https":
            problems.append(f"{provider['id']} is called over {url.scheme}, not https")
    if problems:
        return bad("; ".join(problems))
    n = len(json.loads(read(registry[0]))["providers"])
    return ok(f"models.ts has one fetch, refuses redirects, writes and logs nothing; all {n} provider addresses come from .claude/skills/orkest-core/scripts/llm-providers.json (https, or loopback for the local one)")


PROVIDER_NAME_FIELDS = {"provider", "model", "secretName", "baseUrl"}


def model_provider_name_problems(ctx: Context, engine: str) -> list[str]:
    """The model-provider lists (default list in settings, a project's order, the state's providers[]) hold names only: the type has
    four fields, the server whitelist is the same four, a pasted key is refused as a name, and a saved list is cut down to them."""
    problems: list[str] = []
    types = read(files_matching(ctx, ["apps/studio/shared/types.ts"])[0])
    body = re.search(r"export interface AgenticProvider [{](.*?)^[}]", types, re.S | re.M)
    if not body:
        problems.append("shared/types.ts has no AgenticProvider type for a model provider")
    else:
        extra = sorted(set(re.findall(r"(\w+)\??\s*:", body.group(1))) - PROVIDER_NAME_FIELDS)
        if extra:
            problems.append(f"AgenticProvider holds {extra}: only provider, model, secretName and baseUrl may be kept")
    agentic = read(files_matching(ctx, ["apps/studio/server/src/agentic.ts"])[0])
    fields = re.search(r"PROVIDER_FIELDS = new Set\(\[(.*?)\]\)", agentic)
    listed = set(re.findall(r"['\"](\w+)['\"]", fields.group(1))) if fields else set()
    if listed != PROVIDER_NAME_FIELDS:
        problems.append(f"agentic.ts accepts provider fields {sorted(listed)}, expected exactly {sorted(PROVIDER_NAME_FIELDS)}")
    if "isKeyLike" not in agentic:
        problems.append("agentic.ts no longer refuses a key typed where the secret name goes")
    if "looksLikeKey" not in engine:
        problems.append("engine.js no longer refuses a key typed as a secret name")
    if "lenientProviders" not in read(files_matching(ctx, ["apps/studio/server/src/settings.ts"])[0]):
        problems.append("settings.ts does not cut a saved provider list down to names (lenientProviders)")
    return problems


KEY_SAVER_FILE = "apps/studio/server/src/openbao/keys.ts"
# The one-time move tool (npm run secrets:move:apply) may REMOVE a variable from the Windows user environment, only after it was read back from the secret store
# and the person typed yes; it may never set one to a value.
MOVE_TOOL_FILE = "apps/studio/server/src/openbao/move.ts"
ENV_WRITE = r"SetEnvironmentVariable|(?<![.\w])setx\b|process\.env(?:\[[^\]]+\]|\.\w+)\s*=(?!=)|\breg(?:\.exe)?\W+add\b|putenv"


def key_saver_check(ctx: Context) -> Outcome:
    """No Studio code writes an environment variable, and 'Save key on this computer' saves only to the secret store. Statically: nothing writes a
    variable, the saver allow-lists the name, saves through the store and into no file, never logs and answers no value. Live: the probe sends an
    arbitrary name and a valid one to the real routes with a fake writer, and a valid one with no secret store at all."""
    saver = files_matching(ctx, [KEY_SAVER_FILE])[0]
    studio = files_matching(ctx, STUDIO_SERVER)
    text = read(saver)
    problems: list[str] = []
    writes = grep(ctx, [f for f in studio if f.relative_to(ctx.root).as_posix() != MOVE_TOOL_FILE], ENV_WRITE, code_only=True)
    writes += [line for line in grep(ctx, [f for f in studio if f.relative_to(ctx.root).as_posix() == MOVE_TOOL_FILE], ENV_WRITE, code_only=True) if "$null" not in line]
    if writes:
        problems.append(f"an environment variable is written: {'; '.join(writes[:3])}")
    if "isSavableKeyName" not in text or not re.search(r"SECRET_NAME\.test\(", text) or not re.search(r"registerKeySaveRoutes[\s\S]*knownName", text):
        problems.append("keys.ts does not allow-list the name (isSavableKeyName with the secret-name rule) before saving")
    if "saveShared(" not in text:
        problems.append("keys.ts does not save the key to the secret store")
    if re.search(r"writeFile|appendFile|createWriteStream", text):
        problems.append("keys.ts writes a file")
    if re.search(r"console\.|process\.std(?:out|err)", text):
        problems.append("keys.ts logs")
    if re.search(r"res\.(?:json|send)\([^)]*\bvalue\b", text):
        problems.append("a response could carry the value")
    data = ctx.probes.get("key_saver")
    if data is None:
        return bad(f"{COULD_NOT_VERIFY}: probe 'key_saver' returned no result")
    if problems or not data["ok"]:
        return bad("; ".join(problems + ([data["evidence"]] if not data["ok"] else [])))
    return ok(f"no Studio file writes an environment variable ({searched(ctx, studio)}); the key saver allow-lists the name, saves only to the secret store, logs nothing and answers no value || {data['evidence']}")


# The only other lines that may name an `apiKey`: neither holds a key a person typed in the agentic popup. Matched against the whole line.
OTHER_KEY_LINES = {
    # OpenCode's configuration names the variable that holds the key; the text is a placeholder, never the value.
    "apps/studio/server/src/custom-model-run.ts": [r"if \(model\.keyEnvName\) options\.apiKey = `\{env:\$\{model\.keyEnvName\}\}`;"],
}


def key_not_persisted_check(ctx: Context) -> Outcome:
    """An API key typed in the agentic popup exists only in the model-list lookup and its route, never in state, settings, types or the project store."""
    files = [f for f in files_matching(ctx, STUDIO_SERVER + ["apps/studio/shared/types.ts"]) if f.name not in ("models.ts", "app.ts")]
    named = code_lines(ctx, files, r"\bapiKey\b")
    hits = unlisted_lines(named, OTHER_KEY_LINES, whole=True)
    route = [line for line in grep(ctx, files_matching(ctx, ["apps/studio/server/src/app.ts"]), r"\bapiKey\b") if re.search(r"store\.|writeSettings|say\(|hub\.|console\.|\bfs\.", line)]
    engine = read(files_matching(ctx, [".claude/skills/orkest-core/scripts/generation-state/engine.js"])[0])
    problems = hits[:4] + route[:2]
    if "agentic-api-key" not in engine:
        problems.append("engine.js no longer refuses a key argument")
    problems += model_provider_name_problems(ctx, engine)
    if problems:
        return bad("; ".join(problems))
    return ok(f"no 'apiKey' holds a typed key in {searched(ctx, files)} (the only other use: a {{env:NAME}} placeholder for OpenCode); in app.ts a typed key is only passed to the model-list lookup; engine.js refuses --agentic-api-key and stores only the secret NAME; a model provider (settings, project, state) holds provider, model, secret name and address only, and a key-like name is refused")


def zip_upload_check(ctx: Context) -> Outcome:
    """A zip of a BRD folder is accepted only through the bundle checker, which refuses unsafe names, links, nested archives and scripts with
    the entry named, caps what a zip may expand to, writes nothing outside its own folder, and is the only path that accepts any archive."""
    guard = ctx.root / ".claude" / "skills" / "orkest-core" / "scripts" / "document_guard.py"
    if not guard.is_file():
        return bad(f"{COULD_NOT_VERIFY}: .claude/skills/orkest-core/scripts/document_guard.py was not found")
    import stat
    import zipfile

    work = Path(tempfile.mkdtemp(prefix="security-zip-", dir=ctx.work_dir))

    def make(name: str, entries: list[tuple[str, bytes]], link: str = "") -> Path:
        path = work / name
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
            for entry_name, data in entries:
                info = zipfile.ZipInfo(entry_name)
                if entry_name == link:
                    info.external_attr = (stat.S_IFLNK | 0o777) << 16
                z.writestr(info, data)
        return path

    def run(path: Path, *args: str) -> dict:
        done = subprocess.run([sys.executable, str(guard), "--file", str(path), *args], capture_output=True, text=True, timeout=120)
        return json.loads(done.stdout)

    try:
        notes = "# Loan\n\n## Scope\nIn scope: intake.\n"
        hostile = make("hostile.zip", [("../escape.md", notes.encode()), ("Loan/inner.zip", b"PK\x03\x04x"), ("Loan/run.ps1", b"Write-Host hi"), ("Loan/link.md", b"/etc/passwd"), ("Loan/brd.md", notes.encode())], link="Loan/link.md")
        out = work / "extracted"
        report = run(hostile, "--kind", "bundle", "--extract-to", str(out))
        found = {f["id"] for e in report["bundle"]["entries"] for f in e["findings"]}
        problems = []
        missing = {"zip-path", "nested-archive", "zip-dangerous-entry", "zip-symlink"} - found
        if report["verdict"] != "block" or missing:
            problems.append(f"a hostile zip was not refused for every bad entry (verdict {report['verdict']}, missing {sorted(missing)})")
        if (work / "escape.md").exists() or (out.exists() and any(out.rglob("*"))):
            problems.append("a hostile zip left files behind")
        zeros = make("bomb.zip", [("a.txt", b"\x00" * (8 * 1024 * 1024)), ("b.txt", b"\x00" * (8 * 1024 * 1024))])
        bomb = run(zeros, "--kind", "bundle", "--limits-json", json.dumps({"maxRatio": 20, "ratioMinBytes": 1024 * 1024}))
        if bomb["verdict"] != "block":
            problems.append("a zip that expands far beyond its size was not refused")
        clean = make("clean.zip", [("brd.md", notes.encode())])
        for kind in ("requirements", "organization", "template", "reference", "migration"):
            if run(clean, "--kind", kind)["verdict"] != "block":
                problems.append(f"an archive is accepted as a {kind} file")
        try:
            listed = grep(ctx, files_matching(ctx, ["apps/studio/server/src/uploads.ts", "apps/studio/server/src/migration.ts"]), r"(?:ORGANIZATION|MIGRATION|RULES|BACKEND|FRONTEND)_EXTENSIONS\s*=[^;]*\.zip")
        except Unverifiable as error:
            listed = [f"{COULD_NOT_VERIFY}: {error}"]
        if listed:
            problems.append("an extension list for organization or Camunda 7 files names .zip, or could not be read: " + "; ".join(listed))
        if problems:
            return bad("; ".join(problems))
        return ok(f"a hostile zip (zip-slip name, nested zip, script, link) is refused with each entry named (ids {', '.join(sorted(found))}) and nothing is written; "
                  "a zip expanding past the ratio is refused; the same archive is refused as a requirements, organization, UI template, backend reference and migration file; no .zip in any organization or Camunda 7 type list")
    finally:
        shutil.rmtree(work, ignore_errors=True)


_OPENER_LOCAL = r"^_OPENER = urllib\.request\.build_opener\(urllib\.request\.ProxyHandler\(\{\}\), _NoRedirect\)"
_REFUSES_REDIRECTS = r"def redirect_request\(self, \*args, \*\*kwargs\):[^\n]*\n\s*return None"
# Tools beside the extraction tools that talk to a server on this computer. None reads a requirements document, and no other tool may import one.
# Each may import urllib.request only, and must keep what holds it to its address.
LOCAL_NETWORK_TOOLS: dict[str, tuple[str, list]] = {
    ".claude/skills/orkest-core/scripts/local_llm_check.py": ("sends fixed test text to the model server the person names; this computer only unless they add --allow-remote", [
        r"^LOOPBACK = \{\"localhost\", \"127\.0\.0\.1\", \"::1\"\}", r"if allow_remote or parts\.hostname\.lower\(\) in LOOPBACK:",
        r"ok, why = host_allowed\(base_url, allow_remote\)\s*\n\s*if not ok:", r"\"--allow-remote\", action=\"store_true\"",
        r"build_opener\(_NoRedirect, \*\(\[urllib\.request\.ProxyHandler\(\{\}\)\] if local else \[\]\)\)", _REFUSES_REDIRECTS,
        (r"urllib\.request\.Request\(", 1), (r"build_opener\(", 1)]),
    ".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py": ("runs a project's scenarios against the local Camunda runtime and asks the local Studio to start it", [
        r"^LOCAL_HOSTS = \{\"localhost\", \"127\.0\.0\.1\", \"::1\", \"\[::1\]\"\}", r"if host not in LOCAL_HOSTS:\s*\n\s*raise SystemExit",
        r"def __init__\(self, base: str[^\n]*\n\s*assert_local\(base\)", r"origin = f\"http://127\.0\.0\.1:\{port\}\"", _OPENER_LOCAL, _REFUSES_REDIRECTS,
        (r"urllib\.request\.Request\(", 2), (r"_OPENER\.open\(", 2), (r"build_opener\(", 1)]),
    ".claude/skills/orkest-core/scripts/secrets_run.py": ("reads saved values from the secret store on this computer", [
        r"^LOCAL_HOSTS = \(\"127\.0\.0\.1\", \"localhost\", \"::1\"\)", r"parts\.scheme != \"http\" or parts\.hostname not in LOCAL_HOSTS", _OPENER_LOCAL, _REFUSES_REDIRECTS,
        (r"urllib\.request\.Request\(", 1), (r"_OPENER\.open\(", 1), (r"build_opener\(", 1)]),
}


def tools_no_network_check(ctx: Context) -> Outcome:
    # The extraction tools only: the migrate-pipeline skill is the separate Camunda 7 to 8 pipeline, which downloads a converter by design.
    files = files_matching(ctx, [".claude/skills/orkest-core/scripts/*.py", ".claude/skills/camunda-e2e-pipeline/scripts/*.py", ".claude/skills/camunda-bpmn/scripts/*.py", ".claude/skills/camunda-forms/scripts/*.py", ".claude/skills/camunda-agentic-ai-governance/scripts/*.py"], ["*/tests/*", "*/security_check.py"])
    found = code_lines(ctx, files, r"^\s*(?:import|from)\s+(?:requests|httpx|urllib\.request|http\.client|aiohttp|socket|anthropic|openai|ftplib|smtplib)\b|urlopen\(")
    local = [h for h in found if h[0] in LOCAL_NETWORK_TOOLS]
    problems = [f"{rel}:{n}: {line[:110]}" for rel, n, line in found if rel not in LOCAL_NETWORK_TOOLS]
    problems += unlisted_lines(local, {rel: [r"import urllib\.request"] for rel in LOCAL_NETWORK_TOOLS}, whole=True)
    used = sorted({rel for rel, _n, _line in local})
    problems += [m for rel in used for m in missing_rules(ctx, rel, LOCAL_NETWORK_TOOLS[rel][1])]
    names = "|".join(Path(rel).stem for rel in LOCAL_NETWORK_TOOLS)
    problems += [f"a tool imports one that uses the network: {rel}:{n}: {line[:80]}" for rel, n, line in
                 code_lines(ctx, files, rf"^(?:from|import)\s[^#]*\b(?:{names})\b|^\s+(?:from|import)\s[^#]*\b(?:{names})\b|(?:import_module|__import__)\([^)]*(?:{names})")]
    if problems:
        return bad("; ".join(problems[:5]))
    allowed = "; ".join(f"{Path(rel).name}: {LOCAL_NETWORK_TOOLS[rel][0]}" for rel in used)
    return ok(f"no HTTP, socket or model-API client imported in the extraction tools (.claude/skills/orkest-core/scripts, camunda: {len(files)} files); BRD text is read locally" + (f" || separate local tools, each held to its address: {allowed}" if allowed else ""))


def no_cdn_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, ["apps/studio/web/index.html"])
    hits = grep(ctx, files, r"<(?:script|link)\b[^>]*(?:src|href)\s*=\s*[\"']\s*(?:https?:)?//", re.I)
    return bad("; ".join(hits)) if hits else ok("apps/studio/web/index.html loads no script or stylesheet from another origin")


def log_hygiene_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, STUDIO_SERVER)
    hits = grep(ctx, files, r"console\.(?:log|error|warn|info)\([^)]*(?:req\.|\.body|headers|process\.env|token|password|secret|apiKey)", re.I)
    return bad("; ".join(hits[:5])) if hits else ok(f"no console.* call logs a request, header, environment or secret-named value in {searched(ctx, files)}")


def launch_flags_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, ["apps/studio/server/src/agents/*/index.ts", "apps/studio/server/src/agents/launch.ts"])
    risky = grep(ctx, files, r"['\"]--(?:dangerously-skip-permissions|yolo|dangerously-bypass[\w-]*|allow-all[\w-]*|trust-all[\w-]*)['\"]|bypassPermissions")
    if risky:
        return bad("; ".join(risky[:5]))
    soft = grep(ctx, files, r"['\"]--(?:force|trust)['\"]")
    claude = grep(ctx, files, r"'--permission-mode',\s*'dontAsk'")
    note = f"; flags that skip prompts but run inside the agent's own sandbox: {len(soft)} ({'; '.join(soft)})" if soft else ""
    return ok(f"no agent is launched with a permission-bypass flag in {searched(ctx, files)}; Claude Code runs with {claude[0] if claude else '(not found)'}{note}")


def turn_ceiling_check(ctx: Context) -> Outcome:
    """A run needs a wall-clock ceiling wired from configuration and a turn flag for the agent whose CLI documents one."""
    runner = files_matching(ctx, ["apps/studio/server/src/runner.ts"])
    config = files_matching(ctx, ["apps/studio/server/src/config.ts"])
    agents = files_matching(ctx, ["apps/studio/server/src/agents/**/*.ts"])
    clock = grep(ctx, runner, r"this\.cfg\.agentMaxRunMs")
    env = grep(ctx, config, r"STUDIO_MAX_RUN_MINUTES")
    turns = grep(ctx, agents, r"max-turns|max-budget|maxTurns|max_budget|--max-cost|token[-_ ]?budget", re.I)
    missing = [name for name, hits in (("a wall-clock limit used by the runner", clock), ("STUDIO_MAX_RUN_MINUTES in the configuration", env), ("a turn limit passed to an agent", turns)) if not hits]
    if missing:
        return bad(f"missing: {', '.join(missing)} ({searched(ctx, runner + config + agents)})")
    return ok(f"{env[0]} || {clock[0]} || {turns[0]}")


def idle_timeout_check(ctx: Context) -> Outcome:
    runner = files_matching(ctx, ["apps/studio/server/src/runner.ts"])
    config = files_matching(ctx, ["apps/studio/server/src/config.ts"])
    used = grep(ctx, runner, r"setTimeout\(.*|this\.cfg\.agentIdleMs")
    default = grep(ctx, config, r"STUDIO_AGENT_IDLE_SECONDS")
    if not (used and default and grep(ctx, runner, r"this\.cfg\.agentIdleMs")):
        return bad("an idle timeout is not wired from config to the runner")
    return ok(f"{default[0]} || {grep(ctx, runner, r'this.cfg.agentIdleMs')[0]}")


def prompt_secrets_check(ctx: Context) -> Outcome:
    rules = json.loads(read(files_matching(ctx, [".claude/skills/orkest-core/scripts/guard_rules.json"])[0]))
    patterns = [e for e in rules["secrets"] if e["id"] != "secret-assignment"]
    files = files_matching(ctx, [".claude/skills/**/*.md", ".claude/commands/*.md", ".claude/standards/*.md", ".claude/agents/*.md", ".claude/settings.json", "CLAUDE.md", "AGENTS.md", "apps/studio/server/src/agents/**/*.ts", "apps/studio/server/src/agents/policy.json"])
    found: list[str] = []
    for p in files:
        text = read(p)
        for e in patterns:
            m = re.search(e["pattern"].replace("(?i)", ""), text, re.I if "(?i)" in e["pattern"] else 0)
            if m:
                found.append(f"{p.relative_to(ctx.root).as_posix()} ({e['id']})")
    if found:
        return bad("; ".join(found[:6]))
    return ok(f"{len(files)} prompt, skill, command, standard and agent files scanned with the document guard's {len(patterns)} secret patterns: none found")


# ----------------------------------------------------------------------------------------------- dependency checks
REQ_LINE = re.compile(r"^[A-Za-z0-9._-]+(\[[^\]]+\])?==[^\s;]+(\s*;.*)?$")


def requirements_pinned_check(ctx: Context) -> Outcome:
    path = ctx.root / ".claude" / "skills" / "orkest-core" / "scripts" / "requirements.txt"
    if not path.is_file():
        raise Unverifiable(".claude/skills/orkest-core/scripts/requirements.txt is missing")
    lines = [ln.split("#")[0].strip() for ln in read(path).splitlines()]
    lines = [ln for ln in lines if ln]
    if not lines:
        raise Unverifiable("requirements.txt lists no packages")
    loose = [ln for ln in lines if not REQ_LINE.match(ln)]
    if loose:
        return bad(f"{len(loose)} of {len(lines)} requirements are not pinned with '==': {', '.join(loose[:6])}{'...' if len(loose) > 6 else ''}")
    return ok(f"all {len(lines)} requirements in .claude/skills/orkest-core/scripts/requirements.txt are pinned with '=='")


def package_lock_check(ctx: Context) -> Outcome:
    pkg_path = ctx.root / "apps" / "studio" / "package.json"
    lock_path = ctx.root / "apps" / "studio" / "package-lock.json"
    if not pkg_path.is_file() or not lock_path.is_file():
        raise Unverifiable("apps/studio/package.json or package-lock.json is missing")
    pkg = json.loads(read(pkg_path))
    lock = json.loads(read(lock_path))
    declared = {**pkg.get("dependencies", {}), **pkg.get("devDependencies", {})}
    packages = lock.get("packages", {})
    root = packages.get("", {})
    in_lock = {**root.get("dependencies", {}), **root.get("devDependencies", {})}
    drift = sorted(k for k in declared if in_lock.get(k) != declared[k])
    entries = {k: v for k, v in packages.items() if k and not v.get("link")}
    no_hash = sorted(k for k, v in entries.items() if v.get("resolved") and not v.get("integrity"))
    ranges = sum(1 for v in declared.values() if v[:1] in "^~<>*")
    if drift or no_hash or not entries:
        return bad(f"lockfile out of step with package.json for {drift[:5]}; {len(no_hash)} locked packages without an integrity hash")
    return ok(f"package-lock.json pins {len(entries)} packages, each with an integrity hash, in step with package.json; {ranges} of {len(declared)} declared ranges are resolved by the lockfile (install with npm ci)")


def npm_audit_counts(text: str) -> dict:
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise ValueError(f"npm audit printed no JSON ({e})") from e
    vulns = (data.get("metadata") or {}).get("vulnerabilities")
    if not isinstance(vulns, dict):
        err = data.get("error") or {}
        raise ValueError(f"npm audit returned no result ({err.get('code') or err.get('summary') or 'unknown error'})")
    return vulns


def _npm_audit(ctx: Context, omit_dev: bool) -> dict:
    if not ctx.audit:
        raise Unverifiable("audits skipped (--no-audit)")
    npm = shutil.which("npm")
    if not npm:
        raise Unverifiable("npm was not found on PATH")
    cmd = [npm, "audit", "--json"] + (["--omit=dev"] if omit_dev else [])
    proc = subprocess.run(cmd, cwd=ctx.root / "apps" / "studio", capture_output=True, text=True, timeout=180, encoding="utf-8", errors="replace")
    try:
        return npm_audit_counts(proc.stdout)
    except ValueError as e:
        raise Unverifiable(f"{e}; offline or registry unreachable") from e


def npm_audit_prod_check(ctx: Context) -> Outcome:
    c = _npm_audit(ctx, True)
    text = f"`npm audit --omit=dev` in apps/studio: {c.get('total', 0)} vulnerabilities (critical {c.get('critical', 0)}, high {c.get('high', 0)}, moderate {c.get('moderate', 0)}, low {c.get('low', 0)}); passes only at 0"
    return Outcome("pass" if c.get("total", 0) == 0 else "fail", text)


def npm_audit_dev_check(ctx: Context) -> Outcome:
    c = _npm_audit(ctx, False)
    severe = c.get("high", 0) + c.get("critical", 0)
    text = f"`npm audit` (all dependencies) in apps/studio: {c.get('total', 0)} vulnerabilities (critical {c.get('critical', 0)}, high {c.get('high', 0)}, moderate {c.get('moderate', 0)}, low {c.get('low', 0)}); passes at 0 high or critical"
    return Outcome("pass" if severe == 0 else "fail", text)


def pip_audit_counts(text: str) -> tuple[int, int]:
    try:
        data = json.loads(text)
        deps = data["dependencies"]
        return len(deps), sum(len(d.get("vulns", [])) for d in deps)
    except (json.JSONDecodeError, KeyError, TypeError, AttributeError) as e:
        raise ValueError(f"pip-audit printed no usable JSON ({e})") from e


def _site_packages(root: Path) -> Path | None:
    for cand in (root / ".venv" / "Lib" / "site-packages", *sorted((root / ".venv" / "lib").glob("python*/site-packages"))):
        if cand.is_dir():
            return cand
    return None


def pip_audit_check(ctx: Context) -> Outcome:
    if not ctx.audit:
        raise Unverifiable("audits skipped (--no-audit)")
    site = _site_packages(ctx.root)
    if site is None:
        raise Unverifiable("the repository .venv is missing, so there was no installed environment to audit")
    ctx.work_dir.mkdir(parents=True, exist_ok=True)
    venv = Path(tempfile.mkdtemp(prefix="pip-audit-venv-", dir=ctx.work_dir))
    try:
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True, capture_output=True, timeout=180)
        py = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        install = subprocess.run([str(py), "-m", "pip", "install", "--quiet", "pip-audit"], capture_output=True, text=True, timeout=300)
        if install.returncode != 0:
            raise Unverifiable(f"pip-audit could not be installed (offline?): {install.stderr.strip()[-160:]}")
        proc = subprocess.run([str(py), "-m", "pip_audit", "--path", str(site), "--format", "json", "--progress-spinner", "off"], capture_output=True, text=True, timeout=300)
        try:
            n_deps, n_vulns = pip_audit_counts(proc.stdout)
        except ValueError as e:
            raise Unverifiable(f"{e}: {proc.stderr.strip()[-160:]}") from e
    except subprocess.SubprocessError as e:
        raise Unverifiable(f"pip-audit could not run ({type(e).__name__})") from e
    finally:
        shutil.rmtree(venv, ignore_errors=True)
    return Outcome("pass" if n_vulns == 0 else "fail", f"`pip-audit --path .venv site-packages` (from a temporary venv): {n_deps} installed packages audited, {n_vulns} known vulnerabilities")


# ----------------------------------------------------------------------------------------------- generated-app template checks
def cors_headers_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, [TEMPLATES["api"]])
    lines = grep(ctx, files, r"allowedHeaders\(|allowedOrigins\(|allowedOriginPatterns\(")
    if not any("allowedHeaders(" in ln for ln in lines):
        raise Unverifiable("no CORS template with allowedHeaders was found")
    wild = [ln for ln in lines if re.search(r"(allowedHeaders|allowedOrigins|allowedOriginPatterns)\(\s*\"\*\"", ln)]
    if wild:
        return bad("; ".join(wild))
    return ok("; ".join(lines))


def cors_methods_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, [TEMPLATES["api"]])
    declared = grep(ctx, files, r"allowedMethods\(")
    if not declared:
        raise Unverifiable("no CORS allowedMethods template was found")
    allowed = {m.upper() for ln in declared for m in re.findall(r"\"([A-Za-z]+)\"", ln)} - {"OPTIONS", "HEAD"}
    used = {m.upper() for m in re.findall(r"@(Get|Post|Put|Patch|Delete)Mapping", "\n".join(read(p) for p in files))}
    extra = sorted(allowed - used)
    if extra:
        return bad(f"CORS allows {sorted(allowed)} but the controller templates only map {sorted(used)}; unneeded: {extra} ({declared[0]})")
    return ok(f"CORS allows exactly the methods the controllers map {sorted(used)} ({declared[0]})")


def validation_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, [TEMPLATES["api"]])
    bodies = grep(ctx, files, r"@RequestBody\b")
    code = [ln for ln in bodies if not ln.split(": ", 1)[1].startswith(("*", "//")) and "(" in ln]
    if not code:
        raise Unverifiable("no @RequestBody parameter was found in the controller templates")
    unvalidated = [ln for ln in code if not re.search(r"@Valid(?:ated)?\b", ln)]
    if unvalidated:
        return bad(f"{len(unvalidated)} of {len(code)} @RequestBody parameters have no @Valid: {'; '.join(unvalidated)}")
    return ok(f"all {len(code)} @RequestBody parameters in the controller templates carry @Valid")


UPSTREAM_BODY_IN_EXCEPTION = re.compile(r"new\s+\w*(?:Exception|Error)\s*\([^;]*\bbody\b")


def error_leak_check(ctx: Context) -> Outcome:
    files = files_matching(ctx, [TEMPLATES["api"]])
    for p in files:
        for n, line in enumerate(read(p).splitlines(), 1):
            if UPSTREAM_BODY_IN_EXCEPTION.search(line):
                return bad(f"{p.relative_to(ctx.root).as_posix()}:{n}: the upstream response body is put into an exception that can reach the caller: {line.strip()[:110]}")
    for p in files:
        text = read(p)
        i = text.find("@RestControllerAdvice")
        if i < 0:
            continue
        block = text[i:].split("```", 1)[0]
        hits = [ln.strip() for ln in block.splitlines() if re.search(r"getMessage\(\)|printStackTrace|getStackTrace|getLocalizedMessage", ln)]
        rel = p.relative_to(ctx.root).as_posix()
        if hits:
            return bad(f"{rel}: the error handler puts exception text in the HTTP response: {hits[0]}")
        return ok(f"{rel}: the @RestControllerAdvice template returns no exception message or stack trace, and no template puts an upstream response body into an exception")
    raise Unverifiable("no @RestControllerAdvice template was found")


AUTH = r"spring-boot-starter-security|SecurityFilterChain|oauth2-resource-server|@EnableWebSecurity|spring-boot-starter-oauth2"
AUTHZ = r"authorizeHttpRequests|@PreAuthorize|@RolesAllowed|@Authenticated|@Secured|requestMatchers"


def authentication_check(ctx: Context) -> Outcome:
    files = templates(ctx)
    hits = grep(ctx, files, AUTH)
    if hits:
        return ok("; ".join(hits[:4]))
    return bad(f"no authentication mechanism (Spring Security, OAuth2 resource server) is configured by any generated-app template; {searched(ctx, files)}; the generated REST API is unauthenticated")


def authorization_check(ctx: Context) -> Outcome:
    files = templates(ctx)
    hits = grep(ctx, files, AUTHZ)
    if hits:
        return ok("; ".join(hits[:4]))
    return bad(f"no authorization rule (authorizeHttpRequests, @PreAuthorize, @RolesAllowed) exists in any template, so every endpoint, including task completion, is open to any caller; {searched(ctx, files)}")


def security_headers_check(ctx: Context) -> Outcome:
    files = templates(ctx, "api", "springboot")
    needed = {
        "X-Content-Type-Options": r"X-Content-Type-Options|contentTypeOptions",
        "Referrer-Policy": r"Referrer-Policy|referrerPolicy",
        "framing (X-Frame-Options or frame-ancestors)": r"X-Frame-Options|frameOptions|frame-ancestors",
    }
    found = {name: grep(ctx, files, rx) for name, rx in needed.items()}
    missing = [name for name, hits in found.items() if not hits]
    if missing:
        return bad(f"the generated API templates do not set: {', '.join(missing)}; {searched(ctx, files)}")
    return ok("; ".join(hits[0] for hits in found.values()))


def react_csp_check(ctx: Context) -> Outcome:
    files = templates(ctx, "react")
    hits = grep(ctx, files, r"Content-Security-Policy|http-equiv=[\"']Content-Security", re.I)
    if hits:
        return ok("; ".join(hits[:3]))
    return bad(f"the React template defines no Content-Security-Policy; {searched(ctx, files)}")


def actuator_check(ctx: Context) -> Outcome:
    files = templates(ctx, "api", "springboot")
    wide = grep(ctx, files, r"exposure[^\n]*include[^\n]*\*|include:\s*[\"']?\*|show-details:\s*always|management\.endpoints\.web\.exposure\.include\s*=\s*\*")
    if wide:
        return bad("; ".join(wide[:4]))
    mentions = grep(ctx, files, r"actuator")
    return ok(f"no template exposes all actuator endpoints or shows health details; actuator is mentioned {len(mentions)} time(s) and no exposure property is set, so Spring Boot's default (health only) applies; {searched(ctx, files)}")


LITERAL_SECRET = re.compile(r"^\s*([\w.\-]*(?:password|passwd|secret|token|api[-_]?key|credential)[\w.\-]*)\s*[:=]\s*(\S.*)$", re.I)


def template_secrets_check(ctx: Context) -> Outcome:
    files = templates(ctx)
    found: list[str] = []
    for p in files:
        for n, line in enumerate(read(p).splitlines(), 1):
            if line.lstrip().startswith(("|", ">", "-", "#", "//", "*")):
                continue
            m = LITERAL_SECRET.match(line)
            if not m:
                continue
            value = m.group(2).strip().strip("\"'")
            if value == "" or value.startswith(("${", "<", "{{")) or "xxx" in value.lower() or value.lower() in ("null", "none"):
                continue
            found.append(f"{p.relative_to(ctx.root).as_posix()}:{n}: {m.group(1)} has a literal value")
    return bad("; ".join(found[:5])) if found else ok(f"no password, secret, token or key is given a literal value in the generated-app configuration templates; {searched(ctx, files)}")


def service_auth_check(ctx: Context) -> Outcome:
    files = templates(ctx, "api", "springboot")
    none = grep(ctx, files, r"method:\s*none")
    if not none:
        return ok(f"no template turns off authentication to the process engine; {searched(ctx, files)}")
    prod = grep(ctx, files, r"client-id|client_id|oidc|oauth|keycloak|\$\{CAMUNDA_")
    if prod:
        return ok(f"{none[0]} (local only) and a production alternative exists: {prod[0]}")
    return bad(f"the Spring Boot template connects to the engine with `auth: method: none` and no template shows a production authentication setup ({none[0]})")


def react_raw_html_check(ctx: Context) -> Outcome:
    files = templates(ctx, "react")
    hits = grep(ctx, files, r"dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|eval\(")
    return bad("; ".join(hits[:4])) if hits else ok(f"the React template never renders raw HTML or evaluates strings; {searched(ctx, files)}")


def floating_versions_check(ctx: Context) -> Outcome:
    files = templates(ctx)
    hits = grep(ctx, files, r"<version>\s*(?:LATEST|RELEASE|[\[(][^<]*)\s*</version>|(?:\"[\w@/.-]+\"\s*:\s*\"(?:latest|\*)\")")
    return bad("; ".join(hits[:4])) if hits else ok(f"no template pins a dependency to LATEST, RELEASE, a version range or `latest`; {searched(ctx, files)}")


# ----------------------------------------------------------------------------------------------- the checklist
def _na(reason: str) -> Callable[[Context], Outcome]:
    return lambda ctx: na(reason)


SINGLE_USER = "Studio is a single-user local application bound to 127.0.0.1; it has no accounts, so user authentication and user-level access control do not exist to be tested. Its trust boundary is the operating-system user; the Host and Origin checks and the proof that a change comes from that user's own browser are scored separately (S02, S03, S05, S53)."
NO_LOGIN = "developer-only local baseline; no login by owner decision (2026-10-23)"
NO_UPLOAD = "The generated application templates contain no file-upload endpoint."
STATELESS = "The generated REST API templates are stateless and create no sessions or cookies."


def all_checks() -> list[Check]:
    S, T, G = "studio", "tooling", "generated-app"
    c: list[Check] = []

    def add(id_: str, framework: str, scope: str, title: str, fn: Callable[[Context], Outcome], accepted: str = "") -> None:
        c.append(Check(id_, framework, scope, title, fn, accepted))

    # --- Studio: architecture, access, configuration
    add("S01", "ASVS 4.0.3 V1.14.1", S, "Studio listens on loopback only and ignores any host override", bind_check)
    add("S02", "ASVS 4.0.3 V1.14.1", S, "A request with a foreign, rebinding-style or wrong-port Host header is rejected", probe_check("host_header"))
    add("S03", "ASVS 4.0.3 V4.2.2", S, "State-changing requests with a foreign, null or missing Origin are rejected (cross-site request protection)", probe_check("origin_header"))
    add("S04", "ASVS 4.0.3 V2.1.1", S, "Authentication", _na(SINGLE_USER))
    add("S05", "ASVS 4.0.3 V3.4.2", S, "The one session cookie is random, HttpOnly, SameSite=Strict, limited to /api, and does nothing without the value the page itself holds", probe_check("session_cookie"))
    add("S06", "ASVS 4.0.3 V4.1.1", S, "User-level access control", _na(SINGLE_USER))
    add("S07", "ASVS 4.0.3 V14.4.3", S, "Content-Security-Policy restricts scripts, framing, base URI and forms", probe_check("csp"))
    add("S08", "ASVS 4.0.3 V14.4.4", S, "nosniff, no-referrer and no X-Powered-By on every response", probe_check("security_headers", "api_headers"))
    add("S09", "ASVS 4.0.3 V8.2.1", S, "API responses carry Cache-Control: no-store", probe_check("cache_control"))
    add("S10", "ASVS 4.0.3 V8.2.1", S, "The code download is an attachment with nosniff and no-store", probe_check("zip_headers"))
    add("S11", "ASVS 4.0.3 V14.2.3", S, "The web app loads no script or stylesheet from another origin", no_cdn_check)
    add("S12", "ASVS 4.0.3 V13.2.1", S, "Only the HTTP methods a route serves are accepted (TRACE, DELETE, PUT refused)", probe_check("methods"))
    # --- Studio: validation, errors, logging
    add("S13", "ASVS 4.0.3 V5.1.3", S, "Blank, wrongly typed, wrong content-type and unknown-value inputs are rejected with 4xx", probe_check("input_validation"))
    add("S14", "ASVS 4.0.3 V12.3.1", S, "A project name cannot create a folder outside the BRD folder; encoded dot segments in the URL are refused", probe_check("slug_traversal"))
    add("S15", "ASVS 4.0.3 V5.3.8", S, "No operating-system command is built from a string (no shell, exec or execSync)", no_shell_check)
    add("S16", "ASVS 4.0.3 V5.2.4", S, "No eval() or new Function() in server or web source", no_eval_check)
    add("S17", "ASVS 4.0.3 V7.4.1", S, "An unexpected error returns a generic message with no stack, path or parser detail", probe_check("error_generic"))
    add("S18", "ASVS 4.0.3 V7.1.1", S, "Logging calls do not write requests, headers, environment or secret-named values", log_hygiene_check)
    # --- Studio: files
    add("S19", "ASVS 4.0.3 V12.2.1", S, "A Word file with a macro is refused (HTTP 422) and nothing is saved", probe_check("upload_macro"))
    add("S20", "ASVS 4.0.3 V12.1.2", S, "A zip bomb (8 KB expanding to 8 MB, ratio over 100) is refused and nothing is saved", probe_check("upload_zip_bomb"))
    add("S21", "ASVS 4.0.3 V12.2.1", S, "A Windows program renamed to .pdf is refused and nothing is saved", probe_check("upload_disguised_program"))
    add("S22", "ASVS 4.0.3 V12.2.1", S, "Batch and PowerShell text uploaded as .txt is refused and nothing is saved", probe_check("upload_script"))
    add("S23", "ASVS 4.0.3 V12.1.1", S, "Oversized files, too many files and an oversized JSON body are refused", probe_check("upload_limits"))
    add("S24", "ASVS 4.0.3 V7.4.2", S, "A document check that crashes or cannot start blocks the file (fails closed)", probe_check("guard_fail_closed"))
    add("S25", "ASVS 4.0.3 V12.3.1", S, "Path traversal spellings (../, encoded, absolute, drive, UNC, NUL) against the code and file APIs are refused", probe_check("path_traversal"))
    add("S26", "ASVS 4.0.3 V12.3.1", S, "A link inside a project that points outside it is neither read, listed nor zipped", probe_check("symlink_escape"))
    add("S27", "ASVS 4.0.3 V8.3.4", S, "Secret-named files (.env, *.pem, id_rsa) are never listed, read or zipped", probe_check("secret_files_excluded"))
    # --- Studio: malicious code and supply chain
    add("S28", "ASVS 4.0.3 V10.3.2", S, "Studio opens only the listed connections, each held to its destination; redirects are refused and nothing downloaded is run", no_network_client_check)
    add("S29", "ASVS 4.0.3 V14.2.1", S, "npm audit of production dependencies finds no vulnerability", npm_audit_prod_check)
    add("S30", "ASVS 4.0.3 V14.2.1", S, "npm audit of all dependencies finds no high or critical vulnerability", npm_audit_dev_check)
    add("S31", "ASVS 4.0.3 V14.2.1", T, "pip-audit of the installed Python packages finds no known vulnerability", pip_audit_check)
    add("S32", "OWASP LLM 2025 LLM03", S, "package-lock.json pins every npm package with an integrity hash and matches package.json", package_lock_check)
    add("S33", "OWASP LLM 2025 LLM03", T, ".claude/skills/orkest-core/scripts/requirements.txt pins every Python package with ==", requirements_pinned_check)
    # --- LLM Top 10
    add("S34", "OWASP LLM 2025 LLM01", S, "A BRD that tells the AI to ignore its instructions is stopped for the person's OK (HTTP 409) before it reaches an agent", probe_check("upload_prompt_injection"))
    add("S35", "OWASP LLM 2025 LLM02", S, "A BRD containing a private key is stopped for the person's OK (HTTP 409/422) before it reaches an agent", probe_check("upload_secret"))
    add("S36", "OWASP LLM 2025 LLM02", S, "Settings probes strip key, token, secret and password variables from the environment; settings never store a key", probe_check("settings_env_stripping"))
    add("S37", "OWASP LLM 2025 LLM02", S, "The agent stream filter drops reasoning, tool output, hook output, sub-agent text and working paths", probe_check("stream_filter"))
    add("S38", "OWASP LLM 2025 LLM02", T, "Requirement extraction makes no network call and uses no model API (BRD text stays on the computer)", tools_no_network_check)
    add("S39", "OWASP LLM 2025 LLM03", S, "No coding agent is launched with a permission-bypass flag", launch_flags_check)
    add("S40", "OWASP LLM 2025 LLM05", S, "Agent-written text is never rendered as raw HTML", no_raw_html_check)
    add("S41", "OWASP LLM 2025 LLM05", S, "The requirements-graph page, built from model-extracted text, is served in a CSP sandbox with default-src 'none'", graph_sandbox_check)
    add("S42", "OWASP LLM 2025 LLM06", S, "Destructive and escalating commands (rm, git push, deploy, shells, eval, inline file-changing code) are refused by the guard", probe_check("policy_destructive"))
    add("S43", "OWASP LLM 2025 LLM06", S, "Commands that reach a machine other than this one (curl, c8ctl profile, nc) are refused, and ordinary build commands are not", probe_check("policy_non_local"))
    add("S44", "OWASP LLM 2025 LLM06", S, "Sub-agents are refused every state-changing engine verb (approve, complete, init...)", probe_check("policy_subagent_verbs"))
    add("S45", "OWASP LLM 2025 LLM07", S, "No prompt, skill, command, standard or agent file contains a secret", prompt_secrets_check)
    add("S46", "OWASP LLM 2025 LLM10", S, "An idle agent run is stopped by a timeout wired from configuration", idle_timeout_check)
    add("S47", "OWASP LLM 2025 LLM10", S, "An agent run has a turn, token or cost ceiling", turn_ceiling_check)
    add("S48", "OWASP LLM 2025 LLM10", S, "The download is size-capped (HTTP 413) and uploads, counts and JSON bodies are capped", probe_check("zip_cap", "upload_limits"))
    # --- agentic option
    add("S49", "OWASP LLM 2025 LLM02", S, "The model list calls only fixed provider hosts (https, or loopback for Ollama), refuses redirects and writes or logs nothing", model_lookup_check)
    add("S50", "OWASP LLM 2025 LLM02", S, "An API key typed in the agentic popup is never stored by Studio, logged, put in state, settings, the prompt or the stream; only its environment variable NAME is kept; model provider lists hold names only (the person-triggered key saver is the one exception, judged by S52)", key_not_persisted_check)
    # --- uploads: a zip of a BRD folder
    add("S51", "ASVS 4.0.3 V12.3.1", S, "A zip of a BRD folder is unpacked only by the bundle checker: unsafe names, links, nested archives and scripts are refused with the entry named, expansion is capped, nothing is written outside its folder, and no other upload accepts an archive", zip_upload_check)
    add("S52", "OWASP LLM 2025 LLM02", S, "Studio writes no environment variable; the key saver saves an allow-listed name to the secret store only, writes no file, and never logs or returns the value", key_saver_check)
    add("S53", "ASVS 4.0.3 V4.2.1", S, "A program on this computer that forges Studio's Host and Origin cannot change anything: only a browser that opened the link Studio shows can; the coding agent's own routes are the one exception", probe_check("person_proof"))
    # --- generated application (templates)
    add("G01", "ASVS 4.0.3 V2.1.1", G, "The generated API requires authentication", authentication_check, accepted=NO_LOGIN)
    add("G02", "ASVS 4.0.3 V4.1.1", G, "The generated API enforces authorization on its endpoints", authorization_check, accepted=NO_LOGIN)
    add("G03", "ASVS 4.0.3 V3.1.1", G, "Session management", _na(STATELESS))
    add("G04", "ASVS 4.0.3 V5.1.3", G, "Every @RequestBody is validated with @Valid", validation_check)
    add("G05", "ASVS 4.0.3 V7.4.1", G, "Error responses carry no exception text or upstream body", error_leak_check)
    add("G06", "ASVS 4.0.3 V14.5.3", G, "CORS names allowed headers and origins instead of a wildcard", cors_headers_check)
    add("G07", "ASVS 4.0.3 V13.2.1", G, "CORS allows only the HTTP methods the controllers use", cors_methods_check)
    add("G08", "ASVS 4.0.3 V14.4.4", G, "The generated API sets security response headers", security_headers_check)
    add("G09", "ASVS 4.0.3 V14.4.3", G, "The generated React app ships a Content-Security-Policy", react_csp_check)
    add("G10", "ASVS 4.0.3 V14.3.2", G, "Actuator and management endpoints are not exposed beyond health", actuator_check)
    add("G12", "ASVS 4.0.3 V6.4.1", G, "No literal password, secret, token or key in configuration templates", template_secrets_check)
    add("G13", "ASVS 4.0.3 V2.10.1", G, "The connection to the process engine is authenticated outside local development", service_auth_check, accepted=NO_LOGIN)
    add("G14", "ASVS 4.0.3 V5.3.3", G, "The React template never renders raw HTML", react_raw_html_check)
    add("G15", "OWASP LLM 2025 LLM03", G, "No template pins a dependency to LATEST, RELEASE or a range", floating_versions_check)
    add("G16", "ASVS 4.0.3 V12.1.1", G, "File upload handling", _na(NO_UPLOAD))
    add("G17", "ASVS 4.0.3 V14.2.1", G, "The finished application is security-reviewed after its code checks and before it is tested, by a gate that must pass and a scanner that stays offline", security_stage_check)
    return c


# ----------------------------------------------------------------------------------------------- output
def report(items: list[Item]) -> dict:
    return {"formula": FORMULA, "items": [asdict(i) for i in items], "summary": summarise(items)}


def print_table(items: list[Item], summary: dict) -> None:
    mark = {"pass": "PASS", "fail": "FAIL", "not-applicable": "N/A "}
    print(f"{'ID':<4} {'STATUS':<6} {'SCOPE':<13} {'FRAMEWORK':<26} TITLE")
    for i in items:
        print(f"{i.id:<4} {mark[i.status]:<6} {i.scope:<13} {i.framework:<26} {i.title}")
        detail = i.reason if i.status == "not-applicable" else i.evidence
        print(f"{'':<4} {'':<6} {'':<13} {'':<26} -> {detail[:230]}")
    print()
    for key, label in (("studio_tooling", "Studio + tooling"), ("generated_app", "Generated app"), ("overall", "Overall")):
        s = summary[key]
        pct = "n/a" if s["percent"] is None else f"{s['percent']}%"
        line = f"{label:<18} {pct:>7}   pass {s['pass']}, fail {s['fail']}, not applicable {s['not_applicable']}"
        if s["accepted"]:
            counted = "n/a" if s["percent_if_counted"] is None else f"{s['percent_if_counted']}%"
            line += f"   | {counted} if the {s['accepted']} accepted item(s) were counted by their real result"
        print(line)
    accepted = [i for i in items if i.underlying and i.underlying != i.status]
    if accepted:
        print("\nAccepted by owner decision (not applicable, but still evaluated; real result in brackets): "
              + ", ".join(f"{i.id} [{i.underlying}]" for i in accepted))
        print(f"Reason: {accepted[0].reason}")
    print(f"\nFormula: {FORMULA}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--json", action="store_true", help="print the full result as JSON only")
    ap.add_argument("--no-audit", action="store_true", help="skip npm audit and pip-audit (those items then fail as 'could not verify')")
    ap.add_argument("--root", default=str(REPO), help="repository root (default: this repository)")
    ap.add_argument("--work-dir", default=None, help="where the temporary pip-audit venv is created (default: system temp)")
    args = ap.parse_args(argv)
    root = Path(args.root).resolve()
    ctx = Context(root=root, probes=ProbeResults(lambda: run_studio_probes(root)), audit=not args.no_audit,
                  work_dir=Path(args.work_dir) if args.work_dir else Path(tempfile.gettempdir()))
    items = [evaluate(check, ctx) for check in all_checks()]
    result = report(items)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print_table(items, result["summary"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
