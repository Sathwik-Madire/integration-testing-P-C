#!/usr/bin/env python3
"""detect_controls.py - record security controls that ARE in place, with file:line evidence.

Plain: Records the protections the project already has in place, so the report is fair about what is done well.

Usage: python3 detect_controls.py <repo_dir> [controls.json]
A fair report shows what the code does well next to what it gets wrong. Each control names the
rule IDs it mitigates, so the reader can weigh a finding against the controls around it.
One entry per (control, file): first occurrence plus a count. Test sources only count for C-SEC-TESTS.
"""
import re
import sys
from pathlib import Path

from _common import SECURITY_TEST, cli, is_test, read, redact, walk

# id: (title, mitigates, file suffixes, regex)
CONTROLS = {
    "C-SECRET-REFS": ("Secrets referenced by name/placeholder, not stored", "JW-06 BP-03",
                      {".bpmn", ".yml", ".yaml", ".properties"},
                      r"\{\{\s*secrets\.\w+\s*\}\}|(?i:password|secret|token|api-?key)[\w.-]*\s*[:=]\s*\$\{"),
    "C-FETCH-VARS": ("Workers fetch only declared variables", "JW-08 BP-07", {".java", ".kt"},
                     r"fetchVariables\s*=|@Variable\b"),
    "C-VALIDATION": ("Bean validation / explicit input checks", "JW-08 FM-03 EX-07", {".java", ".kt"},
                     r"@Valid\b|@Validated\b|@Pattern\(|@Size\(|@Email\b|@Max\(|@Min\(|@NotBlank\b"),
    "C-AUTHZ": ("Authentication / authorization layer", "EX-01 EX-02 PL-06", {".java", ".kt", ".xml", ".gradle", ".kts"},
                r"SecurityFilterChain|@PreAuthorize|@PostAuthorize|oauth2ResourceServer|spring-boot-starter-security"),
    "C-IDEMPOTENCY": ("Idempotency key / duplicate suppression for side effects", "JW-17", {".java", ".kt"},
                      r"Idempotency-Key|idempotencyKey|alreadyProcessed|existsBy\w*\("),
    "C-RESPONSE-ALLOWLIST": ("Allow-list of fields/values returned or accepted", "EX-08 JW-15 BP-06", {".java", ".kt"},
                             r"\b(ALLOWED|ALLOW_LIST|WHITELIST|PERMITTED|RESULT_VARIABLES|ACCEPTED)\w*\s*="),
    "C-BIND-PARAMS": ("Parameterised SQL", "JW-01", {".java", ".kt"}, r"(query\w*|update|execute)\(\s*\"[^\"]*\?"),
    "C-XXE-HARDENED": ("XML parsers hardened against XXE", "JW-13", {".java", ".kt"},
                       r"disallow-doctype-decl|FEATURE_SECURE_PROCESSING|ACCESS_EXTERNAL_DTD"),
    "C-TIMEOUTS": ("HTTP client timeouts configured", "JW-09", {".java", ".kt", ".yml", ".yaml", ".properties"},
                   r"connectTimeout|setReadTimeout|readTimeout|responseTimeout|connect-timeout|read-timeout"),
    "C-BOUNDED-RETRIES": ("Bounded retries with back-off", "JW-09 BP-05", {".bpmn", ".java", ".kt"},
                          r"retries=\"[1-9]\"|retryBackoff|retry-backoff|getRetries\(\)\s*-\s*1"),
    "C-ERROR-BOUNDARY": ("Error boundary events route failures to a handled path", "BP-05 JW-10", {".bpmn"},
                         r"<(bpmn:)?errorEventDefinition"),
    "C-GATEWAY-DEFAULT": ("Exclusive gateways have a default flow (no dead end on no-match)", "DM-03", {".bpmn"},
                          r"<(bpmn:)?exclusiveGateway[^>]*\sdefault="),
    "C-FEEL-ONLY": ("Camunda 8 FEEL scripts/expressions only (no in-engine script languages)", "BP-01 DM-02", {".bpmn"},
                    r"<zeebe:script\s"),
    "C-DECISION-BINDING": ("Decisions bound to the deployed version", "DM-06", {".bpmn"},
                           r"bindingType=\"(deployment|versionTag)\""),
    "C-CORS-RESTRICTED": ("CORS limited to named origins, credentials off", "JW-19 EX-13", {".java", ".kt"},
                          r"allowedOrigin(Pattern)?s\(\s*\"https?://|allowCredentials\(\s*false"),
    "C-TLS-SMTP": ("Outbound mail over TLS, plain-text content", "JW-11 EX-05", {".bpmn"},
                   r"source=\"(TLS|SSL|STARTTLS)\"|source=\"PLAIN\"\s+target=\"[^\"]*contentType\""),
    "C-SAFE-DOM": ("Front end writes text, not HTML (textContent / sanitizer)", "FM-01 EX-13", {".ts", ".tsx", ".js", ".jsx"},
                   r"\.textContent\s*=|DOMPurify|sanitize\("),
    "C-JSON-ONLY": ("Endpoint restricted to JSON content type", "EX-07", {".java", ".kt"},
                    r"consumes\s*=\s*MediaType\.APPLICATION_JSON"),
    "C-NONROOT": ("Container runs as a non-root user", "PL-05", set(), r"^\s*USER\s+(?!root\b|0\b)\S+"),
    "C-ACTUATOR-MIN": ("Actuator exposure limited", "JW-19", {".yml", ".yaml", ".properties"},
                       r"exposure[.\w-]*include\s*[:=]\s*\"?(health|info|prometheus)"),
    "C-NO-STACKTRACE": ("Stack traces not returned to clients", "JW-19 JW-10", {".yml", ".yaml", ".properties"},
                        r"include-stacktrace\s*[:=]\s*never"),
    "C-DEP-UPDATES": ("Automated dependency updates / SBOM", "PL-07 JW-18", {".yml", ".yaml", ".json", ".xml"},
                      r"package-ecosystem|cyclonedx|dependency-check-maven|\"extends\"\s*:\s*\[\s*\"config:"),
}


