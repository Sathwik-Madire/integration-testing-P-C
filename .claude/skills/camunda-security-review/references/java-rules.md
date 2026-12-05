# Java / Spring Boot job workers (JW-01 .. JW-19)

Load when the inventory lists `java` files (Camunda 8 job workers, Camunda 7 JavaDelegates or external-task
handlers, Spring controllers). Mindset: **process variables are untrusted input**. They come from forms, REST
start calls, messages and other systems. Trace every `getVariable*`, `@Variable`, `@VariablesAsType`,
`@RequestBody`, `@PathVariable` value to its sink (SQL, command, path, URL, expression engine, deserializer,
reflection, log line, HTTP response, outgoing message).
JW-15 is an authorization rule: out of scope unless the review runs with `--include-auth`.

## Contents
JW-01 SQL · JW-02 command · JW-03 expression · JW-04 deserialization · JW-05 SSRF · JW-06 secrets ·
JW-07 logs · JW-08 over-fetching · JW-09 timeouts · JW-10 error leaks · JW-11 TLS · JW-12 paths ·
JW-13 XXE · JW-14 crypto · JW-15 authorization · JW-16 reflection · JW-17 idempotency ·
JW-18 dependencies · JW-19 configuration

| ID | Sev | CWE | Spot it | Confirm (triage) | Fix |
|----|-----|-----|---------|------------------|-----|
| JW-01 | Critical | 89 | `+`/`String.format`/`formatted` inside `query*`, `update`, `execute`, `createNativeQuery`; `@Query` with `${}`; `ORDER BY` from a variable | Is any concatenated part caller-controlled (follow it back to a variable/request)? Constant-only concatenation = LIKELY-FALSE-POSITIVE | Bind parameters; allow-list column/sort names; least-privilege DB user |
| JW-02 | Critical | 78 | `Runtime.exec(non-literal)`; `ProcessBuilder` with `sh -c`/`cmd /c`/`powershell` or concatenation | Shell present or argument from a variable | Java library instead; argument list, no shell, strict pattern; non-root, read-only container |
| JW-03 | Critical | 917/94 | `parseExpression`, `createValueExpression`, `ScriptEngine.eval`, `GroovyShell.evaluate`, `Ognl.getValue`, `MVEL.eval` with non-literal text; `StandardEvaluationContext` | Is the text from code (safe) or from data (RCE)? | Never evaluate variable text; DMN/FEEL with parameters; SpEL `SimpleEvaluationContext` |
| JW-04 | High | 502 | `ObjectInputStream`/`readObject`, `XMLDecoder`, `XStream.fromXML`, `activateDefaultTyping`, `@JsonTypeInfo(use=CLASS)`, `new Yaml()`, C7 `serializationDataFormat(JAVA)` | Are the bytes/YAML externally influenced? | Typed JSON DTOs; `SafeConstructor`; `ObjectInputFilter` allow-list; small typed variables |
| JW-05 | High | 918 | `RestTemplate`/`WebClient`/`RestClient`/`HttpClient`/`URL.openConnection` with a URL from a variable; redirects followed | Fixed base URL + path template from config = safe; full URL from data = SSRF | Store a partner id and look the URL up; https + exact host allow-list; block private/link-local (169.254.169.254); no redirects |
| JW-06 | High | 798 | Literal values for password/secret/token/apikey keys; `AKIA`, `sk_live`, `ghp_`, `xox`, `BEGIN PRIVATE KEY` | Placeholder (`${X}`, `{{secrets.X}}`) = safe. Test-only dummy values: lower to Low with reason | Env/vault/K8s secrets; **rotate** anything committed (git history keeps it) |
| JW-07 | Medium | 532/117 | Logging `getVariables()`, whole DTOs/bodies, `Authorization`, personal data (email, phone…), or caller data concatenated into the message | What exactly is printed and who reads those logs? | Log job key/type/process instance key/business id; mask PII; placeholders not concatenation; strip CR/LF |
| JW-08 | Medium | 20/213 | `fetchAllVariables = true`; `getVariablesAsMap()` without `fetchVariables`; C7 external task without `.variables(...)`; no validation before the first sink | Does the worker need all of them? Is input validated? | `fetchVariables` / `@Variable` per value; Bean Validation (`@Email`, `@Size`, `@Pattern`); BPMN error on bad input |
| JW-09 | Medium | 400/770 | `new RestTemplate()`, `RestClient.builder()`/`create()`, `HttpClient.newHttpClient()`, `WebClient` without timeouts; `retries(1000000)`; huge `maxJobsActive` | Timeouts set elsewhere (request factory bean, `spring.http.client.*`)? | Connect/read timeouts on every client; bounded retries + back-off; job timeout > call timeout |
| JW-10 | Medium | 209 | `errorMessage(ex.toString())`, `bpmnError/jobError(..., e.getMessage())`, `ProblemDetail...(e.getMessage())`, `printStackTrace` | Only a finding if the message can carry SQL, paths, hosts, tokens or caller input. Own exception with a fixed text = LIKELY-FALSE-POSITIVE | Full exception in the server log with a correlation id; fixed text + id to incidents/clients |
| JW-11 | High | 295/319 | `usePlaintext()`, trust-all `TrustManager`, `(h, s) -> true` hostname verifier, `http://` to non-local endpoints | Dev-profile only? Then Low with reason | TLS everywhere, import private CA instead of disabling checks; OAuth for Zeebe |
| JW-12 | High | 22 | `new File(base + x)`, `Paths.get(base, x)`, `resolve(x)` with x from data; zip `entry.getName()` used directly | Is x validated (`@Pattern`), normalized and checked with `startsWith(base)`? | Generated names (UUID); `normalize()` + `startsWith`; archive size/entry limits |
| JW-13 | High | 611 | `DocumentBuilderFactory`, `SAXParserFactory`, `XMLInputFactory`, `TransformerFactory`, `SchemaFactory`, JAXB unmarshaller without hardening | Is the XML from outside (upload, partner, variable)? | `disallow-doctype-decl`, `FEATURE_SECURE_PROCESSING`, no external DTD/schema, XInclude off |
| JW-14 | Medium | 327/330 | `MD5`/`SHA-1`/`DES`/`RC4`, `/ECB/`, `Cipher.getInstance("AES")`, `new Random()`/`Math.random()` for tokens/OTP | Used for security (token, password, signature) or just a cache key? | `SecureRandom`, AES-GCM, bcrypt/scrypt/Argon2, KMS-held keys |
| JW-15 (opt-in, auth) | High | 285/639 | Worker/repository call keyed only by an id from variables (`accountId`, `customerId`) with no owner/tenant parameter | Who set the id? Is identity carried by trusted code and checked in the query? | Identity/tenant variables set by the start code path, never by forms/callers; ownership in the query; "A cannot read B" test |
| JW-16 | High | 470/94 | `Class.forName`, `loadClass`, `getMethod/invoke`, `getBean(name)` with non-literal names | Name from data? | `Map<String, Handler>` allow-list |
| JW-17 | Medium | 362/841 | Charge/send/create/delete without idempotency key or "already done" check (delivery is at-least-once) | Is there an idempotency key downstream or a unique constraint? | Job key/business key as idempotency key; outcome table with unique constraint |
| JW-18 | High | 1395 | Old Spring Boot/Framework, log4j < 2.17.1, logback, SnakeYAML < 2.0, Jackson, Tomcat/Netty; old base images | Run OSV/Trivy; offline floors in `scan_config.py` are not exhaustive | Supported lines, SBOM, Dependabot/Renovate, nightly re-scan |
| JW-19 | High | 16/306/1188 | Actuator `*`, H2 console, devtools in prod, `include-stacktrace: always`, `admin-user demo/demo`, CSRF disabled, CORS `*` + credentials | Production profile or dev-only file? | Health only on a separate port; real users from a secret store; CSRF on for browser endpoints; named CORS origins |

