#!/usr/bin/env python3
"""c7_24_gen_springboot_soap.py - generate the Spring Boot 3.5 + Spring Web Services project that serves Pega Service-SOAP rules on Camunda 7.24 (deterministic).

Input: service-soap-spec.json (c7_24_service_soap_spec.py). All services of the spec go into one project:
  WSDL (generated per service package)   /prweb/PRSOAPServlet/<Package>.wsdl: Document/literal (or RPC/literal) WSDL 1.1 with the schema of the
                                         parameters; the SOAP address follows the request URL
  <Operation>Endpoint                    @Endpoint routed by the first element of the SOAP Body (as Pega routes), so Pega's URL
                                         /prweb/PRSOAPServlet/SOAP/<package>/<class>/<method> keeps working. Request parameters -> typed process
                                         variables (a bad value is a Client fault = Pega "Mapping Error", raised before anything is started), request
                                         SOAP headers likewise; the process is started through the ENGINE REST API (EngineProcessInvoker: POST
                                         /process-definition/key/{key}/start, poll /history/process-instance, read /history/variable-instance, timeout
                                         or incident -> Server fault = Pega "Service Error"); a When fault condition is a boolean the activity returns
  process BPMN                           start -> external service task pega.activity.<Activity> -> end, camunda:historyTimeToLive; deployed through
                                         /deployment/create at start-up and again when the engine lost it
  SoapWorkers + ActivityTaskRunner       the converted Pega activity (activity_java.py, --activities) or a stub that fails closed, as external task
                                         handler (worker): @ExternalTaskSubscription ExternalTaskHandler beans of the official
                                         camunda-bpm-spring-boot-starter-external-task-client 7.24.0, settings camunda.bpm.client.*
  tests                                  per operation, without a server (variables, response, faults, WSDL) and the engine REST protocol against a stub engine
Security follows the service package (open / HTTP Basic / OAuth 2.0 resource server; exit 4 for a type it does not know), credentials from the environment.
WS-Security, SOAPAction values, asynchronous (queue) execution and RPC/encoded are reported, not generated. Lookup tables: c7_24_soap_tables.json.

Usage: c7_24_gen_springboot_soap.py SPEC.json --out-dir DIR [--java-package com.example.pega] [--group-id ..] [--artifact-id ..]
         [--auth from-package|none|basic|oauth2] [--soap-version 1.1|1.2] [--service NAME] [--activities integration-extract.json]
         [--boot-version 3.5.5] [--camunda-version 7.24.0] [--java-version 17] [--history-ttl P7D]
Exit codes: 0 ok | 2 bad input | 3 nothing to generate | 4 authentication cannot be derived (give --auth)
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys
from xml.sax.saxutils import escape, quoteattr

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATES = os.path.normpath(os.path.join(HERE, "..", "assets", "templates"))
SERVLET = "/prweb/PRSOAPServlet"
TABLES = json.load(open(os.path.join(HERE, "c7_24_soap_tables.json"), encoding="utf-8"))
SAMPLE = {k: v["xml"] for k, v in TABLES["java_samples"].items()}
SAMPLE_JAVA = {k: v["java"] for k, v in TABLES["java_samples"].items()}


def activity_provider(extract, pkg, used):
    """Converted activity logic (the copy of the converter in this skill's scripts) from an integration-extract.json with activity_logic."""
    if not extract:
        return None
    sys.path.insert(0, HERE)
    import activity_java
    return activity_java.Provider(extract, pkg, used)


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def xa(s):
    """Text for an XML attribute or element in a template."""
    return escape(str(s), {'"': "&quot;"})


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


def process_id(svc):
    return "PegaSoap_%s_%s_%s" % (ident(svc["package"]), ident(svc["class"]), ident(svc["method"]))


def fetch_variables(svc):
    v = [p["variable"] for p in svc["response"]] + [h["variable"] for h in svc["response_headers"]] + \
        [f["variable"] for f in svc["faults"] if f["kind"] == "when" and f["variable"]] + ["faultString"]
    return list(dict.fromkeys(x for x in v if x))


# ------------------------------------------------------------------------------------------------ WSDL
def wsdl(pkg_name, svcs, soap12):
    ns = svcs[0]["namespace"]
    sb = TABLES["soap_binding_namespace"]["1.2" if soap12 else "1.1"]
    transport = "http://schemas.xmlsoap.org/soap/http"
    types, messages, ops, bops = [], [], [], []
    for s in svcs:
        op, style = s["operation"], s["style"]
        hdrs = {h["name"]: h for h in s["request_headers"] + s["response_headers"]}
        for h in hdrs.values():
            types.append('      <xsd:element name="%s" type="%s"/>' % (h["name"], h["xsd_type"]))

        def elem(name, ps):
            body = "".join('\n          <xsd:element name="%s" type="%s" minOccurs="0"/>' % (p["name"], p["xsd_type"]) for p in ps)
            return '      <xsd:element name="%s">\n        <xsd:complexType>\n          <xsd:sequence>%s\n          </xsd:sequence>\n        </xsd:complexType>\n      </xsd:element>' % (name, body)
        if style == "document":
            types.append(elem(op, s["request"]))
            if not s["one_way"]:
                types.append(elem(op + "Response", s["response"]))
            in_parts = '    <wsdl:part name="parameters" element="tns:%s"/>' % op
            out_parts = '    <wsdl:part name="parameters" element="tns:%sResponse"/>' % op
        else:
            in_parts = "\n".join('    <wsdl:part name="%s" type="%s"/>' % (p["name"], p["xsd_type"]) for p in s["request"])
            out_parts = "\n".join('    <wsdl:part name="%s" type="%s"/>' % (p["name"], p["xsd_type"]) for p in s["response"])
        in_parts += "".join('\n    <wsdl:part name="%s" element="tns:%s"/>' % (h["name"], h["name"]) for h in s["request_headers"])
        out_parts += "".join('\n    <wsdl:part name="%s" element="tns:%s"/>' % (h["name"], h["name"]) for h in s["response_headers"])
        messages.append('  <wsdl:message name="%sRequestMsg">\n%s\n  </wsdl:message>' % (op, in_parts))
        if not s["one_way"]:
            messages.append('  <wsdl:message name="%sResponseMsg">\n%s\n  </wsdl:message>' % (op, out_parts))
        ops.append('    <wsdl:operation name="%s">\n      <wsdl:input message="tns:%sRequestMsg"/>%s\n    </wsdl:operation>' % (
            op, op, "" if s["one_way"] else '\n      <wsdl:output message="tns:%sResponseMsg"/>' % op))
        body_attr = ' namespace="%s"' % ns if style == "rpc" else ""
        parts_in = ' parts="%s"' % " ".join(p["name"] for p in s["request"]) if style == "rpc" and s["request"] else ""
        hin = "".join('\n        <soap:header message="tns:%sRequestMsg" part="%s" use="literal"/>' % (op, h["name"]) for h in s["request_headers"])
        hout = "".join('\n        <soap:header message="tns:%sResponseMsg" part="%s" use="literal"/>' % (op, h["name"]) for h in s["response_headers"])
        bops.append('    <wsdl:operation name="%s">\n      <soap:operation soapAction=%s style="%s"/>\n      <wsdl:input>\n        <soap:body use="literal"%s%s/>%s\n      </wsdl:input>%s\n    </wsdl:operation>' % (
            op, quoteattr(s.get("soap_action") or ""), style, body_attr, parts_in, hin, "" if s["one_way"] else '\n      <wsdl:output>\n        <soap:body use="literal"%s/>%s\n      </wsdl:output>' % (body_attr, hout)))
    types = list(dict.fromkeys(types))
    style0 = svcs[0]["style"]
    loc = "http://localhost%s/SOAP/%s/%s" % (SERVLET, svcs[0]["package"], svcs[0]["class"])
    return '''<?xml version="1.0" encoding="UTF-8"?>
<!-- generated by pega-service-soap-to-springboot-c7-24 from the Service-SOAP rules of package %s -->
<wsdl:definitions name=%s targetNamespace=%s xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="%s"
    xmlns:tns=%s xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <wsdl:types>
    <xsd:schema targetNamespace=%s elementFormDefault="unqualified">
%s
    </xsd:schema>
  </wsdl:types>
%s
  <wsdl:portType name=%s>
%s
  </wsdl:portType>
  <wsdl:binding name=%s type="tns:%sPortType">
    <soap:binding style="%s" transport="%s"/>
%s
  </wsdl:binding>
  <wsdl:service name=%s>
    <wsdl:port name=%s binding="tns:%sBinding">
      <soap:address location=%s/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>
''' % (pkg_name, quoteattr(ident(pkg_name)), quoteattr(ns), sb, quoteattr(ns), quoteattr(ns), "\n".join(types), "\n".join(messages),
       quoteattr(ident(pkg_name) + "PortType"), "\n".join(ops), quoteattr(ident(pkg_name) + "Binding"), ident(pkg_name), style0, transport, "\n".join(bops),
       quoteattr(ident(pkg_name) + "Service"), quoteattr(ident(pkg_name) + "Port"), ident(pkg_name), quoteattr(loc))


# ------------------------------------------------------------------------------------------------ Java
def endpoint(svc, pkg):
    op = svc["operation"]
    cls = ident(op) + "Endpoint"
    puts = ['put(vars, %s, SoapSupport.value(request, %s, %s));' % (jstr(p["variable"]), jstr(p["name"]), jstr(p["type"])) for p in svc["request"] if p["handling"] == "variable"]
    puts += ['put(vars, %s, SoapSupport.header(ctx, %s));' % (jstr(h["variable"]), jstr(h["name"])) for h in svc["request_headers"]]
    faults = []
    for f in svc["faults"]:
        if f["kind"] == "when" and f["variable"]:
            text = jstr(f["map_from_key"]) if f.get("map_from") == "Constant" and f.get("map_from_key") else \
                'String.valueOf(result.getOrDefault("faultString", %s))' % jstr(f["condition_key"] or "service fault")
            faults.append("if (SoapSupport.truthy(result.get(%s))) {\n            throw new ServiceFaultException(%s);\n        }" % (jstr(f["variable"]), text))
    out = ['out.put(%s, %s);' % (jstr(p["name"]), jstr(p["map_key"] or "") if p["handling"] == "constant" else 'result.get(%s)' % jstr(p["variable"])) for p in svc["response"]]
    hdr = ['SoapSupport.setHeader(ctx, NS, %s, result.get(%s));' % (jstr(h["name"]), jstr(h["variable"])) for h in svc["response_headers"]]
    const = lambda kind: next((f["map_from_key"] for f in svc["faults"] if f["kind"] == kind and f.get("map_from") == "Constant" and f.get("map_from_key")), None)
    svc_err = const("service_error")
    map_err = const("mapping_error")
    ret = "void" if svc["one_way"] else "Element"
    tail = "" if svc["one_way"] else '        Map<String, Object> out = new LinkedHashMap<>();\n        %s\n        return SoapSupport.response(NS, %s, out);\n' % (
        "\n        ".join(out), jstr(op + "Response"))
    ann = "" if svc["one_way"] else "    @ResponsePayload\n"
    src = '''package %s.soap;

import %s.camunda.ProcessInvocationException;
import %s.camunda.ProcessInvoker;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.ws.context.MessageContext;
import org.springframework.ws.server.endpoint.annotation.Endpoint;
import org.springframework.ws.server.endpoint.annotation.PayloadRoot;
import org.springframework.ws.server.endpoint.annotation.RequestPayload;%s
import org.w3c.dom.Element;

/** Pega Service-SOAP %s (%s): %s. */
@Endpoint
public class %s {
    static final String NS = %s;
    static final String PROCESS_ID = %s;
    static final List<String> FETCH = List.of(%s);
    static final Map<String, Object> ACTIVITY_PARAMS = new LinkedHashMap<>();

    static {
%s    }

    private final ProcessInvoker invoker;

    public %s(ProcessInvoker invoker) {
        this.invoker = invoker;
    }

    @PayloadRoot(namespace = NS, localPart = %s)
%s    public %s handle(@RequestPayload Element request, MessageContext ctx) {
        Map<String, Object> vars = new LinkedHashMap<>(ACTIVITY_PARAMS);
        try {
            %s
        } catch (MappingFaultException e) {
            throw new MappingFaultException(%s);
        }
        Map<String, Object> result;
        try {
            result = invoker.invoke(PROCESS_ID, vars, FETCH);
        } catch (ProcessInvocationException e) {
            throw new ServiceFaultException(%s);
        }
        %s
        %s
%s    }

    private static void put(Map<String, Object> vars, String name, Object value) {
        if (name != null && value != null) {
            vars.put(name, value);
        }
    }
}
''' % (pkg, pkg, pkg, "" if svc["one_way"] else "\nimport org.springframework.ws.server.endpoint.annotation.ResponsePayload;", svc["name"], svc["style"],
       svc["endpoint_path"], cls, jstr(svc["namespace"]), jstr(process_id(svc)), ", ".join(jstr(v) for v in fetch_variables(svc)),
       "".join("        ACTIVITY_PARAMS.put(%s, %s);\n" % (jstr(k), jstr(v)) for k, v in svc["activity_params"].items()), cls, jstr(op), ann, ret,
       "\n            ".join(puts) or "// no request parameters", jstr(map_err) if map_err else "e.getMessage()", jstr(svc_err) if svc_err else "e.getMessage()", "\n        ".join(faults) or "// no When fault condition", "\n        ".join(hdr) or "// no response headers", tail)
    return cls, src


def workers(svcs, pkg, prov=None):
    seen, methods, real, handlers = set(), [], False, []
    for s in svcs:
        if not s["activity"] or ident(s["activity"]) in seen:
            continue
        seen.add(ident(s["activity"]))
        handlers.append(("pega.activity." + ident(s["activity"]), "run" + ident(s["activity"])))
        reads = sorted({p["variable"] for x in svcs if x["activity"] == s["activity"] for p in x["request"] + x["request_headers"]} |
                       {k for x in svcs if x["activity"] == s["activity"] for k in x["activity_params"]})
        gives = sorted({v for x in svcs if x["activity"] == s["activity"] for v in fetch_variables(x)})
        if prov and prov.has(s["activity"], s["activity_class"]):
            same = [x for x in svcs if x["activity"] == s["activity"]]
            in_b = sorted({(r["variable"], r["map_key"]) for x in same for r in x["request"] + x["request_headers"] if r.get("variable") and r.get("map_key")})
            out_b = sorted({(r["variable"], r["map_key"]) for x in same for r in x["response"] + x["response_headers"]
                            if r.get("variable") and r.get("map_key") and r.get("map") in (None, "Clipboard")})
            whens = sorted({(f["variable"], f["condition_key"]) for x in same for f in x["faults"] if f["kind"] == "when" and f.get("variable") and f.get("condition_key")})
            consts = {k: v for x in same for k, v in x["activity_params"].items() if isinstance(v, str)}
            methods.append(prov.method(s["activity"], s["activity_class"], in_b, out_b, consts, whens, "run" + ident(s["activity"]),
                                       "Pega activity %s (class %s), converted: see activity-conversion.json for the steps that need a hook or are not "
                                       "converted. Input variables: %s. Returns: %s (and the boolean of each When fault rule that has a registered when hook)."
                                       % (s["activity"], s["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none")))
            real = True
            continue
        methods.append('''
    /**
     * Pega activity %s (class %s). Input variables: %s. Return the variables the response reads: %s
     * (and, for a When fault, the boolean of that rule). Write what the Pega activity does here; an exception fails the task (incident).
     */
    public Map<String, Object> %s(Map<String, Object> variables) {
        throw new UnsupportedOperationException("Pega activity %s is not migrated yet: implement it in SoapWorkers");
    }
''' % (s["activity"], s["activity_class"], ", ".join(reads) or "none", ", ".join(gives) or "none", "run" + ident(s["activity"]), s["activity"]))
    doc = "The Pega service activities of the migrated SOAP operations as external task handlers (workers) (converted activity logic; stubs that fail closed for activities not in the archive)."
    if real:
        return prov.worker_class("SoapWorkers", doc, methods, handlers)
    sys.path.insert(0, HERE)
    import activity_java
    return activity_java.worker_class_source(pkg, "SoapWorkers", doc, methods, handlers, False)


def web_config(pkg, packages, soap12):
    beans, imports = [], ""
    for name, svcs in packages.items():
        beans.append('''
    /** The WSDL of package %s: GET %s/%s.wsdl */
    @Bean(name = %s)
    public SimpleWsdl11Definition wsdl_%s() {
        return new SimpleWsdl11Definition(new ClassPathResource("wsdl/%s.wsdl"));
    }
''' % (name, SERVLET, ident(name), jstr(ident(name)), ident(name), ident(name)))
    factory = '''
    /** SOAP 1.2 (the SOAP version is not stored in a rule export; 1.1 is the default). */
    @Bean
    public SaajSoapMessageFactory messageFactory() throws Exception {
        SaajSoapMessageFactory f = new SaajSoapMessageFactory();
        f.setSoapVersion(SoapVersion.SOAP_12);
        f.afterPropertiesSet();
        return f;
    }
''' if soap12 else ""
    extra_imp = "import org.springframework.ws.soap.SoapVersion;\nimport org.springframework.ws.soap.saaj.SaajSoapMessageFactory;\n" if soap12 else ""
    return '''package %s.soap;

import org.springframework.boot.web.servlet.ServletRegistrationBean;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.ClassPathResource;
import org.springframework.ws.config.annotation.EnableWs;
%simport org.springframework.ws.transport.http.MessageDispatcherServlet;
import org.springframework.ws.wsdl.wsdl11.SimpleWsdl11Definition;

/** The PRSOAPServlet of the migrated services: every POST under %s is routed by the first element of the SOAP Body. */
@Configuration
@EnableWs
public class WebServiceConfig {
    @Bean(name = "messageDispatcherServlet")
    public ServletRegistrationBean<MessageDispatcherServlet> messageDispatcherServlet(ApplicationContext context) {
        MessageDispatcherServlet servlet = new MessageDispatcherServlet();
        servlet.setApplicationContext(context);
        servlet.setTransformWsdlLocations(true);
        ServletRegistrationBean<MessageDispatcherServlet> registration = new ServletRegistrationBean<>(servlet, "%s/*");
        registration.setName("messageDispatcherServlet");
        registration.setLoadOnStartup(1);
        return registration;
    }
%s%s}
''' % (pkg, extra_imp, SERVLET, SERVLET, "".join(beans), factory)


def test_java(svc, pkg, wsdl_name):
    op, cls = svc["operation"], ident(svc["operation"]) + "Endpoint"
    req = "".join("<%s>%s</%s>" % (p["name"], SAMPLE.get(p["type"], "x"), p["name"]) for p in svc["request"])
    request_xml = '<%s xmlns=\\"%s\\">%s</%s>' % (op, svc["namespace"], req, op)
    asserts = ['        assertThat(vars.getValue().get(%s)).isEqualTo(%s);' % (jstr(p["variable"]), SAMPLE_JAVA.get(p["type"], jstr("x"))) for p in svc["request"]]
    resp_vars = {p["variable"]: "7" for p in svc["response"]}
    result = "Map.of(%s)" % ", ".join('%s, "7"' % jstr(k) for k in resp_vars) if resp_vars else "Map.of()"
    out_asserts = "\n".join('        assertThat(text(out, %s)).isEqualTo("7");' % jstr(p["name"]) for p in svc["response"])
    bad = next((p for p in svc["request"] if p["type"] not in ("String",)), None)
    bad_test = ""
    if bad:
        bad_xml = '<%s xmlns=\\"%s\\"><%s>not-a-value</%s></%s>' % (op, svc["namespace"], bad["name"], bad["name"], op)
        bad_test = '''
    @Test
    void an_invalid_value_is_a_client_fault_mapping_error() throws Exception {
        assertThatThrownBy(() -> endpoint.handle(xml("%s"), null)).isInstanceOf(MappingFaultException.class).hasMessageContaining(%s);
    }
''' % (bad_xml, jstr(bad["name"]))
    when = next((f for f in svc["faults"] if f["kind"] == "when" and f["variable"]), None)
    when_test = ""
    if when:
        when_test = '''
    @Test
    void a_when_fault_condition_that_holds_is_a_server_fault() throws Exception {
        when(invoker.invoke(eq(%s.PROCESS_ID), any(), any())).thenReturn(Map.of(%s, true, "faultString", "rule says no"));
        assertThatThrownBy(() -> endpoint.handle(xml("%s"), null)).isInstanceOf(ServiceFaultException.class).hasMessage(%s);
    }
''' % (cls, jstr(when["variable"]), request_xml, jstr(when["map_from_key"]) if when.get("map_from") == "Constant" and when.get("map_from_key") else '"rule says no"')
    ret = "" if svc["one_way"] else "Element out = "
    ret_assert = "" if svc["one_way"] else '        assertThat(out.getLocalName()).isEqualTo(%s);\n        assertThat(out.getNamespaceURI()).isEqualTo(%s);\n%s\n' % (
        jstr(op + "Response"), jstr(svc["namespace"]), out_asserts)
    return cls + "Test", '''package %s.soap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import %s.camunda.ProcessInvocationException;
import %s.camunda.ProcessInvoker;
import java.io.StringReader;
import java.util.Map;
import javax.xml.parsers.DocumentBuilderFactory;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.w3c.dom.Element;
import org.xml.sax.InputSource;

/** The migrated SOAP operation %s without a server: request to variables, result to response, faults, and the WSDL. */
class %sTest {
    ProcessInvoker invoker = mock(ProcessInvoker.class);
    %s endpoint = new %s(invoker);

    static Element xml(String s) throws Exception {
        DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
        f.setNamespaceAware(true);
        return f.newDocumentBuilder().parse(new InputSource(new StringReader(s))).getDocumentElement();
    }

    static String text(Element parent, String local) {
        return SoapSupport.child(parent, local) == null ? null : SoapSupport.child(parent, local).getTextContent();
    }

    @Test
    void maps_the_request_to_variables_and_builds_the_response() throws Exception {
        when(invoker.invoke(eq(%s.PROCESS_ID), any(), any())).thenReturn(%s);
        %sendpoint.handle(xml("%s"), null);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> vars = ArgumentCaptor.forClass(Map.class);
        verify(invoker).invoke(eq(%s.PROCESS_ID), vars.capture(), any());
%s
%s    }
%s
    @Test
    void a_failing_process_is_a_server_fault_service_error() throws Exception {
        when(invoker.invoke(eq(%s.PROCESS_ID), any(), any())).thenThrow(new ProcessInvocationException(504, "timeout", null));
        assertThatThrownBy(() -> endpoint.handle(xml("%s"), null)).isInstanceOf(ServiceFaultException.class).hasMessageContaining("timeout");
    }
%s
    @Test
    void the_wsdl_describes_the_operation() throws Exception {
        String wsdl = new String(getClass().getResourceAsStream("/wsdl/%s.wsdl").readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        xml(wsdl);  // well-formed
        assertThat(wsdl).contains("<wsdl:operation name=\\"%s\\">").contains("targetNamespace=\\"%s\\"");
    }
}
''' % (pkg, pkg, pkg, op, cls, cls, cls, cls, result, ret, request_xml, cls, "\n".join(asserts) or "        // no request parameters", ret_assert, bad_test, cls,
       request_xml, when_test, ident(wsdl_name), op, svc["namespace"])


# ------------------------------------------------------------------------------------------------ security (as for Service-REST)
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
    for rule in TABLES["authentication"]:
        if ("startswith" in rule and t.startswith(rule["startswith"])) or ("contains" in rule and rule["contains"] in t):
            if rule["mode"] is None:
                unresolved.append("package %s: authentication type %r: %s" % (svc["package"], a.get("type"), rule["reason"]))
            return rule["mode"]
    unresolved.append("package %s: authentication type %r is not supported by this generator" % (svc["package"], a.get("type")))
    return None


def security(pkg, modes):
    mech = sorted(set(modes.values()) - {"none"})
    if not mech:
        return "", "", None
    kind = mech[0]
    matchers = "".join('                    .requestMatchers(base + "/SOAP/%s/**").permitAll()\n' % p for p in sorted(p for p, m in modes.items() if m == "none"))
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
        mechanism = ".httpBasic(Customizer.withDefaults())"
        imp = ("org.springframework.security.core.userdetails.User", "org.springframework.security.core.userdetails.UserDetailsService",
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
/** Authentication of the migrated SOAP services, taken from their Pega service packages (%s). */
@Configuration
public class SecurityConfig {
    @Bean
    SecurityFilterChain api(HttpSecurity http, @Value("${pega.soap.base-path:%s}") String base) throws Exception {
        http.csrf(csrf -> csrf.disable())
            .authorizeHttpRequests(a -> a
%s                    .anyRequest().authenticated())
            %s;
        return http.build();
    }
%s}
''' % (pkg, "".join("import %s;\n" % i for i in imp), ", ".join("%s: %s" % kv for kv in sorted(modes.items())), SERVLET, matchers, mechanism, extra)
    return deps, yml, src


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--java-package", default="com.example.pega")
    ap.add_argument("--group-id", default="com.example.pega")
    ap.add_argument("--artifact-id", default="pega-service-soap")
    ap.add_argument("--auth", default="from-package", choices=("from-package", "none", "basic", "oauth2"))
    ap.add_argument("--soap-version", default="1.1", choices=("1.1", "1.2"))
    ap.add_argument("--boot-version", default="3.5.5")
    ap.add_argument("--camunda-version", default="7.24.0")
    ap.add_argument("--java-version", default="17")
    ap.add_argument("--history-ttl", default="P7D", help="camunda:historyTimeToLive of the generated processes (ISO-8601 duration)")
    ap.add_argument("--service")
    ap.add_argument("--activities", help="integration-extract.json with activity_logic: the Pega activities become the external task handlers")
    a = ap.parse_args(argv)
    try:
        spec = json.load(open(a.spec, encoding="utf-8"))
        svcs = [s for s in spec["services"] if s["activity"] and (s["request"] or s["response"]) and (not a.service or s["name"].lower() == a.service.lower())]
    except (OSError, ValueError, KeyError) as e:
        print("error: cannot read %s: %s" % (a.spec, e), file=sys.stderr)
        return 2
    if not svcs:
        print("nothing to generate: no Service-SOAP with an activity and parameters%s" % (" named " + a.service if a.service else ""), file=sys.stderr)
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
    prov = activity_provider(a.activities, pkg, [(s["activity"], s["activity_class"]) for s in svcs])
    base = "src/main/java/" + pkg.replace(".", "/")
    deps, yml, sec = security(pkg, modes)
    write(root, "pom.xml", render("pom.xml.tmpl", BOOT_VERSION=a.boot_version, GROUP_ID=a.group_id, ARTIFACT_ID=a.artifact_id, JAVA_VERSION=a.java_version,
                                  CAMUNDA_VERSION=a.camunda_version, SECURITY_DEPS=deps))
    write(root, "src/main/resources/application.yml", render("application.yml.tmpl", SECURITY_YML=yml))
    write(root, base + "/Application.java", render("Application.java.tmpl", PKG=pkg))
    for n in ("ProcessInvoker", "EngineProcessInvoker", "ProcessInvocationException"):
        write(root, "%s/camunda/%s.java" % (base, n), render(n + ".java.tmpl", PKG=pkg))
    for n in ("SoapSupport", "MappingFaultException", "ServiceFaultException"):
        write(root, "%s/soap/%s.java" % (base, n), render(n + ".java.tmpl", PKG=pkg))
    if sec:
        write(root, base + "/config/SecurityConfig.java", sec)
    packages = {}
    for s in svcs:
        packages.setdefault(s["package"], []).append(s)
    # one WSDL per package and service class (the default namespace urn:PegaRULES:SOAP.<package>:<class> names the class)
    groups = {}
    for s in svcs:
        groups.setdefault((s["package"], s["class"], s["namespace"]), []).append(s)
    per_pkg = {}
    for pk, cl, _ in groups:
        per_pkg[pk] = per_pkg.get(pk, 0) + 1
    wsdl_names = {k: (ident(k[0]) if per_pkg[k[0]] == 1 else "%s_%s" % (ident(k[0]), ident(k[1]))) for k in groups}
    write(root, base + "/soap/WebServiceConfig.java", web_config(pkg, {wsdl_names[k]: v for k, v in groups.items()}, a.soap_version == "1.2"))
    write(root, base + "/worker/SoapWorkers.java", workers(svcs, pkg, prov))
    for n in ("ActivityTaskRunner", "WorkerConfig"):
        write(root, "%s/worker/%s.java" % (base, n), render(n + ".java.tmpl", PKG=pkg))
    write(root, "src/test/java/%s/camunda/EngineProcessInvokerTest.java" % pkg.replace(".", "/"), render("EngineProcessInvokerTest.java.tmpl", PKG=pkg))
    for k, group in groups.items():
        write(root, "src/main/resources/wsdl/%s.wsdl" % wsdl_names[k], wsdl(wsdl_names[k], group, a.soap_version == "1.2"))
    rows = []
    for s in svcs:
        cls, src = endpoint(s, pkg)
        write(root, "%s/soap/%s.java" % (base, cls), src)
        tcls, tsrc = test_java(s, pkg, wsdl_names[(s["package"], s["class"], s["namespace"])])
        write(root, "src/test/java/%s/soap/%s.java" % (pkg.replace(".", "/"), tcls), tsrc)
        write(root, "src/main/resources/bpmn/%s.bpmn" % process_id(s), render(
            "process.bpmn.tmpl", PROCESS_ID=process_id(s), NAME=xa("SOAP %s" % s["endpoint_path"]), ACTIVITY=xa(s["activity"]), ACTIVITY_CLASS=xa(s["activity_class"] or ""),
            ACTIVITY_IDENT=ident(s["activity"]), METHOD="SOAP", ENDPOINT=xa(s["endpoint_path"]), HISTORY_TTL=a.history_ttl))
        rows.append("| %s | %s | %s | `%s` | `pega.activity.%s` |" % (s["operation"], s["endpoint_path"], s["activity"], process_id(s), ident(s["activity"])))
    if prov and prov.report:
        prov.write(write, root, base)
    todo = sorted({u for s in svcs for u in s["unresolved"]} | set(prov.readme_lines() if prov else []))
    notes = sorted({n for s in svcs for n in s["notes"]})
    write(root, "README.md", "# %s\n\nGenerated by pega-service-soap-to-springboot-c7-24 from `%s`. Spring Boot %s (Spring Web Services), Camunda %s, SOAP %s.\n\n"
          "| Operation | URL (as in Pega; any path under %s works, routing is by the Body) | Pega activity | Process | External task topic |\n|---|---|---|---|---|\n%s\n\n"
          "WSDL: `GET %s/<Package>.wsdl` (%s).\n\n## To do (not in the archive)\n\n%s\n\n## Notes\n\n%s\n\n## Run\n\n1. Camunda 7.24 with its REST API at `ENGINE_REST_URL` (default http://localhost:8080/engine-rest; `ENGINE_REST_USER` and `ENGINE_REST_PASSWORD` when it requires Basic).\n"
          "2. Implement the stubs in `worker/SoapWorkers.java` (external task handlers, topics `pega.activity.*`; an activity that is not migrated fails closed: incident, then a Server fault).\n3. `mvn verify`, `mvn spring-boot:run` (port 8081, `PORT`).\n" % (
              a.artifact_id, os.path.basename(a.spec), a.boot_version, a.camunda_version, a.soap_version, SERVLET, "\n".join(rows), SERVLET, ", ".join(packages),
              "\n".join("- " + u for u in todo) or "- nothing", "\n".join("- " + n for n in notes) or "- none"))
    print("generated %d operation(s) in %d package(s) in %s (authentication: %s)" % (len(svcs), len(packages), root, modes or "none"), file=sys.stderr)
    for u in todo:
        print("to do: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
