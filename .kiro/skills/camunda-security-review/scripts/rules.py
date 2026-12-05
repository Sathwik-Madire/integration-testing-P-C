#!/usr/bin/env python3
"""rules.py - the rule catalogue (single source of truth for IDs, default severity and gate).

source "report" = Camunda_Pre-Production_Security_Scanning_Report.pdf
source "extension" = added by this skill for gaps the report omits or only touches.
gate: Block | Block if confirmed | Warn | Report

Usage: python3 rules.py --md        print references/rule-catalogue.md
"""
import sys

from plain import PLAIN

# id: (title, severity, cwe, gate, detection, ref-file)
_R = {
    "JW-01": ("SQL injection from process variables", "Critical", "CWE-89", "Block", "scan_java, Semgrep, agent flow trace", "java-rules"),
    "JW-02": ("OS command injection", "Critical", "CWE-78", "Block", "scan_java, Semgrep", "java-rules"),
    "JW-03": ("Expression injection (SpEL/JUEL/OGNL/MVEL/Groovy)", "Critical", "CWE-917", "Block", "scan_java, scan_models, Semgrep", "java-rules"),
    "JW-04": ("Unsafe deserialization", "High", "CWE-502", "Block", "scan_java, Semgrep", "java-rules"),
    "JW-05": ("Server-side request forgery", "High", "CWE-918", "Block", "scan_java, agent (allow-list?)", "java-rules"),
    "JW-06": ("Hard-coded credentials and keys", "High", "CWE-798", "Block", "scan_config, gitleaks", "java-rules"),
    "JW-07": ("Sensitive data in logs, log forging", "Medium", "CWE-532", "Warn", "scan_java, agent", "java-rules"),
    "JW-08": ("Over-fetching and unvalidated variables", "Medium", "CWE-20", "Warn", "scan_java, agent", "java-rules"),
    "JW-09": ("Missing timeouts, unbounded retries", "Medium", "CWE-400", "Warn", "scan_java, scan_models", "java-rules"),
    "JW-10": ("Internals leaked through error messages", "Medium", "CWE-209", "Warn", "scan_java, scan_config, agent", "java-rules"),
    "JW-11": ("Plaintext connections / disabled TLS checks", "High", "CWE-319", "Block", "scan_java, scan_config", "java-rules"),
    "JW-12": ("Path traversal / Zip Slip", "High", "CWE-22", "Block", "scan_java, Semgrep", "java-rules"),
    "JW-13": ("XXE in worker XML parsing", "High", "CWE-611", "Block", "scan_java, FindSecBugs", "java-rules"),
    "JW-14": ("Weak crypto / predictable randomness", "Medium", "CWE-327", "Warn", "scan_java, FindSecBugs", "java-rules"),
    "JW-15": ("Broken authorization / tenant mix-up in workers", "High", "CWE-639", "Block if confirmed", "scan_java (candidates), agent", "java-rules"),
    "JW-16": ("Dynamic class loading / reflection from variables", "High", "CWE-470", "Block", "scan_java, Semgrep", "java-rules"),
    "JW-17": ("Non-idempotent side effects", "Medium", "CWE-841", "Warn", "scan_java (candidates), agent", "java-rules"),
    "JW-18": ("Vulnerable / end-of-life dependencies", "High", "CWE-1395", "Block", "scan_config, OSV/Trivy, agent", "java-rules"),
    "JW-19": ("Spring Boot / Camunda configuration mistakes", "High", "CWE-16", "Block", "scan_config, scan_java", "java-rules"),
    "BP-01": ("Script tasks, listeners, script conditions (Camunda 7 / non-FEEL)", "Critical", "CWE-94", "Block", "scan_models", "bpmn-rules"),
    "BP-02": ("Risky expressions / delegateExpression / dynamic job type", "High", "CWE-917", "Block", "scan_models", "bpmn-rules"),
    "BP-03": ("Secrets and environment details inside the model", "High", "CWE-798", "Block", "scan_models, gitleaks", "bpmn-rules"),
    "BP-04": ("DOCTYPE / XXE / external includes in BPMN", "High", "CWE-611", "Block", "scan_models", "bpmn-rules"),
    "BP-05": ("Denial of service by design (timers, loops, multi-instance)", "Medium", "CWE-400", "Warn", "scan_models, agent", "bpmn-rules"),
    "BP-06": ("Access control / data exposure in process design", "Medium", "CWE-862", "Warn", "scan_models, agent", "bpmn-rules"),
    "BP-07": ("Job type hijacking / model-worker mismatch", "Medium", "CWE-284", "Warn", "scan_models (cross-ref), agent", "bpmn-rules"),
    "DM-01": ("DOCTYPE / XXE in DMN", "High", "CWE-611", "Block", "scan_models", "dmn-rules"),
    "DM-02": ("Non-FEEL expression language", "High", "CWE-94", "Block", "scan_models", "dmn-rules"),
    "DM-03": ("Fail-open, overlapping or shadowed rules", "High", "CWE-840", "Block if confirmed", "scan_models (coverage), agent", "dmn-rules"),
    "DM-04": ("Expression denial of service (huge ranges, ReDoS)", "Medium", "CWE-1333", "Warn", "scan_models", "dmn-rules"),
    "DM-05": ("Sensitive data / secrets in DMN", "Medium", "CWE-200", "Warn", "scan_models, gitleaks", "dmn-rules"),
    "DM-06": ("External imports and references", "Low", "CWE-829", "Report", "scan_models", "dmn-rules"),
    "FM-01": ("XSS in embedded HTML forms / form scripts", "High", "CWE-79", "Block", "scan_models", "forms-rules"),
    "FM-02": ("Unsafe rich text, links, expressions in forms", "Medium", "CWE-79", "Warn", "scan_models", "forms-rules"),
    "FM-03": ("Client-side-only validation", "High", "CWE-602", "Block if confirmed", "scan_models (cross-ref), agent", "forms-rules"),
    "FM-04": ("Sensitive data in form definitions", "Medium", "CWE-200", "Warn", "scan_models", "forms-rules"),
    "FM-05": ("ReDoS in form patterns", "Low", "CWE-1333", "Report", "scan_models", "forms-rules"),
    "FM-06": ("File upload handling", "Medium", "CWE-434", "Warn", "scan_models, agent", "forms-rules"),
    "FM-07": ("Front-end supply chain", "Medium", "CWE-1395", "Warn", "scan_config marker, npm audit/OSV", "forms-rules"),
    "PL-01": ("Camunda 7 Community Edition in use", "High", "CWE-1104", "Block", "scan_config", "platform-rules"),
    "PL-02": ("Camunda 7 engine below reported fix line", "Critical", "CWE-917", "Block", "scan_config", "platform-rules"),
    "PL-03": ("Zeebe / Camunda 8 on an old patch line", "High", "CWE-1104", "Block if confirmed", "scan_config, agent (online notices)", "platform-rules"),
    "PL-04": ("Zeebe plaintext/no OAuth, credentials in Helm/env", "High", "CWE-319", "Block", "scan_config", "platform-rules"),
    "PL-05": ("Container runs as root / latest tag / writable FS", "Medium", "CWE-250", "Warn", "scan_config", "platform-rules"),
    "PL-06": ("REST API / web apps exposed without gateway + auth", "High", "CWE-306", "Block if confirmed", "scan_config, agent", "platform-rules"),
    "PL-07": ("No SBOM / scheduled dependency scan", "Medium", "CWE-1104", "Warn", "scan_config", "platform-rules"),
    "EX-01": ("State-changing API without authentication/authorization layer", "High", "CWE-306", "Block if confirmed", "scan_java, agent", "extension-rules"),
    "EX-02": ("Object-level authorization missing on id/key lookups (BOLA/IDOR)", "High", "CWE-639", "Block if confirmed", "scan_java, agent", "extension-rules"),
    "EX-03": ("Camunda 8 cluster access control (auth none, demo users, authorizations, tenancy)", "High", "CWE-306", "Block if confirmed", "scan_config, agent", "extension-rules"),
    "EX-04": ("Externally influenced decision triggers a privileged business action", "Medium", "CWE-840", "Warn", "scan_models (graph), agent", "extension-rules"),
    "EX-05": ("Outbound message injection / relay (e-mail, chat, SMS connectors)", "Medium", "CWE-74", "Warn", "scan_models, scan_java", "extension-rules"),
    "EX-06": ("Connector security (URL from variable, unsigned webhooks, secret handling)", "High", "CWE-918", "Block if confirmed", "scan_models, agent", "extension-rules"),
    "EX-07": ("Unrestricted resource consumption at the API (size, depth, rate)", "Medium", "CWE-770", "Warn", "scan_java, scan_config", "extension-rules"),
    "EX-08": ("Mass assignment: untyped request body forwarded as process variables", "Medium", "CWE-915", "Warn", "scan_java", "extension-rules"),
    "EX-09": ("Client-generated / client-supplied identifiers trusted as keys", "Medium", "CWE-345", "Warn", "scan_java, scan_config, agent", "extension-rules"),
    "EX-10": ("Audit and log integrity (non-durable, tamperable, missing security events)", "Medium", "CWE-778", "Warn", "scan_java, agent", "extension-rules"),
    "EX-11": ("Personal data lifecycle (variables, history, logs, e-mails, retention)", "Medium", "CWE-359", "Warn", "scan_java, scan_models, agent", "extension-rules"),
    "EX-12": ("Poison job: unchecked casts / null variables cause retry storms", "Medium", "CWE-20", "Warn", "scan_java", "extension-rules"),
    "EX-13": ("HTTP security headers, CORS/CSRF, SPA hardening", "Medium", "CWE-693", "Warn", "scan_config, scan_java", "extension-rules"),
    "EX-14": ("Supply chain beyond CVEs (repos over HTTP, unpinned, CDN without SRI)", "Medium", "CWE-829", "Warn", "scan_config", "extension-rules"),
    "EX-15": ("Repository hygiene (env files, keys, internal data, generated artifacts)", "Low", "CWE-538", "Report", "scan_config", "extension-rules"),
    "EX-16": ("No security test evidence (authz/negative/abuse tests)", "Low", "CWE-1059", "Report", "scan_config, agent", "extension-rules"),
    "EX-17": ("Message correlation / start-event abuse", "Medium", "CWE-639", "Warn", "scan_models, scan_java, agent", "extension-rules"),
    "EX-18": ("Fail-open defaults: stub/mock/no-op adapters active unless configured", "Medium", "CWE-1188", "Warn", "scan_java, scan_config", "extension-rules"),
}