## Safe snippets

```java
jdbcTemplate.queryForList("SELECT * FROM customers WHERE id = ?", customerId);                // JW-01
new ProcessBuilder("convert", baseDir.resolve(fileName).toString(), "out.png").start();       // JW-02 (fileName @Pattern-validated)
EvaluationContext ctx = SimpleEvaluationContext.forReadOnlyDataBinding().build();             // JW-03 (code-owned text only)
Yaml yaml = new Yaml(new SafeConstructor(new LoaderOptions()));                               // JW-04
URI u = URI.create(callbackUrl);                                                              // JW-05
if (!"https".equals(u.getScheme()) || !ALLOWED_HOSTS.contains(u.getHost())) throw new BpmnError("INVALID_CALLBACK");
log.info("job={} type={} pi={}", job.getKey(), job.getType(), job.getProcessInstanceKey());   // JW-07
@JobWorker(type = "send-email", fetchVariables = {"email", "templateId"})                     // JW-08
var f = new SimpleClientHttpRequestFactory(); f.setConnectTimeout(3000); f.setReadTimeout(10000); // JW-09
String cid = UUID.randomUUID().toString(); log.error("job {} failed cid={}", job.getKey(), cid, ex); // JW-10
Path base = Paths.get("/data/uploads").toRealPath();                                          // JW-12
Path target = base.resolve(fileName).normalize(); if (!target.startsWith(base)) throw new SecurityException("bad path");
f.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);                   // JW-13
Handler h = HANDLERS.get(type); if (h == null) throw new BpmnError("UNKNOWN_TYPE");           // JW-16
```

## Incidents behind these rules (report §3)
Log4Shell CVE-2021-44228 (JW-18), Spring4Shell CVE-2022-22965 (JW-18/19), Spring Cloud Function
CVE-2022-22963 (JW-03), logback-core CVE-2026-13006 in Optimize (JW-18), embedded Tomcat/Undertow/Netty
notices 2025 (JW-18), Camunda 7 CVE-2026-109432 expression injection (CVE record; no Camunda notice found; JW-03, PL-02).
