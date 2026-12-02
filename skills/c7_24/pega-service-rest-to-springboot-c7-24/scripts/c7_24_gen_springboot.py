#!/usr/bin/env python3
"""c7_24_gen_springboot.py - generate the Spring Boot 3.5 (Java 17) facade for the Pega Service-REST rules of a spec, running on Camunda 7.24 (deterministic).

Input: service-rest-spec.json (c7_24_service_rest_spec.py). Every service in it becomes:
  <Class>Controller   the Pega URLs (/PRRestService/<package>/<class>/<uri> and /prweb/api/<package>/<version>/<uri>), one handler per
                      method that has a service activity: (1) validates the request (malformed body, wrong type, missing required
                      parameter: 400 before anything starts) and maps path / query / header / body parameters to process variables,
                      (2) starts the process through the ENGINE REST API (POST /engine-rest/process-definition/key/{key}/start),
                      (3) execution mode sync: waits for the instance (history poll, timeout 504, incident 500); async: 202 with a
                      status URL (StatusController), (4) builds the response of the default response condition (status, content type,
                      headers, JSON body) from the result variables
  process BPMN        one per method: start -> external service task pega.activity.<Activity> -> end, camunda:historyTimeToLive
                      (src/main/resources/bpmn, deployed to the engine by the app: POST /deployment/create)
  <Class>Workers      @ExternalTaskSubscription handler beans (ExternalTaskHandler) = Camunda 7 external task handlers (workers); with --activities the
                      converted Pega activity steps are the body, every other step fails closed (NotConverted), an activity that is not
                      in the archive is a stub that throws (the instance gets an incident, the caller a 500)
  tests               MockMvc test per method, a fake-engine test of the REST client (mvn verify runs them)
plus pom (Boot 3.5.5, camunda-bpm-spring-boot-starter-external-task-client 7.24.0, jakarta.xml.bind-api, jaxb-runtime), application.yml and the security
configuration (per service package: open | HTTP Basic from PEGA_BASIC_USER / PEGA_BASIC_PASSWORD | OAuth 2.0 resource server).
An authentication type it does not know stops the run (exit 4) instead of guessing. Lookup tables: c7_24_service_rest_tables.json.

Usage: c7_24_gen_springboot.py SPEC.json --out-dir DIR [--java-package com.example.pega] [--group-id ..] [--artifact-id ..]
         [--auth from-package|none|basic|oauth2] [--execution-mode from-rule|sync|async] [--boot-version 3.5.5]
         [--camunda-version 7.24.0] [--java-version 17] [--history-ttl P30D] [--service NAME] [--activities integration-extract.json]
Exit codes: 0 ok | 2 bad input | 3 nothing to generate | 4 authentication cannot be derived (give --auth)
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATES = os.path.join(HERE, "java_templates")
sys.path.insert(0, HERE)
import c7_24_service_rest_bpmn as bpmn  # noqa: E402

TABLES = json.load(open(os.path.join(HERE, "c7_24_service_rest_tables.json"), encoding="utf-8"))
MAPPING = TABLES["spring_mapping"]
BODY_METHODS = tuple(TABLES["body_methods"])
SAMPLE = TABLES["sample_values"]
IMPORTS = TABLES["java_imports"]
ST = TABLES["engine_error_status"]
FACADE = TABLES["facade_status"]
STATUS_FILL = {"ST_ACCEPTED": FACADE["async_accepted"], "ST_BAD_REQUEST": FACADE["malformed_request"], "ST_UNREACHABLE": ST["unreachable"], "ST_TIMEOUT": ST["timeout"], "ST_INCIDENT": ST["incident"],
               "ST_REFUSED": ST["engine_refused"], "ST_MISSING": ST["definition_missing"]}
API_PREFIX, PEGA_PREFIX = TABLES["url_forms"]["api"], TABLES["url_forms"]["classic"]
FORMS = ["classic", "api"]  # URL forms served (--url-forms)
REST_PATH_PROP = "${pega.compat.rest-service-path:/PRRestService}"
API_PATH_PROP = "${pega.compat.api-path:/prweb/api}"


def activity_provider(extract, pkg, used):
    """Converted activity logic (activity_java.py, copied into this skill) from an integration-extract.json with activity_logic."""
    if not extract:
        return None
    import activity_java
    return activity_java.Provider(extract, pkg, used)


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def jstr(s):
    return '"%s"' % str(s).replace("\\", "\\\\").replace('"', '\\"')


def render(name, **kv):
    t = open(os.path.join(TEMPLATES, name), encoding="utf-8").read()
    for k, v in {**STATUS_FILL, **kv}.items():
        t = t.replace("@@%s@@" % k, str(v))
    left = re.findall(r"@@[A-Z_0-9]+@@", t)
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


def mode_of(svc, override):
    return svc["execution_mode"] if override == "from-rule" else override


def status_base():
    return "/PRRestService" if "classic" in FORMS else "/prweb/api"


def url_paths(svc):
    """(Pega classic path suffix, API path suffix) after the configurable base paths."""
    ep = svc["endpoint_path"]
    api = ep[len(API_PREFIX):] if ep.startswith(API_PREFIX) else "%s/%s/%s" % (svc["package"], svc["version"], str(svc["resource_path"]).strip("/"))
    pega = svc.get("pega_path") or PEGA_PREFIX + api
    return pega[len(PEGA_PREFIX):] if pega.startswith(PEGA_PREFIX) else api, api


# --------------------------------------------------------------------------------------------- controller
def controller(svc, pkg, override):
    imports = {"java.util.LinkedHashMap", "java.util.List", "java.util.Map", "org.springframework.http.MediaType",
               "org.springframework.http.ResponseEntity", "org.springframework.web.bind.annotation.RestController",
               "org.springframework.web.bind.annotation.RequestMapping", "%s.camunda.ProcessInvoker" % pkg,
               "org.springframework.beans.factory.annotation.Value"}
    pega_sfx, api_sfx = url_paths(svc)
    cls = svc["class_name"] + "Controller"
    body, mappings = [], []
    for m in svc["methods"]:
        ann = MAPPING[m["method"]]
        imports.add("org.springframework.web.bind.annotation." + ann)
        args, puts = [], []
        for p in m["path_params"]:
            if p["kind"] == "variable":
                imports.add("org.springframework.web.bind.annotation.PathVariable")
                args.append('@PathVariable(%s) %s %s' % (jstr(p["name"]), p["type"], p["java_name"]))
                puts.append('put(vars, %s, %s);' % (jstr(p["variable"]), p["java_name"]))
        for rows, ann_name in ((m["query_params"], "RequestParam"), (m["header_params"], "RequestHeader")):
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
                    puts.append('put(vars, %s, RequestChecks.value(body, %s, %s, %s));' % (
                        jstr(p["variable"]), jstr(p["name"]), jstr(p["type"]), "true" if p.get("required") else "false"))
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
        key = jstr(process_id(svc, m))
        asynchronous = mode_of(svc, override) == "async"
        if asynchronous:
            call = 'String id = invoker.start(%s, vars);\n        return accepted(id);' % key
            mappings.append("%s, new Mapping(List.of(%s), this::respond%s)" % (key, fetch, m["method"]))
        else:
            call = 'Map<String, Object> result = invoker.invoke(%s, vars, List.of(%s));\n        return respond%s(result);' % (key, fetch, m["method"])
        body.append('''
    /** Pega %s %s (%s), service activity %s. */
    @%s
    public ResponseEntity<Object> %s(%s) {
        Map<String, Object> vars = new LinkedHashMap<>();
        %s
        %s
    }

    private ResponseEntity<Object> respond%s(Map<String, Object> result) {
        %s
    }
''' % (m["method"], svc["endpoint_path"], "asynchronous: 202 and a status URL" if asynchronous else "synchronous: waits for the process",
       m["activity"], ann, m["method"].lower(), ", ".join(args), "\n        ".join(puts) or "// no parameters", call,
       m["method"], "\n        ".join(resp)))
    src = '''package %s.api;

%s

/** Pega Service-REST %s: %s/%s/%s. URL forms served: %s (execution mode of the rule: %s). */
@RestController
@RequestMapping({%s})
public class %s implements ResultMapper {
    private final ProcessInvoker invoker;
    private final String restServicePath;

    public %s(ProcessInvoker invoker, @Value("%s") String restServicePath) {
        this.invoker = invoker;
        this.restServicePath = restServicePath;
    }
%s
    @Override
    public Map<String, Mapping> mappings() {
        return %s;
    }

    /** 202 for an asynchronous service: the instance id and where to read its state (StatusController). */
    private ResponseEntity<Object> accepted(String id) {
        String statusUrl = restServicePath + "/" + %s + "/status/" + id;
        Map<String, Object> ack = new LinkedHashMap<>();
        ack.put("processInstanceId", id);
        ack.put("status", "ACCEPTED");
        ack.put("pxQueueItemID", id);
        ack.put("statusUrl", statusUrl);
        return ResponseEntity.status(@@ST_ACCEPTED@@).header("Location", statusUrl).contentType(MediaType.APPLICATION_JSON).body(ack);
    }

    /** Variables go to the engine as typed JSON values: dates and times as ISO-8601 text. */
    private static void put(Map<String, Object> vars, String name, Object value) {
        if (value != null) {
            vars.put(name, value instanceof java.time.temporal.TemporalAccessor ? value.toString() : value);
        }
    }
}
''' % (pkg, "\n".join("import %s;" % i for i in sorted(imports)), svc["name"], svc["package"], svc["version"], svc["resource_path"],
       "/".join(FORMS), mode_of(svc, override), ", ".join(([jstr(REST_PATH_PROP + "/" + pega_sfx)] if "classic" in FORMS else []) + ([jstr(API_PATH_PROP + "/" + api_sfx)] if "api" in FORMS else [])), cls, cls, REST_PATH_PROP if "classic" in FORMS else API_PATH_PROP,
       "".join(body), ("Map.ofEntries(%s)" % ", ".join("Map.entry(%s)" % x for x in mappings)) if mappings else "Map.of()", jstr(svc["package"]))
    for k, v in STATUS_FILL.items():
        src = src.replace("@@%s@@" % k, str(v))
    # service-level statuses of Mapping Error / Service Error response conditions of the rule (first method that states one)
    errs = {t: next((m["error_statuses"].get(t) for m in svc["methods"] if m.get("error_statuses", {}).get(t)), None) for t in ("mapping_error", "service_error")}
    extra = ""
    if errs["mapping_error"]:
        extra += '''
    @ExceptionHandler({BadRequestException.class, org.springframework.http.converter.HttpMessageNotReadableException.class,
            org.springframework.web.bind.MissingServletRequestParameterException.class, org.springframework.web.bind.MissingRequestHeaderException.class,
            org.springframework.web.method.annotation.MethodArgumentTypeMismatchException.class})
    public ResponseEntity<Map<String, Object>> mappingError(Exception e) {
        // the rule's Mapping Error response condition states this status
        return ResponseEntity.status(%d).body(Map.of("error", String.valueOf(e.getMessage())));
    }
''' % errs["mapping_error"]
    if errs["service_error"]:
        extra += '''
    @ExceptionHandler(ProcessInvocationException.class)
    public ResponseEntity<Map<String, Object>> serviceError(ProcessInvocationException e) {
        // the rule's Service Error response condition states this status for a failed activity; engine problems keep their own status
        int status = e.getStatus() == %d ? %d : e.getStatus();
        return ResponseEntity.status(status).body(Map.of("error", String.valueOf(e.getMessage())));
    }
''' % (ST["incident"], errs["service_error"])
    if extra:
        src = src.replace("\n    /** Variables go to the engine", extra + "\n    /** Variables go to the engine")
        src = src.replace("import java.util.List;", "import java.util.List;\nimport org.springframework.web.bind.annotation.ExceptionHandler;\nimport %s.camunda.ProcessInvocationException;" % pkg, 1)
    return cls, src


def status_controller(svcs, pkg, override):
    pkgs = sorted({s["package"] for s in svcs if mode_of(s, override) == "async"})
    if not pkgs:
        return None
    paths = []
    for p in pkgs:
        paths += [jstr("%s/%s/status/{id}" % (prop, p)) for prop, form in ((REST_PATH_PROP, "classic"), (API_PATH_PROP, "api")) if form in FORMS]
    return render("StatusController.java.tmpl", PKG=pkg, PATHS=", ".join(paths))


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
                                       "not converted (they fail the task). Input variables: %s. Returns: %s."
                                       % (m["activity"], m["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none")))
            real = True
            continue
        methods.append('''
    /**
     * Pega activity %s (class %s). Input variables: %s. Return the variables the response reads: %s.
     * Write what the Pega activity does here (its steps are not in the archive); an exception fails the task (retries, then an incident).
     */
    public Map<String, Object> %s(Map<String, Object> variables) {
        throw new UnsupportedOperationException("Pega activity %s is not migrated yet: implement it in %s");
    }

    @Bean
    @ExternalTaskSubscription("pega.activity.%s")
    public ExternalTaskHandler %sHandler() {
        return tasks.handler("pega.activity.%s", this::%s);
    }
''' % (m["activity"], m["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none",
       "run" + ident(m["activity"]), m["activity"], svc["class_name"] + "Workers",
       ident(m["activity"]), ident(m["activity"]), ident(m["activity"]), "run" + ident(m["activity"])))
    cls = svc["class_name"] + "Workers"
    if real:
        return cls, prov.worker_class(cls, "The Pega service activities of %s as Camunda 7 external task workers (converted activity logic; "
                                           "stubs for activities not in the archive)." % svc["name"], methods)
    lines = ["package %s.worker;" % pkg, "", "import java.util.Map;",
             "import org.camunda.bpm.client.spring.annotation.ExternalTaskSubscription;", "import org.camunda.bpm.client.task.ExternalTaskHandler;",
             "import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;", "import org.springframework.context.annotation.Bean;",
             "import org.springframework.context.annotation.Configuration;", "",
             "/** The Pega service activities of %s as Camunda 7 external task handlers (workers): the part of the migration that is written by hand. */" % svc["name"],
             "@Configuration(proxyBeanMethods = false)",
             '@ConditionalOnProperty(name = "pega.worker.enabled", havingValue = "true", matchIfMissing = true)',
             "public class %s {" % cls, "    private final ActivityTasks tasks;", "",
             "    public %s(ActivityTasks tasks) {" % cls, "        this.tasks = tasks;", "    }"]
    return cls, "\n".join(lines) + "\n" + "".join(methods) + "}\n"


def controller_test(svc, pkg, override):
    cls = svc["class_name"] + "Controller"
    imports = {"java.util.Map", "java.util.List", "org.junit.jupiter.api.Test", "org.springframework.beans.factory.annotation.Autowired",
               "org.springframework.test.web.servlet.MockMvc", "%s.camunda.ProcessInvoker" % pkg,
               "%s.camunda.ProcessInvocationException" % pkg, "org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest",
               "org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc",
               "org.springframework.test.context.bean.override.mockito.MockitoBean",
               "static org.mockito.ArgumentMatchers.any", "static org.mockito.ArgumentMatchers.eq", "static org.mockito.Mockito.when",
               "static org.mockito.Mockito.never", "static org.mockito.Mockito.verify",
               "static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*",
               "static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*"}
    tests = []
    for m in svc["methods"]:
        bad_path = (API_PREFIX if "api" in FORMS else PEGA_PREFIX) + url_paths(svc)[1 if "api" in FORMS else 0]
        for p in m["path_params"]:
            if p["kind"] == "variable":
                bad_path = bad_path.replace("{%s}" % p["name"], SAMPLE.get(p["type"], "x"))
        first = "api" if "api" in FORMS else "pega"
        for variant, prefix in (("api", PEGA_PREFIX if False else API_PREFIX), ("pega", PEGA_PREFIX)):
            if variant not in (("pega",) if "classic" in FORMS else ()) + (("api",) if "api" in FORMS else ()):
                continue
            if variant == "pega" and "api" in FORMS and m is not svc["methods"][0]:
                continue
            sfx = url_paths(svc)[0 if variant == "pega" else 1]
            path = prefix + sfx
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
            pid = process_id(svc, m)
            name = m["method"].lower() + ("_pega_url" if variant == "pega" else "")
            if mode_of(svc, override) == "async":
                tests.append('''
    @Test
    void %s_acknowledges_with_202_and_a_status_url() throws Exception {
        when(invoker.start(eq(%s), any())).thenReturn("pi-1");
        mockMvc.perform(%s)
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.processInstanceId").value("pi-1"))
                .andExpect(jsonPath("$.statusUrl").value("%s/%s/status/pi-1"));
    }
''' % (name, jstr(pid), "".join(req), status_base(), svc["package"]))
                continue
            expects = ["status().is(%d)" % cond["status"]]
            result = {v: "7" for v in fetch_variables(m)}
            if cond["single"] and cond["single"].get("variable"):
                expects.append('content().string("7")')
            for p in cond["params"]:
                expects.append("jsonPath(%s).value(\"7\")" % jstr("$." + p["json_name"]))
            result_java = "Map.of(%s)" % ", ".join("%s, \"7\"" % jstr(k) for k in result) if result else "Map.of()"
            tests.append('''
    @Test
    void %s_runs_process_and_builds_the_response() throws Exception {
        when(invoker.invoke(eq(%s), any(), any())).thenReturn(%s);
        mockMvc.perform(%s)
                .andExpect(%s);
    }
''' % (name, jstr(pid), result_java, "".join(req), ")\n                .andExpect(".join(expects)))
            if variant == first:
                tests.append('''
    @Test
    void %s_maps_engine_errors() throws Exception {
        for (int status : new int[] {@@ST_TIMEOUT@@, @@ST_UNREACHABLE@@, @@ST_INCIDENT@@, @@ST_REFUSED@@, @@ST_MISSING@@}) {
            when(invoker.invoke(eq(%s), any(), any())).thenThrow(new ProcessInvocationException(status, "engine said " + status, null));
            mockMvc.perform(%s).andExpect(status().is(status));
        }
    }
''' % (name, jstr(pid), "".join(req)))
        if m["method"] in BODY_METHODS:
            tests.append('''
    @Test
    void %s_malformed_body_is_400_and_nothing_starts() throws Exception {
        mockMvc.perform(%s.contentType("application/json").content("{not json")).andExpect(status().isBadRequest());
        verify(invoker, never()).invoke(any(), any(), any());
        verify(invoker, never()).start(any(), any());
    }
''' % (m["method"].lower(), "%s(%s)" % (m["method"].lower(), jstr(bad_path))))
            for p in m["body_params"]:
                if p["type"] in ("Long", "BigDecimal", "Double", "Boolean"):
                    tests.append('''
    @Test
    void %s_wrong_type_of_%s_is_400() throws Exception {
        mockMvc.perform(%s.contentType("application/json").content("{\\"%s\\": [1]}")).andExpect(status().isBadRequest());
        verify(invoker, never()).invoke(any(), any(), any());
        verify(invoker, never()).start(any(), any());
    }
''' % (m["method"].lower(), ident(p["java_name"]), "%s(%s)" % (m["method"].lower(), jstr(bad_path)), p["name"].replace('"', '')))
                    break
    out = "package %s.api;\n\n%s\n\n@WebMvcTest(%s.class)\n@AutoConfigureMockMvc(addFilters = false)\nclass %sTest {\n    @Autowired\n    MockMvc mockMvc;\n\n    @MockitoBean\n    ProcessInvoker invoker;\n%s}\n" % (
        pkg, "\n".join("import %s;" % i if not i.startswith("static ") else "import static %s;" % i[7:] for i in sorted(imports, key=lambda x: (x.startswith("static"), x))),
        cls, cls, "".join(tests))
    for k, v in STATUS_FILL.items():
        out = out.replace("@@%s@@" % k, str(v))
    return cls + "Test", out


# --------------------------------------------------------------------------------------------- security
def auth_mode(svc, override, unresolved):
    if override != "from-package":
        return override
    a = svc["auth"]
    if a["requires_authentication"] is TABLES["authentication"]["none_when_requires_authentication_is"]:
        return "none"
    t = str(a.get("type") or "").lower()
    if a["requires_authentication"] is None or not t:
        unresolved.append("package %s: authentication not in the archive" % svc["package"])
        return None
    for prefix, mode in TABLES["authentication"]["types"].items():
        if prefix in t:
            return mode
    unresolved.append("package %s: authentication type %r is not supported by this generator" % (svc["package"], a.get("type")))
    return None


def security(pkg, modes, groups):
    """(dependencies, yml, SecurityConfig source or None, notes). modes: {package: none|basic|oauth2}."""
    mech = sorted(set(modes.values()) - {"none"})
    if not mech:
        return "", "", None, []
    kind = mech[0]
    open_pkgs = sorted(p for p, m in modes.items() if m == "none")
    matchers = "".join('                    .requestMatchers(%s).permitAll()\n' % ", ".join(prop + ' + "/%s/**"' % p for prop in (["restPath"] if "classic" in FORMS else []) + (["apiPath"] if "api" in FORMS else []))
                       for p in open_pkgs)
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
/**
 * Authentication of the migrated services, taken from their Pega service packages (%s).
 * Access group of the packages (the identity that ran the work in Pega): %s. It is not carried over: give the service identity
 * the Camunda authorizations it needs (see the authorization skill); the engine REST API has its own, separate authentication.
 */
@Configuration
public class SecurityConfig {
    @Bean
    SecurityFilterChain api(HttpSecurity http, @Value("${pega.compat.rest-service-path:/PRRestService}") String restPath,
                            @Value("${pega.compat.api-path:/prweb/api}") String apiPath) throws Exception {
        http.csrf(csrf -> csrf.disable())
            .authorizeHttpRequests(a -> a
%s                    .anyRequest().authenticated())
            %s;
        return http.build();
    }
%s}
''' % (pkg, "".join("import %s;\n" % i for i in imp), ", ".join("%s: %s" % kv for kv in sorted(modes.items())),
       ", ".join("%s: %s" % kv for kv in sorted(groups.items())) or "not in the archive", matchers, mechanism, extra)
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
    ap.add_argument("--execution-mode", default="from-rule", choices=("from-rule", "sync", "async"))
    ap.add_argument("--url-forms", default="classic,api", help="URL forms served: classic (/PRRestService/<package>/<class>/<uri>), api (/prweb/api/...)")
    ap.add_argument("--boot-version", default="3.5.5")
    ap.add_argument("--camunda-version", default="7.24.0")
    ap.add_argument("--java-version", default="17")
    ap.add_argument("--history-ttl", default="P30D")
    ap.add_argument("--service")
    ap.add_argument("--activities", help="integration-extract.json with activity_logic: the Pega activities become the external task workers")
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
    unresolved, modes, groups = [], {}, {}
    for s in svcs:
        m = auth_mode(s, a.auth, unresolved)
        if m:
            modes[s["package"]] = m
        if s["auth"].get("access_group"):
            groups[s["package"]] = s["auth"]["access_group"]
    if unresolved:
        for u in unresolved:
            print("error: " + u + " (give --auth none|basic|oauth2)", file=sys.stderr)
        return 4
    if len(set(modes.values()) - {"none"}) > 1:
        print("error: packages use different authentication (%s): give --auth" % modes, file=sys.stderr)
        return 4
    forms = [f for f in a.url_forms.split(",") if f]
    if not forms or set(forms) - {"classic", "api"}:
        print("error: --url-forms takes classic, api or classic,api", file=sys.stderr)
        return 2
    FORMS[:] = forms
    pkg, root = a.java_package, a.out_dir
    prov = activity_provider(a.activities, pkg, [(m["activity"], m["activity_class"]) for s in svcs for m in s["methods"]])
    base = "src/main/java/" + pkg.replace(".", "/")
    tbase = "src/test/java/" + pkg.replace(".", "/")
    deps, yml, sec_src, notes = security(pkg, modes, groups)
    write(root, "pom.xml", render("pom.xml.tmpl", BOOT_VERSION=a.boot_version, GROUP_ID=a.group_id, ARTIFACT_ID=a.artifact_id,
                                  JAVA_VERSION=a.java_version, CAMUNDA_VERSION=a.camunda_version, SECURITY_DEPS=deps))
    write(root, "src/main/resources/application.yml", render("application.yml.tmpl", SECURITY_YML=yml))
    write(root, "src/test/resources/application.properties",
          "pega.engine.rest-url=http://localhost:1/engine-rest\npega.worker.enabled=false\npega.security.basic.username=test\npega.security.basic.password=test\n"
          + ("spring.security.oauth2.resourceserver.jwt.jwk-set-uri=http://localhost:1/jwks\n" if "oauth2" in modes.values() else ""))
    for name, sub in (("Application", ""), ("ProcessInvoker", "/camunda"), ("EngineProcessInvoker", "/camunda"), ("EngineBpmnDeployer", "/camunda"),
                      ("ProcessInvocationException", "/camunda"), ("ApiExceptionHandler", "/api"), ("BadRequestException", "/api"),
                      ("RequestChecks", "/api"), ("ResultMapper", "/api"), ("ActivityTasks", "/worker")):
        write(root, "%s%s/%s.java" % (base, sub, name), render(name + ".java.tmpl", PKG=pkg))
    write(root, "%s/camunda/EngineProcessInvokerTest.java" % tbase, render("EngineProcessInvokerTest.java.tmpl", PKG=pkg))
    if sec_src:
        write(root, base + "/config/SecurityConfig.java", sec_src)
    st = status_controller(svcs, pkg, a.execution_mode)
    if st:
        write(root, base + "/api/StatusController.java", st)
    rows = []
    for s in svcs:
        cls, src = controller(s, pkg, a.execution_mode)
        write(root, "%s/api/%s.java" % (base, cls), src)
        wcls, wsrc = workers(s, pkg, prov)
        write(root, "%s/worker/%s.java" % (base, wcls), wsrc)
        tcls, tsrc = controller_test(s, pkg, a.execution_mode)
        write(root, "%s/api/%s.java" % (tbase, tcls), tsrc)
        for m in s["methods"]:
            pid = process_id(s, m)
            write(root, "src/main/resources/bpmn/%s.bpmn" % pid, bpmn.build_process(
                pid, "%s %s" % (m["method"], s["endpoint_path"]),
                "Pega service activity %s (class %s) behind %s %s. Started by the Spring Boot facade through the engine REST API; "
                "the external task worker pega.activity.%s runs the activity." % (m["activity"], m["activity_class"] or "", m["method"], s["endpoint_path"], ident(m["activity"])),
                m["activity"], "pega.activity." + ident(m["activity"]), a.history_ttl))
            rows.append("| %s | %s | %s | %s | `%s` | `pega.activity.%s` |" % (m["method"], s["endpoint_path"], s["pega_path"], m["activity"], pid, ident(m["activity"])))
    if prov and prov.report:
        prov.write(write, root, base)
    todo = sorted({u for s in svcs for u in s["unresolved"]} | set(prov.readme_lines() if prov else []))
    allnotes = sorted({n for s in svcs for n in s["notes"]} | set(notes) |
                      {"package %s: access group %s is not carried over (see SecurityConfig)" % kv for kv in groups.items()} |
                      {"%s: execution mode %s" % (s["name"], mode_of(s, a.execution_mode)) for s in svcs} |
                      {"package %s: the rule requires TLS: Pega answers %d over plain HTTP; terminate TLS in front of this app or set server.ssl.* [unverified for OAuth 2.0]" % (
                          s["package"], TABLES["pega_defaults"]["tls_required_over_http"]) for s in svcs if s["auth"].get("ssl")} |
                      {"package %s: Pega also accepts the UserIdentifier / Password request parameters for Basic credentials: not carried over" % s["package"]
                       for s in svcs if modes.get(s["package"]) == "basic"})
    readme = "# %s\n\nGenerated by pega-service-rest-to-springboot-c7-24 from `%s`. Spring Boot %s, Camunda %s (engine REST API), Java %s.\n\n" \
             "| Method | URL (API form) | URL (classic) | Pega activity | Process | Topic |\n|---|---|---|---|---|---|\n%s\n\n" \
             "## To do (not in the archive)\n\n%s\n\n## Notes\n\n%s\n\n## Run\n\n1. Start Camunda 7.24 (Camunda Run: `start.bat --rest`); set `ENGINE_REST_URL` (default http://localhost:8080/engine-rest) and, " \
             "if the engine requires it, `ENGINE_REST_USER` / `ENGINE_REST_PASSWORD`.\n2. Implement the stubs in `worker/` (the app deploys the BPMN to the engine itself).\n" \
             "3. `mvn verify`, then `java -jar target/%s-0.1.0.jar` (port 8081, `PORT`). Synchronous calls wait `PEGA_WAIT_TIMEOUT` (default PT30S) " \
             "for the process: 504 on timeout, 500 when the activity ended in an incident, 503 when the engine is down. Handlers: `PEGA_WORKER_RETRIES`, `PEGA_WORKER_RETRY_DELAY_MS`, long poll `PEGA_WORKER_LONG_POLL_MS`.\n" % (
                 a.artifact_id, os.path.basename(a.spec), a.boot_version, a.camunda_version, a.java_version, "\n".join(rows),
                 "\n".join("- " + u for u in todo) or "- nothing", "\n".join("- " + n for n in allnotes) or "- none", a.artifact_id)
    write(root, "README.md", readme)
    print("generated %d service(s), %d process(es) in %s (authentication: %s)" % (len(svcs), len(rows), root, modes or "none"), file=sys.stderr)
    for u in todo:
        print("to do: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
