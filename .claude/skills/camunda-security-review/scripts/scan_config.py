#!/usr/bin/env python3
"""scan_config.py - configuration, build, container, front-end and repository-level checks.

Plain: Checks the settings, build files, containers and web screens for exposed passwords, outdated parts and unsafe defaults.

Usage: python3 scan_config.py <repo_dir> [findings-config.json]
Python 3 stdlib only. Covers secrets in any text file (JW-06), Spring/Camunda configuration
(JW-10/11/19, EX-03, PL-04), dependency floors and platform lines (JW-18, PL-01/02/06/07),
containers (PL-05), front end (FM-07, EX-09, EX-13), supply chain (EX-14), hygiene (EX-15)
and security-test evidence (EX-16). Profiles named dev/local/test are skipped for config checks.
Version checks are offline floors only; run OSV-Scanner/Trivy for the full CVE picture.
"""
import json
import re
import sys
from pathlib import Path

from _common import SECURITY_TEST, cli, finding, is_test, line_of, read, walk, write_findings

TEXT_SUFFIXES = {".java", ".kt", ".yml", ".yaml", ".properties", ".xml", ".env", ".json", ".ts", ".tsx", ".js",
                 ".jsx", ".sh", ".tf", ".toml", ".ini", ".conf", ".cfg", ".gradle", ".kts", ".py", ".md", ".jsonl",
                 ".txt", ".csv", ".html"}
SECRET_KEY = re.compile(r"(?i)(password|passwd|pwd|secret|token|api[-_]?key|apikey|client[-_]?secret|private[-_]?key"
                        r"|access[-_]?key|credentials?)")
