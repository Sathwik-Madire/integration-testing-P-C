#!/usr/bin/env python3
"""scan_java.py - pattern + light taint scanner for Java/Kotlin job workers, delegates and Spring APIs.

Plain: Checks the application code behind each process step for risky habits, such as building database commands or web addresses from data a user can send.

Usage: python3 scan_java.py <repo_dir> [findings-java.json]
Python 3 stdlib only; complements (does not replace) Semgrep/FindSecBugs when they are installed.
"Tainted" = a name bound from @Variable/@RequestBody/@PathVariable/@RequestParam/@RequestHeader,
getVariable*/variableValue, or assigned from one of those in the same file. Parameters annotated
with @Pattern count as validated for path and command sinks. Test sources are skipped.
"""
import re
import sys

from _common import cli, finding, is_test, read, walk, write_findings

SOURCE_PARAM = re.compile(
    r"@(Variable|RequestBody|PathVariable|RequestParam|RequestHeader)\b(?:\([^)]*\))?((?:\s+@\w+(?:\([^)]*\))?)*)"
    r"\s+(?:final\s+)?[\w.<>?,\[\] ]+?\s+(\w+)\s*[,)]")
ASSIGN = re.compile(r"\b(\w+)\s*=\s*([^;]+);")
LOG_CALL = re.compile(r"\b(log|LOG|logger|LOGGER|AUDIT|audit)\.(trace|debug|info|warn|error)\(")
PII_WORD = re.compile(r"(?i)(e-?mail|phone|ssn|iban|address|birth|passport|card_?num|requesterName|firstName|lastName)")
SECURITY_DEP = re.compile(r"spring-boot-starter-security|spring-security|oauth2-resource-server|keycloak|"
                          r"SecurityFilterChain|@EnableWebSecurity|@EnableMethodSecurity|@PreAuthorize|@Secured|@RolesAllowed")
LIMIT_CFG = re.compile(r"max-http-form-post-size|max-request-size|max-http-request-header-size|max-swallow-size|"
                       r"maxPostSize|StreamReadConstraints|ratelimit|rate-limit|bucket4j|RateLimiter")
LITERAL_ARG = r'(?!\s*"(?:[^"\\]|\\.)*"\s*[),])'

findings = []
REPO = None


def add(rule, path, line, text, message, severity=None, confidence="medium"):
    findings.append(finding(rule, severity, REPO, path, line, text, message, confidence, "scan_java"))


def taint(text):
    """(tainted names, names validated with @Pattern)"""
    tainted, validated = set(), set()
    for m in SOURCE_PARAM.finditer(text):
        tainted.add(m.group(3))
        if "@Pattern" in (m.group(2) or ""):
            validated.add(m.group(3))
    for m in re.finditer(r"\b(\w+)\s*=\s*[^;]*(getVariable|getVariablesAsMap|variableValue|getVariables\()", text):
        tainted.add(m.group(1))
    for _ in range(2):
        for m in ASSIGN.finditer(text):
            if m.group(1) not in tainted and re.search(r"\b(%s)\b" % "|".join(map(re.escape, tainted)) if tainted else r"$^", m.group(2)):
                tainted.add(m.group(1))
    return tainted - {"job", "this"}, validated


def uses(line, names):
    return bool(names) and bool(re.search(r"\b(%s)\b" % "|".join(map(re.escape, names)), line))