def scan(repo):
    repo = Path(repo)
    out = []
    for cid, (title, mitigates, suffixes, rx) in CONTROLS.items():
        pat = re.compile(rx, re.M)
        files = walk(repo, suffixes=suffixes) if suffixes else walk(repo, prefixes=("Dockerfile", "Containerfile"))
        for p in files:
            if is_test(p, repo):
                continue
            text = read(p)
            hits = list(pat.finditer(text))
            if hits:
                line = text.count("\n", 0, hits[0].start()) + 1
                out.append({"control": cid, "title": title, "mitigates": mitigates.split(), "file": p.relative_to(repo).as_posix(),
                            "line": line, "evidence": redact(" ".join(text.splitlines()[line - 1].split()))[:200],
                            "count": len(hits)})
    locks = [p for p in walk(repo, names={"package-lock.json", "yarn.lock", "pnpm-lock.yaml"})]
    if locks:
        out.append({"control": "C-LOCKFILE", "title": "Front-end dependency lockfile committed", "mitigates": ["FM-07", "EX-14"],
                    "file": locks[0].relative_to(repo).as_posix(), "line": 1, "evidence": read(locks[0]).splitlines()[0][:200]
                    if read(locks[0]) else locks[0].name, "count": len(locks)})
    tests = [p for p in walk(repo, suffixes={".java", ".kt", ".ts", ".tsx", ".js"}) if is_test(p, repo)]
    for p in tests:
        text = read(p)
        m = next((n for n in re.finditer(r"void\s+(\w+)\s*\(|(?:it|test)\(\s*['\"]([^'\"]+)", text)
                  if SECURITY_TEST.search(n.group(1) or n.group(2))), None)
        if m:
            line = text.count("\n", 0, m.start()) + 1
            out.append({"control": "C-SEC-TESTS", "title": "Negative / security tests present", "mitigates": ["EX-16"],
                        "file": p.relative_to(repo).as_posix(), "line": line,
                        "evidence": " ".join(text.splitlines()[line - 1].split())[:200], "count": 1})
    return out


def main():
    repo, out = cli(sys.argv, "controls.json")
    import json
    data = scan(repo)
    Path(out).write_text(json.dumps(data, indent=2), encoding="utf-8")
    print("detect_controls: %d control(s) -> %s" % (len(data), out))


if __name__ == "__main__":
    main()