TOKEN_SHAPE = re.compile(r"AKIA[0-9A-Z]{16}|sk_live_[0-9A-Za-z]{8,}|gh[pousr]_[0-9A-Za-z]{20,}|xox[abprs]-[0-9A-Za-z-]{10,}"
                         r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|://[^/\s:@\"']+:[^/\s@\"'$]{3,}@")
PLACEHOLDER = re.compile(r"^(\$\{|\{\{|<|%|#\{|\$[A-Z_]|env\.|process\.env|System\.getenv|null$|none$|true$|false$|\*+$)", re.I)
DEV_PROFILE = re.compile(r"application-(dev|local|test|it|e2e|docker-local)\b", re.I)
LOCAL = re.compile(r"^https?://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)\b")
FRONTEND = {".ts", ".tsx", ".js", ".jsx", ".vue", ".svelte"}

findings = []
REPO = None


def add(rule, path, line, text, message, severity=None, confidence="medium"):
    findings.append(finding(rule, severity, REPO, path, line, text, message, confidence, "scan_config"))


def kv_pairs(text, yaml):
    """(dotted.key, value, line) from YAML (indent-based, no anchors) or .properties/.env text."""
    out, stack = [], []
    for i, raw in enumerate(text.splitlines(), 1):
        if not raw.strip() or raw.lstrip().startswith(("#", "!", "//")):
            continue
        if yaml:
            m = re.match(r"^(\s*)(?:-\s+)?([\w.\-\[\]\"']+)\s*:\s*(.*?)\s*(#.*)?$", raw)
            if not m:
                continue
            ind, key, val = len(m.group(1)), m.group(2).strip("\"'"), m.group(3).strip().strip("\"'")
            while stack and stack[-1][0] >= ind:
                stack.pop()
            stack.append((ind, key))
            out.append((".".join(k for _, k in stack).lower(), val, i))
        else:
            m = re.match(r"^\s*(?:export\s+)?([\w.\-\[\]]+)\s*[=:]\s*(.*?)\s*$", raw)
            if m:
                out.append((m.group(1).lower().replace("_", "."), m.group(2).strip("\"'"), i))
    return out


def scan_secrets(p, text):
    rel = p.relative_to(REPO).as_posix()
    code = p.suffix in {".java", ".kt", ".ts", ".tsx", ".js", ".jsx", ".py", ".gradle", ".kts"}
    if p.name in ("package-lock.json", "yarn.lock", "pnpm-lock.yaml") or p.suffix in (".bpmn", ".dmn"):
        return
    for i, line in enumerate(text.splitlines(), 1):
        if TOKEN_SHAPE.search(line):
            add("JW-06", p, i, line.strip(), "Credential/key material committed to the repository. Rotate it and "
                "load it from a secret store.", "High", "high")
            continue
        if code:
            m = re.search(r"(\w*(?:password|passwd|secret|token|api_?key|apikey)\w*)\s*[:=]\s*\"([^\"]{4,})\"", line, re.I)
        else:
            m = re.search(r"([\w.\-]*(?:password|passwd|pwd|secret|token|api[-_]?key|apikey|client[-_]?secret|"
                          r"access[-_]?key)[\w.\-]*)\s*[:=]\s*[\"']?([^\s\"'#,;]{4,})", line, re.I)
        if m and not PLACEHOLDER.match(m.group(2)) and not m.group(2).startswith(("http://", "https://", "classpath:")) \
                and not re.search(r"(?i)(url|uri|endpoint|path|file|header|name|type|mode|ttl|expir|length|size)$", m.group(1)) \
                and not (code and re.search(r"(?i)secret|password|token", m.group(2)) and " " in m.group(2)):
            add("JW-06", p, i, line.strip(), "Literal secret value%s." % (" in a test file" if is_test(p, REPO) else ""),
                "Medium" if is_test(p, REPO) else "High", "high" if not code else "medium")
    if p.name == ".env" or re.match(r"\.env\.(?!example|sample|template)", p.name):
        add("EX-15", p, 1, (text.splitlines() or [""])[0], "Environment file committed (%s). Keep only *.example "
            "files in git." % rel, "Low", "high")


def scan_spring_config(p, text, only_default):
    """only_default: this is application.y(a)ml/properties and no other profile file exists in the repo."""
    if DEV_PROFILE.search(p.name):
        return
    pairs = kv_pairs(text, p.suffix in (".yml", ".yaml"))
    for key, val, line in pairs:
        v = val.lower()
        ev = "%s: %s" % (key, val)
        if re.search(r"auth\.method$|authentication\.method$", key) and v == "none" or \
                (re.search(r"unprotected-api$|unprotectedapi$", key) and v == "true") or \
                (re.search(r"authorizations\.enabled$", key) and v == "false"):
            if only_default:
                add("EX-03", p, line, ev, "Cluster access without authentication in the only configuration in the "
                    "repository (no production profile found). Confirm where production settings live and that they "
                    "use OIDC + TLS; otherwise any client reaching the gateway can deploy, start and read data.",
                    "High", "low")
            else:
                add("EX-03", p, line, ev, "Cluster API access without authentication/authorizations in a non-dev "
                    "profile. Any client that reaches the gateway can deploy models, start instances and read "
                    "variables.", "High", "medium")
        if "plaintext" in key and v == "true":
            add("PL-04", p, line, ev, "Plaintext connection to the Zeebe gateway.", "High", "high")
        if re.search(r"(address|url|uri|endpoint|host)$", key) and v.startswith("http://"):
            if LOCAL.match(v):
                add("JW-11", p, line, ev, "Plaintext http to a local address. Acceptable for local development only: "
                    "make sure the production profile overrides it with https/grpcs.", "Low", "low")
            else:
                add("JW-11", p, line, ev, "Plaintext http to a remote endpoint.", "High", "high")
        if key.endswith("exposure.include") and re.search(r"\*|heapdump|env|beans|threaddump|configprops", v):
            add("JW-19", p, line, ev, "Actuator exposes sensitive endpoints.", "High", "high")
        if key.endswith("h2.console.enabled") and v == "true":
            add("JW-19", p, line, ev, "H2 console enabled.", "High", "high")
        if key.endswith("include-stacktrace") and v in ("always", "on-param", "on_param"):
            add("JW-19", p, line, ev, "Stack traces returned to clients.", "High", "high")
        if key.endswith("include-message") and v == "always":
            add("JW-10", p, line, ev, "Exception messages returned to clients.", "Medium", "high")
        if re.search(r"admin-user\.(id|password)$", key) and v in ("demo", "admin", "camunda", "password"):
            add("JW-19", p, line, ev, "Default/sample admin account.", "High", "high")
        if re.search(r"csrf\.(disabled|enabled)$", key) and v == ("true" if key.endswith("disabled") else "false"):
            add("JW-19", p, line, ev, "CSRF protection disabled.", "High", "medium")
        if re.search(r"content-security-policy-disabled$|header-security\.\w+-disabled$", key) and v == "true":
            add("JW-19", p, line, ev, "Web app security header disabled.", "High", "high")
        if key.endswith("show-values") and v == "always":
            add("JW-19", p, line, ev, "Actuator shows configuration values unmasked.", "High", "high")


def version_tuple(v):
    return tuple(int(x) for x in re.findall(r"\d+", v or "")[:3]) or (0,)


def maven_deps(text):
    props = dict(re.findall(r"<([\w.\-]+)>([^<]+)</\1>", text.split("<dependencies>")[0]))
    out = []
    for m in re.finditer(r"<(dependency|parent|plugin)>(.*?)</\1>", text, re.S):
        g = re.search(r"<groupId>([^<]+)</groupId>", m.group(2))
        a = re.search(r"<artifactId>([^<]+)</artifactId>", m.group(2))
        v = re.search(r"<version>([^<]+)</version>", m.group(2))
        if g and a:
            ver = v.group(1).strip() if v else ""
            pm = re.fullmatch(r"\$\{([^}]+)\}", ver)
            ver = props.get(pm.group(1), ver) if pm else ver
            out.append((g.group(1).strip(), a.group(1).strip(), ver, line_of(text, "<artifactId>%s</artifactId>" % a.group(1))))
    for m in re.finditer(r"""['"]([\w.\-]+):([\w.\-]+):([\w.\-]+)['"]""", text):
        out.append((m.group(1), m.group(2), m.group(3), line_of(text, m.group(0))))
    return out


# (group regex, artifact regex, fixed-in version, rule, severity, why)
FLOORS = [
    (r"org\.apache\.logging\.log4j", r"log4j-core", "2.17.1", "JW-18", "Critical", "Log4Shell family (CVE-2021-44228/45046/44832)"),
    (r"org\.springframework\.cloud", r"spring-cloud-function.*", "3.2.3", "JW-18", "Critical", "SpEL routing RCE (CVE-2022-22963)"),
    (r"org\.yaml", r"snakeyaml", "2.0", "JW-18", "High", "unsafe default constructor (CVE-2022-1471)"),
    (r"com\.fasterxml\.jackson\.core", r"jackson-databind", "2.13.4.2", "JW-18", "High", "deserialization DoS/RCE advisories"),
    (r"ch\.qos\.logback", r"logback-(core|classic)", "1.2.13", "JW-18", "High", "logback serialization advisories"),
    (r"org\.springframework", r"spring-(core|webmvc|beans)", "5.3.18", "JW-18", "High", "Spring4Shell (CVE-2022-22965)"),
]


def scan_build(p, text, ctx):
    deps = maven_deps(text) if p.name == "pom.xml" else maven_deps(text)
    c7 = [d for d in deps if d[0].startswith("org.camunda.bpm")]
    for g, a, ver, line in deps:
        ev = "%s:%s:%s" % (g, a, ver or "(managed)")
        if g == "org.springframework.boot" and a == "spring-boot-starter-parent" and ver:
            vt = version_tuple(ver)
            if vt < (2, 6, 6):
                add("JW-18", p, line, ev, "Spring Boot below 2.6.6: Spring4Shell (CVE-2022-22965) and end of OSS support.",
                    "High", "high")
            elif vt < (3, 4):
                add("JW-18", p, line, ev, "Spring Boot %s.%s line is past its open-source support window (verify at "
                    "spring.io/projects/spring-boot#support); upgrade to a supported line and run OSV for CVEs." % vt[:2],
                    "High", "medium")
        for gr, ar, fixed, rule, sev, why in FLOORS:
            if re.fullmatch(gr, g) and re.fullmatch(ar, a) and ver and version_tuple(ver) < version_tuple(fixed):
                add(rule, p, line, ev, "%s below %s: %s." % (a, fixed, why), sev, "high")
        if g.startswith("org.camunda.bpm") and ver and re.match(r"7\.", ver):
            vt = version_tuple(ver)
            if vt < (7, 23, 17) or (vt[:2] == (7, 24) and vt < (7, 24, 14)):
                add("PL-02", p, line, ev, "Camunda 7 engine below the fix line (7.23.17 / 7.24.14) of CVE-2026-109432 "
                    "(orQueries expression injection; published in the CVE record, no Camunda security notice found "
                    "at the time of writing).", "Critical", "medium")
        if a == "spring-boot-devtools" and "<optional>true" not in text and "developmentOnly" not in text:
            add("JW-19", p, line, ev, "devtools shipped in the production artifact.", "Medium", "high")
        if (a.endswith("-rest") or "webapp" in a) and g.startswith("org.camunda.bpm") and not ctx["secured"]:
            add("PL-06", p, line, ev, "Camunda 7 REST API/web apps packaged without an authentication filter or "
                "Spring Security.", "High", "medium")
    # Enterprise: an "-ee" artifact, or an "-ee" version (Camunda's Maven page imports camunda-bom 7.24.0-ee).
    if c7 and not any(a.endswith("-ee") or "-ee-" in a or ".ee" in g or (v or "").lower().endswith("-ee")
                      for g, a, v, _ in c7):
        g, a, ver, line = c7[0]
        add("PL-01", p, line, "%s:%s:%s" % (g, a, ver), "Camunda 7 Community Edition artifacts: CE reached end of life "
            "with 7.24 (Oct 2025); no further CE security patches.", "High", "medium")
    for m in re.finditer(r"<url>\s*(http://[^<]+)</url>|url\s*[=(]?\s*['\"](http://[^'\"]+)|allowInsecureProtocol\s*=?\s*true", text):
        add("EX-14", p, line_of(text, m.group(0)), m.group(0), "Artifact repository over plain http: dependencies can be "
            "swapped in transit.", "Medium", "high")
    for d in deps:
        if d[0].startswith("io.camunda") and re.match(r"8\.\d+", d[2] or ""):
            ctx["camunda8"].append((d[2], p, d[3]))


def scan_dockerfile(p, text):
    froms = [(i, l.strip()) for i, l in enumerate(text.splitlines(), 1) if re.match(r"\s*FROM\s", l, re.I)]
    for i, l in froms:
        img = l.split()[1] if len(l.split()) > 1 else ""
        if img.endswith(":latest") or (":" not in img and "@" not in img and img.lower() != "scratch" and not img.startswith("$")):
            add("PL-05", p, i, l, "Base image not pinned (latest/no tag).", "Medium", "high")
    users = re.findall(r"^\s*USER\s+(\S+)", text, re.M | re.I)
    if froms and (not users or users[-1] in ("root", "0", "0:0")):
        add("PL-05", p, froms[-1][0], froms[-1][1], "Container runs as root (no non-root USER).", "Medium", "high")


def scan_frontend(p, text):
    for i, line in enumerate(text.splitlines(), 1):
        s = line.strip()
        if re.search(r"dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|v-html|document\.write\(|"
                     r"\beval\(|new Function\(", line):
            add("EX-13", p, i, s, "HTML/script sink in the SPA: escape or sanitize (DOMPurify) caller data.", "Medium", "high")
        if re.search(r"(localStorage|sessionStorage)\.setItem\([^)]*(token|jwt|auth|session)", line, re.I):
            add("EX-13", p, i, s, "Token kept in web storage: readable by any XSS. Prefer httpOnly cookies.", "Medium", "high")
        if re.search(r"(?i)\b\w*(id|key|ref|number)\w*\s*=\s*[^;\n]*(Date\.now\(\)|Math\.random\(\)|new Date\(\)\.getTime\(\))", line):
            add("EX-09", p, i, s, "Identifier generated in the browser from time/Math.random: predictable and caller-chosen. "
                "Generate ids server-side.", "Medium", "high")


def scan_package_json(p, text):
    try:
        pkg = json.loads(text)
    except ValueError:
        return
    deps = dict(pkg.get("dependencies", {}), **pkg.get("devDependencies", {}))
    locked = any((p.parent / n).exists() for n in ("package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json"))
    for name, ver in deps.items():
        line = line_of(text, '"%s"' % name)
        ev = '"%s": "%s"' % (name, ver)
        if re.match(r"(git\+|git:|github:|https?:|file:)", ver):
            add("FM-07", p, line, ev, "Dependency fetched from a URL/git instead of the registry.", "Medium", "high")
        if name == "min-dash" and version_tuple(ver) < (3, 8, 1):
            add("FM-07", p, line, ev, "min-dash before 3.8.1: prototype pollution.", "High", "high")
        if not locked and re.match(r"[\^~*]|latest|>=", ver):
            add("EX-14", p, line, ev, "Version range without a committed lockfile: builds are not reproducible.", "Medium", "high")


def scan_html(p, text):
    for m in re.finditer(r"<script\b[^>]*\bsrc=[\"'](https?:)?//[^\"']+[\"'][^>]*>", text, re.I):
        if "integrity=" not in m.group(0):
            add("EX-14", p, line_of(text, m.group(0)), m.group(0), "Third-party script from a CDN without Subresource "
                "Integrity.", "Medium", "high")


def scan(repo):
    global REPO
    REPO = Path(repo)
    build = list(walk(repo, names={"pom.xml", "build.gradle", "build.gradle.kts"}))
    code_text = " ".join(read(p) for p in walk(repo, suffixes={".java", ".kt"}))
    build_text = " ".join(read(p) for p in build)
    ctx = {"secured": bool(re.search(r"spring-boot-starter-security|SecurityFilterChain|AuthenticationFilter|"
                                     r"@EnableWebSecurity", build_text + code_text)), "camunda8": []}
    for p in walk(repo, suffixes=TEXT_SUFFIXES, names={"Dockerfile", ".env", ".npmrc"}, prefixes=(".env",)):
        scan_secrets(p, read(p))
    spring_cfg = [p for p in walk(repo, suffixes={".yml", ".yaml", ".properties"})
                  if re.match(r"(application|bootstrap)", p.name) or "values" in p.name]
    profiles = [p for p in spring_cfg if re.match(r"application-", p.name)]
    for p in spring_cfg:
        scan_spring_config(p, read(p), not profiles and re.match(r"application\.(ya?ml|properties)$", p.name))
    for p in build:
        scan_build(p, read(p), ctx)
    for p in walk(repo, prefixes=("Dockerfile", "Containerfile")):
        scan_dockerfile(p, read(p))
    for p in walk(repo, names={"package.json"}):
        scan_package_json(p, read(p))
    for p in walk(repo, suffixes=FRONTEND):
        if not is_test(p, repo) and not re.search(r"(vite|webpack|jest|vitest|eslint|tailwind)\.config", p.name):
            scan_frontend(p, read(p))
    for p in walk(repo, suffixes={".html", ".htm"}):
        scan_html(p, read(p))
    # PL-03 (partial, offline): models that target a newer engine than the runtime dependency
    runtime = [v for v in ctx["camunda8"]]
    if runtime:
        rt = version_tuple(runtime[0][0])[:2]
        for p in walk(repo, suffixes={".bpmn", ".dmn", ".form"}):
            text = read(p)
            m = re.search(r'executionPlatformVersion"?\s*[=:]\s*"(\d+\.\d+)', text)
            if m and version_tuple(m.group(1))[:2] > rt:
                add("PL-03", p, line_of(text, m.group(0)), m.group(0), "Model targets Camunda %s but the runtime "
                    "dependency is %s (%s:%d): features may fail at deploy/run time; align versions and check the "
                    "security notices for the runtime line." % (m.group(1), runtime[0][0],
                                                              runtime[0][1].relative_to(REPO).as_posix(), runtime[0][2]),
                    "Low", "high")
    # PL-07: no automated dependency scanning / SBOM
    anchors = build + list(walk(repo, names={"package.json"}))
    ci = " ".join(read(p) for p in walk(repo, suffixes={".yml", ".yaml", ".json", ".xml", ".gradle", ".kts"})
                  if ".github" in p.parts or p.name in ("renovate.json", ".renovaterc", "Jenkinsfile", ".gitlab-ci.yml",
                                                       "azure-pipelines.yml") or p in build)
    if anchors and not re.search(r"(?i)dependabot|renovate|cyclonedx|spdx|dependency-check|osv-scanner|trivy|snyk|"
                                 r"grype|npm audit", ci + " ".join(p.name for p in walk(repo, suffixes={".yml", ".yaml"}))):
        first = (read(anchors[0]).splitlines() or [""])[0]
        add("PL-07", anchors[0], 1, first or anchors[0].name, "No SBOM generation or scheduled dependency scanning "
            "configured (no Dependabot/Renovate/CycloneDX/OSV/Trivy/Dependency-Check found).", "Medium", "medium")
    # EX-16: security test evidence
    tests = [p for p in walk(repo, suffixes={".java", ".kt", ".ts", ".tsx", ".js"}) if is_test(p, repo)]
    if (build or tests) and not any(SECURITY_TEST.search(p.name) or SECURITY_TEST.search(read(p)) for p in tests):
        anchor = tests[0] if tests else build[0]
        add("EX-16", anchor, 1, (read(anchor).splitlines() or [""])[0] or anchor.name,
            "No negative/abuse tests found (e.g. malformed or out-of-range input rejected, injection payloads handled).",
            "Low", "medium")
    return findings


def main():
    repo, out = cli(sys.argv, "findings-config.json")
    kept = write_findings(scan(repo), out)
    print("scan_config: %d finding(s) -> %s" % (len(kept), out))


if __name__ == "__main__":
    main()