FIX = {
    "JW-01": "Use bind parameters (? / :name) everywhere; map dynamic sort/column names through an allow-list.",
    "JW-02": "Prefer a Java library; otherwise ProcessBuilder with a fixed argument list, no shell, allow-listed values.",
    "JW-03": "Never evaluate text from variables; pass values as data (DMN/FEEL parameters). SpEL: SimpleEvaluationContext.",
    "JW-04": "Map JSON to explicit DTOs without default typing; SnakeYAML SafeConstructor; ObjectInputFilter allow-list.",
    "JW-05": "Store a partner id, look the URL up server-side; else https + exact host allow-list, block private ranges, no redirects.",
    "JW-06": "Move the value to env/vault/K8s secret (${...} or {{secrets.X}}) and rotate it - it stays in git history.",
    "JW-07": "Log job key, type, process instance key and a business id only; mask personal data; strip CR/LF.",
    "JW-08": "Declare fetchVariables / @Variable per value; validate type, length, format, range; fail with a BPMN error.",
    "JW-09": "Set connect/read timeouts on every client; bounded retries with back-off; job timeout > call timeout.",
    "JW-10": "Log the exception server-side with a correlation id; give incidents/clients a fixed message plus that id.",
    "JW-11": "TLS everywhere with proper CA trust; OAuth for Zeebe; allow plaintext only in a dev profile.",
    "JW-12": "Generate file names (UUID); normalize and check target.startsWith(base); limit archive size/entries.",
    "JW-13": "disallow-doctype-decl=true, FEATURE_SECURE_PROCESSING, no external DTD/schema, XInclude off.",
    "JW-14": "SecureRandom; AES-GCM; bcrypt/scrypt/Argon2 for passwords; keys from a KMS.",
    "JW-15": "Carry the requester identity/tenant set by trusted code and enforce ownership in the query; add an A-cannot-read-B test.",
    "JW-16": "Replace class/bean names from variables with an explicit Map<String, Handler> allow-list.",
    "JW-17": "Use an idempotency key (job/business key) with the downstream system or a unique-constraint outcome table.",
    "JW-18": "Upgrade to a supported, patched line; enable Dependabot/Renovate and nightly OSV/Trivy scans.",
    "JW-19": "Expose only health on a separate port; no H2 console/devtools/default users; keep CSRF; CORS with named origins.",
    "BP-01": "Replace the script with a job worker or DMN; if unavoidable, restrict deployment rights and remove unused script engines.",
    "BP-02": "Use fixed bean names and fixed job types; keep expressions to simple variable reads and comparisons.",
    "BP-03": "Reference secrets by name ({{secrets.X}}) and environment-specific configuration instead of literals.",
    "BP-04": "Fail the pipeline on DOCTYPE/ENTITY in models; patch the engine; restrict who can deploy.",
    "BP-05": "Add counters/maximums, bounded collections, slower timers with repetition limits, boundary timers.",
    "BP-06": "Define assignee/candidate groups for every user task; keep sensitive data out of variables (pass references); set history TTL.",
    "BP-07": "Use namespaced job types, separate worker credentials/tenants per application, fetchVariables.",
    "DM-01": "Block DOCTYPE/ENTITY in the pipeline; parse with hardened parsers.",
    "DM-02": "Allow FEEL only; record approved exceptions and migrate them.",
    "DM-03": "Add an explicit default rule that rejects or routes to manual review; remove overlaps; test limit-1/limit/limit+1/null.",
    "DM-04": "Cap list sizes and input length; avoid nested-quantifier regexes.",
    "DM-05": "Use synthetic data; protect decision evaluation endpoints.",
    "DM-06": "Import only models from the same repository and review them like code.",
    "FM-01": "Write data with textContent/.text(); tighten CSP; move to Camunda Forms where possible.",
    "FM-02": "Show caller values only in plain-text components; allow https links only.",
    "FM-03": "Repeat every form limit in the worker/DMN and add a negative test that completes the task with an out-of-range value.",
    "FM-04": "No secrets or real personal data in form definitions; load only needed variables; mask personal data.",
    "FM-05": "Use simple anchored patterns with length limits.",
    "FM-06": "Limit type and size, scan uploads, store under generated names.",
    "FM-07": "Pin and scan front-end dependencies (npm audit/OSV); keep Modeler and plugins current.",
    "PL-01": "Plan migration to Camunda 8 or move to Camunda 7 Enterprise (artifacts or version with the -ee suffix); track it as a release risk.",
    "PL-02": "Upgrade the engine to 7.23.17 / 7.24.14 or later (Enterprise builds only; CVE-2026-109432 is in the CVE record, no Camunda security notice found).",
    "PL-03": "Compare the version with Camunda security notices (RSS) and upgrade to the latest patch of the line.",
    "PL-04": "Use TLS and OAuth client credentials for Zeebe; keep credentials out of Helm values/env files.",
    "PL-05": "Pin the base image by version/digest; run as a non-root USER; read-only root filesystem.",
    "PL-06": "Put REST/web apps behind a gateway with authentication; enable the engine authentication filter.",
    "PL-07": "Generate an SBOM (CycloneDX) per build and schedule dependency scans (Dependabot/Renovate + OSV).",
    "EX-01": "Add Spring Security (OAuth2 resource server/OIDC) on /api/**; deny by default; rate-limit public start endpoints.",
    "EX-02": "Bind each process instance to its requester at start and check ownership before returning status/variables.",
    "EX-03": "Use OIDC client credentials (auth.method: oidc) and TLS for all non-local profiles; enable authorizations.",
    "EX-04": "Do not let callers choose privileged outcomes: derive severity server-side, or require a review step before the action.",
    "EX-05": "Send only to verified/allow-listed recipients; cap lengths, strip CR/LF, keep content type plain text.",
    "EX-06": "Resolve connector URLs from configuration; enable HMAC/auth on inbound webhooks; secrets via {{secrets.X}}.",
    "EX-07": "Validate with @Valid DTOs (@Size/@Email/@Pattern); set request size limits and rate limiting.",
    "EX-08": "Bind the request to a typed DTO with an explicit field list; map it to process variables in code.",
    "EX-09": "Generate identifiers server-side (UUID) and key duplicate suppression on server-generated ids.",
    "EX-10": "Write audit events to an append-only durable store with timestamps and actor; alert on gaps.",
    "EX-11": "Minimise personal data in variables, logs and messages; set history TTL; document retention.",
    "EX-12": "Validate variable types before use; throw a BPMN error for malformed input instead of failing the job.",
    "EX-13": "Set CSP/HSTS/X-Content-Type-Options; avoid raw HTML sinks; keep tokens out of web storage.",
    "EX-14": "Use https repositories, committed lockfiles and Subresource Integrity for CDN scripts.",
    "EX-15": "Remove env files/keys from git (keep *.example), rotate exposed values, add them to .gitignore.",
    "EX-16": "Add negative tests: unauthorised access, other-user access, out-of-range and malformed input.",
    "EX-17": "Derive correlation keys server-side (non-guessable) and restrict which systems may publish messages.",
    "EX-18": "Make the safe mode the default: fail startup when the integration mode is missing in production.",
}