def scan_file(p, text, repo_ctx):
    tainted, validated = taint(text)
    dirty = tainted - validated
    lines = text.splitlines()
    is_worker = "@JobWorker" in text or "JavaDelegate" in text or "ExternalTaskHandler" in text \
        or "/worker" in str(p).replace("\\", "/").lower()
    is_controller = bool(re.search(r"@(Rest)?Controller\b", text))
    has = lambda rx: re.search(rx, text) is not None  # noqa: E731

    for i, line in enumerate(lines, 1):
        s = line.strip()
        if s.startswith(("//", "*", "/*", "import ")):
            continue
        # JW-01 SQL injection
        if re.search(r'"[^"]*\b(SELECT|INSERT|UPDATE|DELETE|MERGE)\b[^"]*"\s*\+|\+\s*"[^"]*\b(WHERE|FROM|VALUES|SET|ORDER BY)\b'
                     r'|String\.format\(\s*"[^"]*\b(SELECT|INSERT|UPDATE|DELETE)\b|\.formatted\(|createNativeQuery\([^;]*\+'
                     r'|@Query\([^)]*\$\{', line, re.I) and re.search(r"(?i)select|insert|update|delete|query", line):
            add("JW-01", p, i, s, "SQL built by concatenation/formatting. Use bind parameters (? or :name).",
                "Critical", "high" if uses(line, tainted) else "medium")
        # JW-02 OS command injection
        if re.search(r"Runtime\.getRuntime\(\)\.exec\(" + LITERAL_ARG, line) or (
                "new ProcessBuilder(" in line and (re.search(r'"(sh|bash|zsh|cmd|cmd\.exe|powershell|/bin/sh)"', line)
                                                   or re.search(r"ProcessBuilder\([^;]*\+", line))):
            add("JW-02", p, i, s, "OS command with variable data or through a shell. Pass argument lists, no shell, validate.",
                "Critical", "high")
        # JW-03 expression injection
        if re.search(r"parseExpression\(" + LITERAL_ARG + r"|createValueExpression\(|GroovyShell\(\)\.evaluate\(|"
                     r"Ognl\.getValue\(|MVEL\.eval\(|\.eval\(" + LITERAL_ARG, line) and \
                re.search(r"parseExpression|ValueExpression|Groovy|Ognl|MVEL|ScriptEngine|\.eval\(", text):
            if ".eval(" not in line or has(r"ScriptEngine|GroovyShell|MVEL|Ognl"):
                add("JW-03", p, i, s, "Expression/script text that is not a literal is evaluated. Never evaluate variable content.",
                    "Critical", "high")
        if "StandardEvaluationContext" in line:
            add("JW-03", p, i, s, "StandardEvaluationContext allows reflection; use SimpleEvaluationContext.", "High", "medium")
        # JW-04 unsafe deserialization
        if re.search(r"new ObjectInputStream\(|\.readObject\(\)|new XMLDecoder\(|XStream\(\)|\.fromXML\(|"
                     r"activateDefaultTyping|enableDefaultTyping|use\s*=\s*JsonTypeInfo\.Id\.CLASS|Id\.CLASS|"
                     r"new Yaml\(\s*\)|serializationDataFormat\(\s*(Variables\.)?SerializationDataFormats\.JAVA|"
                     r"application/x-java-serialized-object", line):
            add("JW-04", p, i, s, "Unsafe deserialization. Use typed JSON DTOs, SafeConstructor or an ObjectInputFilter.",
                "High", "high")
        # JW-05 SSRF
        m = re.search(r"(getForObject|getForEntity|postForObject|postForEntity|exchange|openConnection)\(\s*(\w+)\s*[,)]"
                      r"|new URL\(\s*(\w+)\s*\)|URI\.create\(\s*(\w+)\s*\)|\.uri\(\s*(\w+)\s*\)", line)
        if m:
            var = next(g for g in m.groups()[1:] if g)
            if var in tainted or re.search(r"(?i)url|uri|link|callback|webhook|endpoint", var):
                add("JW-05", p, i, s, "Outbound request to a URL taken from variable data. Allow-list hosts, block private ranges.",
                    "High", "high" if var in tainted else "medium")
        if re.search(r"followRedirects\(\s*(true|HttpClient\.Redirect\.ALWAYS)", line):
            add("JW-05", p, i, s, "Redirects followed automatically; re-check the host after redirects.", "Medium", "medium")
        # JW-07 sensitive data in logs / log forging
        if LOG_CALL.search(line):
            args = line[line.find("(") + 1:]
            if re.search(r"getVariables|getVariablesAsMap|getBody\(|Authorization|password|secret|token", args, re.I):
                add("JW-07", p, i, s, "Whole variable sets, bodies or credentials written to logs.", "Medium", "high")
            elif PII_WORD.search(args):
                add("JW-07", p, i, s, "Personal data written to logs (also EX-11: log retention/access).", "Medium", "high")
            elif re.search(r'"\s*\+\s*\w', args) and uses(args, tainted):
                add("JW-07", p, i, s, "Caller data concatenated into a log line: log forging (CR/LF). Use placeholders, strip CR/LF.",
                    "Medium", "medium")
        # JW-08 over-fetching
        if re.search(r"fetchAllVariables\s*=\s*true", line):
            add("JW-08", p, i, s, "fetchAllVariables = true. List only the variables the worker needs.", "Medium", "high")
        if "getVariablesAsMap()" in line and "@JobWorker" in text and not has(r"fetchVariables\s*="):
            add("JW-08", p, i, s, "All variables fetched and read as a map; declare fetchVariables / @Variable.", "Medium", "medium")
        # JW-09 timeouts / retries
        if re.search(r"new RestTemplate\(\s*\)|HttpClient\.newHttpClient\(\)|new OkHttpClient\(\s*\)", line) or \
                (re.search(r"RestClient\.(create|builder)\(|WebClient\.(create|builder)\(|HttpClient\.newBuilder\(\)", line)
                 and not has(r"(?i)requestFactory|connectTimeout|readTimeout|responseTimeout|\.timeout\(")):
            add("JW-09", p, i, s, "HTTP client without connect/read timeouts: slow peers hold jobs and threads.", "Medium", "high")
        if re.search(r"retries\(\s*\d{3,}|maxJobsActive\s*=\s*\d{4,}", line):
            add("JW-09", p, i, s, "Very large retry count / maxJobsActive.", "Medium", "high")
        # JW-10 internals in error messages
        if re.search(r"errorMessage\(\s*\w+\.(toString|getMessage)\(\)|printStackTrace\(|"
                     r"(jobError|bpmnError|newThrowErrorCommand|throwError|newFailCommand)\([^;]*\.getMessage\(\)|"
                     r"forStatusAndDetail\([^;]*\.getMessage\(\)|body\(\s*\w+\.getMessage\(\)\)", line):
            add("JW-10", p, i, s, "Exception text flows into incidents/BPMN errors/HTTP responses. Verify it cannot carry "
                "SQL, paths, hosts or caller input; otherwise use a fixed message plus a correlation id.", "Medium", "low")
        # JW-11 TLS
        if re.search(r"usePlaintext\(|setDefaultHostnameVerifier\([^;]*->\s*true|ALLOW_ALL_HOSTNAME_VERIFIER|"
                     r"NoopHostnameVerifier|TrustAllStrategy|InsecureTrustManagerFactory|TrustSelfSignedStrategy", line):
            add("JW-11", p, i, s, "Plaintext connection or disabled certificate/hostname checks.", "High", "high")
        if re.search(r"void\s+checkServerTrusted\([^)]*\)\s*\{\s*\}", line):
            add("JW-11", p, i, s, "TrustManager accepts every certificate.", "High", "high")
        # JW-12 path traversal / zip slip
        if (re.search(r"new File\([^;]*\+|(Paths\.get|Path\.of)\([^;]*,\s*\w+|\.resolve\(\s*\w+\s*\)", line) and uses(line, dirty)
                and not has(r"normalize\(\)[^;]*;[\s\S]*startsWith\(")) or ("entry.getName()" in line or
                                                                           re.search(r"\w+Entry\.getName\(\)", line)) \
                and not has(r"startsWith\("):
            add("JW-12", p, i, s, "File path built from variable data (or zip entry name). Normalize and check the base directory.",
                "High", "high")
        # JW-13 XXE
        if re.search(r"(DocumentBuilderFactory|SAXParserFactory|XMLInputFactory|TransformerFactory|SchemaFactory)\.newInstance\(|"
                     r"new SAXReader\(|XMLReaderFactory\.createXMLReader\(|createUnmarshaller\(", line) and \
                not has(r"disallow-doctype-decl|FEATURE_SECURE_PROCESSING|ACCESS_EXTERNAL_DTD|SUPPORT_DTD|IS_SUPPORTING_EXTERNAL_ENTITIES"):
            add("JW-13", p, i, s, "XML parser without XXE hardening.", "High", "high")
        # JW-14 weak crypto / randomness
        if re.search(r'getInstance\(\s*"(MD5|SHA-?1|DES|DESede|RC4|RC2)"|"[A-Z]+/ECB/|Cipher\.getInstance\(\s*"AES"\s*\)', line):
            add("JW-14", p, i, s, "Weak algorithm or ECB mode.", "Medium", "high")
        if re.search(r"new\s+Random\(|Math\.random\(", line) and re.search(r"(?i)token|otp|password|secret|nonce|salt|code|key", text):
            add("JW-14", p, i, s, "Predictable random in security-relevant code; use SecureRandom.", "Medium", "medium")
        # JW-16 reflection
        if re.search(r"Class\.forName\(" + LITERAL_ARG + r"|\.loadClass\(" + LITERAL_ARG +
                     r'|getBean\(\s*(?!"|\w+\.class)\(?\s*\w|\.getMethod\(' + LITERAL_ARG, line):
            add("JW-16", p, i, s, "Class/bean/method chosen at runtime; use an explicit allow-list map.", "High", "high")
        # JW-19 framework configuration in code
        if re.search(r"csrf\(\s*\w+\s*->\s*\w+\.disable\(\)\)|csrf\(\)\.disable\(\)|anyRequest\(\)\.permitAll\(\)|"
                     r'@CrossOrigin\(\s*(origins\s*=\s*)?"\*"|allowedOrigins\(\s*"\*"|allowedOriginPatterns\(\s*"\*"', line):
            add("JW-19", p, i, s, "CSRF disabled, everything permitted, or CORS open to every origin.", "High", "high")
        # EX-05 mail built from caller data
        if re.search(r"(?i)(mail\w*|smtp\w*)\.send\(|setTo\(|setSubject\(|addRecipients?\(", line) and uses(line, tainted):
            add("EX-05", p, i, s, "Recipient/subject/body of an outgoing message taken from caller data.", "Medium", "medium")
        # EX-09 dedupe keyed by business id
        if re.search(r"(?i)\b(recorded|seen|processed|handled|dedup\w*|idempot\w*|assigned)\w*\.(add|put|putIfAbsent)\(", line):
            add("EX-09", p, i, s, "Duplicate suppression keyed by a business id. If that id is caller-supplied, a caller can "
                "pre-claim it and silently suppress another request's processing/audit.", "Medium", "medium")
        # EX-12 poison job
        if is_worker and re.search(r"\(\(\s*(Map|List|String)\b[^)]*\)\s*\w+\)|\(\s*(String|Map<[^>]*>|List<[^>]*>|Integer|Long)\s*\)"
                                   r"\s*(\w+\.getVariable\(|\w+\.get\()", line):
            add("EX-12", p, i, s, "Unchecked cast of a process variable: malformed input throws, the job retries and "
                "ends in an incident. Validate type and throw a BPMN error.", "Medium", "medium")
        # EX-17 correlation key from caller data
        if re.search(r"correlationKey\(" + LITERAL_ARG, line) and uses(line, tainted):
            add("EX-17", p, i, s, "Message correlation key from caller data.", "Medium", "medium")
        # EX-18 fail-open defaults
        if re.search(r"matchIfMissing\s*=\s*true", line) and re.search(r"(?i)stub|mock|fake|noop|dummy|inmemory|simulat", text):
            add("EX-18", p, i, s, "Stub/mock implementation becomes active whenever the property is missing: a production "
                "deployment that forgets the setting silently fakes the integration.", "Medium", "high")
        # Controllers: EX-01 / EX-02 / EX-07 / EX-08
        if is_controller:
            sig = " ".join(lines[i - 1:i + 3])
            if re.search(r"@(Post|Put|Delete|Patch)Mapping|@RequestMapping\([^)]*method", line) and not repo_ctx["secured"]:
                add("EX-01", p, i, s, "State-changing endpoint and no authentication/authorization layer in the project "
                    "(no Spring Security / method security found).", "High", "medium")
            if re.search(r"@(Get|Delete|Put|Patch)Mapping", line) and \
                    re.search(r"@PathVariable[^,)]*\s(\w*(Id|Key|Number|No|Ref))\b", sig) and \
                    not has(r"@PreAuthorize|@PostAuthorize|@AuthenticationPrincipal|Principal|Authentication\b|owner|tenant"):
                add("EX-02", p, i, s, "Object fetched by caller-supplied id/key with no ownership check: any caller can "
                    "read other records (keys are often sequential/guessable).", "High", "medium")
            if "@RequestBody" in line:
                if re.search(r"@RequestBody\s+(final\s+)?(Map|HashMap|JsonNode|ObjectNode|Object)\b", line):
                    add("EX-08", p, i, s, "Untyped request body: every field the caller sends becomes process data. "
                        "Bind to a DTO with an explicit field list.", "Medium", "high")
                if not re.search(r"@Valid|@Validated", sig) or not repo_ctx["limits"]:
                    add("EX-07", p, i, s, "Request body without %s." % " and ".join(
                        x for x, ok in (("bean validation (@Valid)", re.search(r"@Valid|@Validated", sig)),
                                        ("configured size/rate limits", repo_ctx["limits"])) if not ok),
                        "Medium", "medium")

    # File-level heuristics (one finding per file, anchored at the first relevant line)
    def first(rx):
        for i, line in enumerate(lines, 1):
            if re.search(rx, line) and not line.lstrip().startswith(("import ", "//", "*")):
                return i, line.strip()
        return None

    if is_worker:
        for m in re.finditer(r"@Variable\b[^,)]*?\s(\w*(Id|Number|No|Account\w*))\s*[,)]", text):
            if not has(r"(?i)tenant|owner|principal|requester\w*Id|userId|currentUser|authoriz"):
                ln = text.count("\n", 0, m.start()) + 1
                add("JW-15", p, ln, lines[ln - 1].strip(), "Worker acts on caller-supplied id '%s' with no visible ownership/"
                    "tenant check." % m.group(1), "High", "low")
                break
        hit = first(r"\.(charge|pay|refund|transfer|sendEmail|publish|insert|issue)\w*\(")
        if "@JobWorker" in text and hit and not has(r"(?i)idempot|exists|alreadyProcessed|dedup|unique|recorded|ifAbsent"):
            add("JW-17", p, hit[0], hit[1], "Side effect with no idempotency key or 'already done' check; job delivery is "
                "at-least-once.", "Medium", "low")
        if "ExternalTaskClient" in text and ".subscribe(" in text and ".variables(" not in text:
            hit = first(r"\.subscribe\(")
            add("JW-08", p, hit[0], hit[1], "External task subscription fetches all variables.", "Medium", "medium")
    # EX-03: hand-built HTTP client to the Camunda REST API that never authenticates
    hit = first(r"(RestClient|WebClient)\.builder\(\)")
    if hit and re.search(r"(?i)camunda|zeebe|operate|tasklist", text) and \
            not has(r"(?i)Authorization|bearer|oauth|ClientRegistration|CredentialsProvider|setBearerAuth|basicAuth|"
                    r"requestInterceptor|defaultHeaders\(\s*h\s*->"):
        add("EX-03", p, hit[0], hit[1], "Hand-built client for the Camunda REST API sends no credentials: it only works "
            "against an unprotected cluster, and no configuration can secure it. Use the auto-configured "
            "CamundaClient or add an OAuth client-credentials interceptor.", "High", "medium")
    if re.search(r"(?i)audit", p.name):
        hit = first(r"CopyOnWriteArrayList|new ArrayList|ConcurrentHashMap|newKeySet\(")
        if hit and not has(r"Repository|JdbcTemplate|EntityManager|KafkaTemplate|\.save\(|Appender|Files\.write"):
            add("EX-10", p, hit[0], hit[1], "Audit trail held in memory: lost on restart, per instance, no tamper "
                "protection. Use an append-only durable store.", "Medium", "high")


def scan(repo):
    global REPO
    REPO = repo
    build = " ".join(read(p) for p in walk(repo, names={"pom.xml", "build.gradle", "build.gradle.kts"}))
    code = {p: read(p) for p in walk(repo, suffixes={".java", ".kt"}) if not is_test(p, repo)}
    cfg = " ".join(read(p) for p in walk(repo, suffixes={".yml", ".yaml", ".properties"}))
    ctx = {"secured": bool(SECURITY_DEP.search(build) or any(SECURITY_DEP.search(t) for t in code.values())),
           "limits": bool(LIMIT_CFG.search(cfg) or any(LIMIT_CFG.search(t) for t in code.values()))}
    for p, text in code.items():
        scan_file(p, text, ctx)
    return findings


def main():
    repo, out = cli(sys.argv, "findings-java.json")
    kept = write_findings(scan(repo), out)
    print("scan_java: %d finding(s) -> %s" % (len(kept), out))


if __name__ == "__main__":
    main()
