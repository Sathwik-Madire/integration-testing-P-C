#!/usr/bin/env python3
"""gen_springboot.py - generate the Spring Boot (4.0) + Camunda 8.9 project for the Pega Service-REST rules of a spec (deterministic).

Input: service-rest-spec.json (service_rest_spec.py). Every service in it becomes:
  <Class>Controller   same URL as Pega (/prweb/api/<package>/<version>/<resource path>), one handler per method that has a service
                      activity: path / query / header / body parameters become process variables, the default response condition
                      (HTTP status, content type, headers, JSON body) is built from the process result
  process BPMN        one per method: start -> service task pega.activity.<Activity> -> end (src/main/resources/bpmn, deployed at start-up)
  <Class>Workers      one @JobWorker stub per activity: THE ONLY PART TO WRITE (what the Pega activity does is not in a RAP)
  tests               MockMvc test per method (parameters reach the process, response built, engine errors mapped)
plus the fixed project parts from assets/templates: pom (Boot 4.0.x + camunda-spring-boot-starter 8.9.x), Application,
ProcessInvoker (starts the process and waits for its result), exception handler, application.yml, security (per service package).

Security follows the package: Requires authentication false -> open; Basic -> HTTP Basic (credentials from PEGA_BASIC_USER and
PEGA_BASIC_PASSWORD, never generated); OAuth / JWT -> OAuth 2.0 resource server (PEGA_JWT_ISSUER_URI). Pega deprecates Basic for
inbound services; --auth overrides. An authentication type it does not know stops the run (exit 4) instead of guessing.

Usage: gen_springboot.py SPEC.json --out-dir DIR [--java-package com.example.pega] [--group-id ..] [--artifact-id ..]
         [--auth from-package|none|basic|oauth2] [--boot-version 4.0.9] [--camunda-version 8.9.29] [--java-version 17]
         [--httpclient5-version 5.6.5 --httpcore5-version 5.4.4] [--service NAME] [--activities integration-extract.json]
Exit codes: 0 ok | 2 bad input | 3 nothing to generate | 4 authentication cannot be derived (give --auth)
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATES = os.path.normpath(os.path.join(HERE, "..", "assets", "templates"))
MAPPING = {"GET": "GetMapping", "POST": "PostMapping", "PUT": "PutMapping", "PATCH": "PatchMapping", "DELETE": "DeleteMapping"}
BODY_METHODS = ("POST", "PUT", "PATCH")
SAMPLE = {"String": "x", "Long": "1", "BigDecimal": "1.5", "Double": "1.5", "Boolean": "true", "LocalDate": "2026-01-01",
          "OffsetDateTime": "2026-01-01T00:00:00Z"}
IMPORTS = {"BigDecimal": "java.math.BigDecimal", "LocalDate": "java.time.LocalDate", "OffsetDateTime": "java.time.OffsetDateTime"}


def activity_provider(extract, pkg, used):
    """Converted activity logic (tools/activity_java.py) from an integration-extract.json with activity_logic; None when not asked for."""
    if not extract:
        return None
    here = [HERE, os.environ.get("PEGA_TOOLS"), os.path.join(HERE, "..", "..", "..", "..", "tools"), os.path.join(HERE, "..", "tools")]
    tools = next((os.path.normpath(t) for t in here if t and os.path.exists(os.path.join(t, "activity_java.py"))), None)
    if not tools:
        raise SystemExit("error: --activities needs tools/activity_java.py (set PEGA_TOOLS to the tools folder)")
    sys.path.insert(0, tools)
    import activity_java
    return activity_java.Provider(extract, pkg, used)


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def jstr(s):
    return '"%s"' % str(s).replace("\\", "\\\\").replace('"', '\\"')


def render(name, **kv):
    t = open(os.path.join(TEMPLATES, name), encoding="utf-8").read()
    for k, v in kv.items():
        t = t.replace("@@%s@@" % k, str(v))
    left = re.findall(r"@@[A-Z_]+@@", t)
    assert not left, "%s: placeholders left %s" % (name, left)
    return t


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def process_id(svc, m):
    ver = str(svc["version"])
    ver = "v" + ver if ver[:1].isdigit() else ver  # a BPMN id must not start a part with a digit: 01 -> v01
    return "PegaService_%s_%s_%s_%s" % (ident(svc["package"]), ident(ver), ident(svc["resource_path"]), m["method"])


def default_condition(m):
    return next((c for c in m["response_conditions"] if c["type"] == "default"),
                {"type": "default", "status": 200, "content_type": "application/json", "headers": [], "params": [], "single": None})


def fetch_variables(m):
    c = default_condition(m)
    v = [p["variable"] for p in c["params"] if p.get("variable")] + [h["variable"] for h in c["headers"] if h.get("variable")]
    if c["single"] and c["single"].get("variable"):
        v.append(c["single"]["variable"])
    return sorted(dict.fromkeys(v))


# --------------------------------------------------------------------------------------------- controller
def controller(svc, pkg):
    imports = {"java.util.LinkedHashMap", "java.util.List", "java.util.Map", "org.springframework.http.MediaType",
               "org.springframework.http.ResponseEntity", "org.springframework.web.bind.annotation.RestController",
               "org.springframework.web.bind.annotation.RequestMapping", "%s.camunda.ProcessInvoker" % pkg}
    base = "${pega.compat.base-path:/prweb/api}/%s/%s/%s" % (svc["package"], svc["version"], str(svc["resource_path"]).strip("/"))
    cls = svc["class_name"] + "Controller"
    body = []
    for m in svc["methods"]:
        ann = MAPPING[m["method"]]
        imports.add("org.springframework.web.bind.annotation." + ann)
        args, puts = [], []
        for p in m["path_params"]:
            if p["kind"] == "variable":
                imports.add("org.springframework.web.bind.annotation.PathVariable")
                args.append('@PathVariable(%s) %s %s' % (jstr(p["name"]), p["type"], p["java_name"]))
                puts.append('put(vars, %s, %s);' % (jstr(p["variable"]), p["java_name"]))
        for kind, rows, ann_name in (("query", m["query_params"], "RequestParam"), ("header", m["header_params"], "RequestHeader")):
            for p in rows:
                imports.add("org.springframework.web.bind.annotation." + ann_name)
                fmt = ""
                if p["type"] == "LocalDate":
                    imports.add("org.springframework.format.annotation.DateTimeFormat")
                    fmt = "@DateTimeFormat(iso = DateTimeFormat.ISO.DATE) "
                elif p["type"] == "OffsetDateTime":
                    imports.add("org.springframework.format.annotation.DateTimeFormat")
                    fmt = "@DateTimeFormat(iso = DateTimeFormat.ISO.DATE_TIME) "
                args.append('@%s(name = %s, required = %s) %s%s %s' % (ann_name, jstr(p["name"]),
                                                                        "true" if p.get("required") else "false", fmt, p["type"], p["java_name"]))
                puts.append('put(vars, %s, %s);' % (jstr(p["variable"]), p["java_name"]))
        if m["body_params"] or m["method"] in BODY_METHODS:
            imports.add("org.springframework.web.bind.annotation.RequestBody")
            args.append("@RequestBody(required = false) Map<String, Object> body")
            if m["body_params"]:
                for p in m["body_params"]:
                    puts.append('put(vars, %s, body == null ? null : body.get(%s));' % (jstr(p["variable"]), jstr(p["name"])))
            else:
                puts.append('put(vars, "requestBody", body);')
        for p in m["path_params"] + m["query_params"] + m["header_params"]:
            if p.get("type") in IMPORTS:
                imports.add(IMPORTS[p["type"]])
        cond = default_condition(m)
        resp = []
        if cond["single"] and cond["single"].get("variable"):
            resp.append("Object payload = result.get(%s);" % jstr(cond["single"]["variable"]))
        else:
            resp.append("Map<String, Object> payload = new LinkedHashMap<>();")
            for p in cond["params"]:
                resp.append("payload.put(%s, result.get(%s));" % (jstr(p["json_name"]), jstr(p["variable"])))
        resp.append("ResponseEntity.BodyBuilder response = ResponseEntity.status(%d).contentType(MediaType.parseMediaType(%s));"
                    % (cond["status"], jstr(cond["content_type"] if "json" in cond["content_type"] else "application/json")))
        for h in cond["headers"]:
            if h.get("variable"):
                resp.append("if (result.get(%s) != null) { response.header(%s, String.valueOf(result.get(%s))); }"
                            % (jstr(h["variable"]), jstr(h["name"]), jstr(h["variable"])))
        resp.append("return response.body(payload);")
        fetch = ", ".join(jstr(v) for v in fetch_variables(m))
        body.append('''
    /** Pega %s %s, service activity %s. */
    @%s
    public ResponseEntity<Object> %s(%s) {
        Map<String, Object> vars = new LinkedHashMap<>();
        %s
        Map<String, Object> result = invoker.invoke(%s, vars, List.of(%s));
        %s
    }
''' % (m["method"], svc["endpoint_path"], m["activity"], ann, m["method"].lower(), ", ".join(args),
       "\n        ".join(puts) or "// no parameters", jstr(process_id(svc, m)), fetch, "\n        ".join(resp)))
    src = "package %s.api;\n\n%s\n\n/** Pega Service-REST %s: %s/%s/%s. */\n@RestController\n@RequestMapping(%s)\npublic class %s {\n    private final ProcessInvoker invoker;\n\n    public %s(ProcessInvoker invoker) {\n        this.invoker = invoker;\n    }\n%s\n    /** Variables go to the engine as JSON: dates and times as ISO-8601 text (its JSON mapper has no java.time support). */\n    private static void put(Map<String, Object> vars, String name, Object value) {\n        if (value != null) {\n            vars.put(name, value instanceof java.time.temporal.TemporalAccessor ? value.toString() : value);\n        }\n    }\n}\n" % (
        pkg, "\n".join("import %s;" % i for i in sorted(imports)), svc["name"], svc["package"], svc["version"], svc["resource_path"],
        jstr(base), cls, cls, "".join(body))
    return cls, src


def workers(svc, pkg, prov=None):
    seen, methods, real = set(), [], False
    for m in svc["methods"]:
        a = ident(m["activity"])
        if a in seen:
            continue
        seen.add(a)
        same = [x for x in svc["methods"] if x["activity"] == m["activity"]]
        reads = sorted({p["variable"] for x in same
                        for p in x["query_params"] + x["header_params"] + x["body_params"] + [q for q in x["path_params"] if q["kind"] == "variable"]})
        gives = sorted({v for x in same for v in fetch_variables(x)})
        if prov and prov.has(m["activity"], m["activity_class"]):
            in_b = sorted({(p["variable"], p["map_to_key"]) for x in same
                           for p in x["query_params"] + x["header_params"] + x["body_params"] + [q for q in x["path_params"] if q["kind"] == "variable"]
                           if p.get("variable") and p.get("map_to_key")})
            out_b = set()
            for x in same:
                c = default_condition(x)
                for p in c["params"] + c["headers"] + ([c["single"]] if c["single"] else []):
                    if p and p.get("variable") and p.get("map_from_key") and p.get("map_from") in (None, "Clipboard"):
                        out_b.add((p["variable"], p["map_from_key"]))
            consts = {k: v for x in same for k, v in x["activity_params"].items() if isinstance(v, str)}
            methods.append(prov.method(m["activity"], m["activity_class"], in_b, sorted(out_b), consts, [], "run" + ident(m["activity"]),
                                       "Pega activity %s (class %s), converted: see activity-conversion.json for the steps that need a hook or are "
                                       "not converted. Input variables: %s. Returns: %s." % (m["activity"], m["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none")))
            real = True
            continue
        methods.append('''
    /**
     * Pega activity %s (class %s). Input variables: %s. Return the variables the response reads: %s.
     * Write what the Pega activity does here (its steps are not in the archive); an exception fails the job.
     */
    @JobWorker(type = "pega.activity.%s")
    public Map<String, Object> %s(@VariablesAsType Map<String, Object> variables) {
        throw new UnsupportedOperationException("Pega activity %s is not migrated yet: implement it in %s");
    }
''' % (m["activity"], m["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none", ident(m["activity"]),
       "run" + ident(m["activity"]), m["activity"], svc["class_name"] + "Workers"))
    cls = svc["class_name"] + "Workers"
    if real:
        return cls, prov.worker_class(cls, "The Pega service activities of %s as Camunda job workers (converted activity logic; stubs for activities not in the archive)." % svc["name"], methods)
    lines = ["package %s.worker;" % pkg, "", "import io.camunda.client.annotation.JobWorker;", "import io.camunda.client.annotation.VariablesAsType;",
             "import java.util.Map;", "import org.springframework.stereotype.Component;", "",
             "/** The Pega service activities of %s as Camunda job workers: the part of the migration that is written by hand. */" % svc["name"],
             "@Component", "public class %s {" % cls]
    return cls, "\n".join(lines) + "\n" + "".join(methods) + "}\n"


def controller_test(svc, pkg):
    cls = svc["class_name"] + "Controller"
    imports = {"java.util.Map", "java.util.List", "org.junit.jupiter.api.Test", "org.springframework.beans.factory.annotation.Autowired",
               "org.springframework.test.web.servlet.MockMvc", "%s.camunda.ProcessInvoker" % pkg,
               "%s.camunda.ProcessInvocationException" % pkg, "org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest",
               "org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc",
               "org.springframework.test.context.bean.override.mockito.MockitoBean",
               "static org.mockito.ArgumentMatchers.any", "static org.mockito.ArgumentMatchers.eq", "static org.mockito.Mockito.when",
               "static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*",
               "static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*"}
    tests = []
    for m in svc["methods"]:
        path = "/prweb/api/%s/%s/%s" % (svc["package"], svc["version"], str(svc["resource_path"]).strip("/"))
        for p in m["path_params"]:
            if p["kind"] == "variable":
                path = path.replace("{%s}" % p["name"], SAMPLE.get(p["type"], "x"))
        req = ["%s(%s)" % (m["method"].lower(), jstr(path))]
        for p in m["query_params"]:
            req.append(".param(%s, %s)" % (jstr(p["name"]), jstr(SAMPLE.get(p["type"], "x"))))
        for p in m["header_params"]:
            req.append(".header(%s, %s)" % (jstr(p["name"]), jstr(SAMPLE.get(p["type"], "x"))))
        if m["method"] in BODY_METHODS:
            req.append('.contentType("application/json").content("{}")')
        cond = default_condition(m)
        expects = ["status().is(%d)" % cond["status"]]
        result = {v: "7" for v in fetch_variables(m)}
        if cond["single"] and cond["single"].get("variable"):
            expects.append('content().string("\\"7\\"")' if False else 'jsonPath("$").value("7")')
        for p in cond["params"]:
            expects.append("jsonPath(%s).value(\"7\")" % jstr("$." + p["json_name"]))
        pid = process_id(svc, m)
        result_java = "Map.of(%s)" % ", ".join("%s, \"7\"" % jstr(k) for k in result) if result else "Map.of()"
        name = m["method"].lower()
        tests.append('''
    @Test
    void %s_runs_process_and_builds_the_response() throws Exception {
        when(invoker.invoke(eq(%s), any(), any())).thenReturn(%s);
        mockMvc.perform(%s)
                .andExpect(%s);
    }

    @Test
    void %s_maps_engine_errors() throws Exception {
        when(invoker.invoke(eq(%s), any(), any())).thenThrow(new ProcessInvocationException(504, "timeout", null));
        mockMvc.perform(%s).andExpect(status().isGatewayTimeout());
        when(invoker.invoke(eq(%s), any(), any())).thenThrow(new ProcessInvocationException(404, "not deployed", null));
        mockMvc.perform(%s).andExpect(status().isServiceUnavailable());
    }
''' % (name, jstr(pid), result_java, "".join(req), ")\n                .andExpect(".join(expects), name, jstr(pid), "".join(req),
       jstr(pid), "".join(req)))
    out = "package %s.api;\n\n%s\n\n@WebMvcTest(%s.class)\n@AutoConfigureMockMvc(addFilters = false)\nclass %sTest {\n    @Autowired\n    MockMvc mockMvc;\n\n    @MockitoBean\n    ProcessInvoker invoker;\n%s}\n" % (
        pkg, "\n".join("import %s;" % i if not i.startswith("static ") else "import static %s;" % i[7:] for i in sorted(imports, key=lambda x: (x.startswith("static"), x))),
        cls, cls, "".join(tests))
    return cls + "Test", out


# --------------------------------------------------------------------------------------------- security
def auth_mode(svc, override, unresolved):
    if override != "from-package":
        return override
    a = svc["auth"]
    if a["requires_authentication"] is False:
        return "none"
    t = str(a.get("type") or "").lower()
    if a["requires_authentication"] is None or not t:
        unresolved.append("package %s: authentication not in the archive" % svc["package"])
        return None
    if t.startswith("basic"):
        return "basic"
    if "oauth" in t or "jwt" in t:
        return "oauth2"
    unresolved.append("package %s: authentication type %r is not supported by this generator" % (svc["package"], a.get("type")))
    return None


def security(pkg, modes):
    """(dependencies, yml, SecurityConfig source or None, notes). modes: {package: none|basic|oauth2}."""
    mech = sorted(set(modes.values()) - {"none"})
    if not mech:
        return "", "", None, []
    kind = mech[0]
    open_pkgs = sorted(p for p, m in modes.items() if m == "none")
    matchers = "".join('                    .requestMatchers(base + "/%s/**").permitAll()\n' % p for p in open_pkgs)
    if kind == "basic":
        deps = "    <dependency>\n      <groupId>org.springframework.boot</groupId>\n      <artifactId>spring-boot-starter-security</artifactId>\n    </dependency>"
        yml = "  security:\n    basic:\n      username: ${PEGA_BASIC_USER}\n      password: ${PEGA_BASIC_PASSWORD}"
        extra = '''
    @Bean
    UserDetailsService users(@Value("${pega.security.basic.username}") String user, @Value("${pega.security.basic.password}") String password) {
        PasswordEncoder encoder = PasswordEncoderFactories.createDelegatingPasswordEncoder();
        return new InMemoryUserDetailsManager(User.withUsername(user).password(encoder.encode(password)).roles("API").build());
    }
'''
        mechanism, imp = ".httpBasic(Customizer.withDefaults())", ("org.springframework.security.core.userdetails.User", "org.springframework.security.core.userdetails.UserDetailsService",
                                                                   "org.springframework.security.crypto.factory.PasswordEncoderFactories", "org.springframework.security.crypto.password.PasswordEncoder",
                                                                   "org.springframework.security.provisioning.InMemoryUserDetailsManager")
    else:
        deps = "    <dependency>\n      <groupId>org.springframework.boot</groupId>\n      <artifactId>spring-boot-starter-oauth2-resource-server</artifactId>\n    </dependency>"
        yml = "spring:\n  security:\n    oauth2:\n      resourceserver:\n        jwt:\n          issuer-uri: ${PEGA_JWT_ISSUER_URI}"
        extra, mechanism, imp = "", ".oauth2ResourceServer(o -> o.jwt(Customizer.withDefaults()))", ()
    src = '''package %s.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
%s
/** Authentication of the migrated services, taken from their Pega service packages (%s). */
@Configuration
public class SecurityConfig {
    @Bean
    SecurityFilterChain api(HttpSecurity http, @Value("${pega.compat.base-path:/prweb/api}") String base) throws Exception {
        http.csrf(csrf -> csrf.disable())
            .authorizeHttpRequests(a -> a
%s                    .anyRequest().authenticated())
            %s;
        return http.build();
    }
%s}
''' % (pkg, "".join("import %s;\n" % i for i in imp), ", ".join("%s: %s" % kv for kv in sorted(modes.items())), matchers, mechanism, extra)
    notes = ["Pega deprecates HTTP Basic for inbound service packages (Platform '26 release notes); use --auth oauth2 to move to OAuth 2.0."] if kind == "basic" else []
    return deps, yml, src, notes


# --------------------------------------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--java-package", default="com.example.pega")
    ap.add_argument("--group-id", default="com.example.pega")
    ap.add_argument("--artifact-id", default="pega-service-rest")
    ap.add_argument("--auth", default="from-package", choices=("from-package", "none", "basic", "oauth2"))
    ap.add_argument("--boot-version", default="4.0.9")
    ap.add_argument("--camunda-version", default="8.9.29")
    ap.add_argument("--java-version", default="17")
    ap.add_argument("--httpclient5-version", default="5.6.5", help="the one in camunda-client-java's pom for --camunda-version")
    ap.add_argument("--httpcore5-version", default="5.4.4", help="the one in camunda-client-java's pom for --camunda-version")
    ap.add_argument("--service")
    ap.add_argument("--activities", help="integration-extract.json with activity_logic: the Pega activities become the job workers")
    a = ap.parse_args(argv)
    try:
        spec = json.load(open(a.spec, encoding="utf-8"))
        svcs = [s for s in spec["services"] if s["methods"] and (not a.service or s["name"].lower() == a.service.lower())]
    except (OSError, ValueError, KeyError) as e:
        print("error: cannot read %s: %s" % (a.spec, e), file=sys.stderr)
        return 2
    if not svcs:
        print("nothing to generate: no Service-REST with an enabled method%s" % (" named " + a.service if a.service else ""), file=sys.stderr)
        return 3
    if not re.fullmatch(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*", a.java_package):
        print("error: --java-package must be lower-case dotted identifiers", file=sys.stderr)
        return 2
    unresolved, modes = [], {}
    for s in svcs:
        m = auth_mode(s, a.auth, unresolved)
        if m:
            modes[s["package"]] = m
    if unresolved:
        for u in unresolved:
            print("error: " + u + " (give --auth none|basic|oauth2)", file=sys.stderr)
        return 4
    if len(set(modes.values()) - {"none"}) > 1:
        print("error: packages use different authentication (%s): give --auth" % modes, file=sys.stderr)
        return 4
    pkg, root = a.java_package, a.out_dir
    prov = activity_provider(a.activities, pkg, [(m["activity"], m["activity_class"]) for s in svcs for m in s["methods"]])
    base = "src/main/java/" + pkg.replace(".", "/")
    deps, yml, sec_src, notes = security(pkg, modes)
    write(root, "pom.xml", render("pom.xml.tmpl", BOOT_VERSION=a.boot_version, GROUP_ID=a.group_id, ARTIFACT_ID=a.artifact_id,
                                  JAVA_VERSION=a.java_version, CAMUNDA_VERSION=a.camunda_version, SECURITY_DEPS=deps,
                                  HTTPCLIENT5_VERSION=a.httpclient5_version, HTTPCORE5_VERSION=a.httpcore5_version))
    write(root, "src/main/resources/application.yml", render("application.yml.tmpl", SECURITY_YML=yml))
    write(root, base + "/Application.java", render("Application.java.tmpl", PKG=pkg))
    write(root, base + "/camunda/ProcessInvoker.java", render("ProcessInvoker.java.tmpl", PKG=pkg))
    write(root, base + "/camunda/CamundaProcessInvoker.java", render("CamundaProcessInvoker.java.tmpl", PKG=pkg))
    write(root, base + "/camunda/ProcessInvocationException.java", render("ProcessInvocationException.java.tmpl", PKG=pkg))
    write(root, base + "/api/ApiExceptionHandler.java", render("ApiExceptionHandler.java.tmpl", PKG=pkg))
    if sec_src:
        write(root, base + "/config/SecurityConfig.java", sec_src)
    rows = []
    for s in svcs:
        cls, src = controller(s, pkg)
        write(root, "%s/api/%s.java" % (base, cls), src)
        wcls, wsrc = workers(s, pkg, prov)
        write(root, "%s/worker/%s.java" % (base, wcls), wsrc)
        tcls, tsrc = controller_test(s, pkg)
        write(root, "src/test/java/%s/api/%s.java" % (pkg.replace(".", "/"), tcls), tsrc)
        for m in s["methods"]:
            write(root, "src/main/resources/bpmn/%s.bpmn" % process_id(s, m), render(
                "process.bpmn.tmpl", PROCESS_ID=process_id(s, m), NAME="%s %s" % (m["method"], s["endpoint_path"]), ACTIVITY=m["activity"],
                ACTIVITY_CLASS=m["activity_class"] or "", ACTIVITY_IDENT=ident(m["activity"]), METHOD=m["method"], ENDPOINT=s["endpoint_path"]))
            rows.append("| %s | %s | %s | `%s` | `pega.activity.%s` |" % (m["method"], s["endpoint_path"], m["activity"], process_id(s, m), ident(m["activity"])))
    if prov and prov.report:
        prov.write(write, root, base)
    todo = sorted({u for s in svcs for u in s["unresolved"]} | set(prov.readme_lines() if prov else []))
    allnotes = sorted({n for s in svcs for n in s["notes"]} | set(notes))
    readme = "# %s\n\nGenerated by pega-service-rest-to-springboot from `%s`. Spring Boot %s, Camunda %s, Java %s.\n\n" \
             "| Method | URL (as in Pega) | Pega activity | Process | Job type |\n|---|---|---|---|---|\n%s\n\n" \
             "## To do (not in the archive)\n\n%s\n\n## Notes\n\n%s\n\n## Run\n\n1. Start Camunda 8.9 (c8run) at `CAMUNDA_REST_ADDRESS` (default http://localhost:8080).\n" \
             "2. Implement the `@JobWorker` stubs in `worker/`.\n3. `mvn verify`, then `mvn spring-boot:run` (port 8081).\n" % (
                 a.artifact_id, os.path.basename(a.spec), a.boot_version, a.camunda_version, a.java_version, "\n".join(rows),
                 "\n".join("- " + u for u in todo) or "- nothing", "\n".join("- " + n for n in allnotes) or "- none")
    write(root, "README.md", readme)
    print("generated %d service(s), %d process(es) in %s (authentication: %s)" % (len(svcs), len(rows), root, modes or "none"), file=sys.stderr)
    for u in todo:
        print("to do: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