# Authentication / authorization (login, roles, object ownership, cluster credentials). Out of scope by default:
# these findings are dropped by merge_report.py unless --include-auth is given (identity is assumed to be handled
# by the platform: gateway, IdP, Camunda Identity). Findings tagged topic="auth" (e.g. unassigned user tasks)
# are treated the same way.
AUTH_RULES = {"EX-01", "EX-02", "EX-03", "PL-06", "JW-15"}

# EX-* close gaps in the source report.
EXTENSION_PREFIXES = ("EX-",)

RULES = {k: {"title": v[0], "severity": v[1], "cwe": v[2], "gate": v[3], "detection": v[4],
             "ref": v[5], "source": "extension" if k.startswith(EXTENSION_PREFIXES) else "report", "fix": FIX[k],
             "scope": "auth" if k in AUTH_RULES else "core",
             "plain_title": PLAIN[k][0], "plain_impact": PLAIN[k][1], "plain_fix": PLAIN[k][2]}
         for k, v in _R.items()}


def to_markdown():
    out = ["# Rule catalogue", "",
           "Scope `auth` = authentication/authorization rules; out of scope by default (enable with `--include-auth`).", "",
           "Generated by `python3 scripts/rules.py --md`. Do not edit by hand.",
           "`extension` rules are not in the source report; they close gaps found when reviewing real projects.", "",
           "| ID | Issue | Default severity | CWE | Gate | Detection | Source | Scope | Details |",
           "|----|-------|------------------|-----|------|-----------|--------|-------|---------|"]
    for k, r in RULES.items():
        out.append("| %s | %s | %s | %s | %s | %s | %s | %s | references/%s.md |" % (
            k, r["title"], r["severity"], r["cwe"], r["gate"], r["detection"], r["source"], r["scope"], r["ref"]))
    return "\n".join(out) + "\n"


if __name__ == "__main__":
    if "--md" in sys.argv:
        sys.stdout.write(to_markdown())
    else:
        raise SystemExit(__doc__)
