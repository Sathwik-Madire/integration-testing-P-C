---
name: pega-service-soap-to-springboot
description: Use when a Pega Service-SOAP rule (an inbound SOAP web service with a service package, request and response parameters, SOAP headers and faults) has to be migrated to a Spring Boot backend that runs its logic on Camunda 8.9, or when asked to generate, extend or debug that SOAP endpoint and its WSDL. Reads the parser output of any RAP archive. No archive used to build it contained a Service-SOAP rule, so its property names are read by structure and must be checked.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 8.9 (for example c8run).
metadata:
  version: "0.1.0"
  target: "Camunda 8.9.x, Spring Boot 4.0.x, Spring Web Services 5.0.x, camunda-spring-boot-starter 8.9.x"
license: Proprietary
---

# Pega Service-SOAP to Spring Boot on Camunda 8.9

A Pega Service-SOAP rule is one SOAP operation (package + class + method) served by the `PRSOAPServlet`: the Request tab maps the SOAP header and body
parameters to the clipboard, the service activity runs, the Response tab builds the reply, the Faults tab defines SOAP faults. The migration is a Spring Boot app
with Spring Web Services: the same URL form, a generated WSDL, one endpoint per operation that starts a Camunda process, waits for it and answers. The
activity becomes a job worker.

## Read this first: what is verified and what is not

No archive available when this skill was built contained a Service-SOAP rule. `service_soap_spec.py` therefore reads the rule by **structure and value**
(the Embed-InterfaceParameter rows that Service-REST and Service-Email rules store, a style/use text found anywhere in the rule), not by known property names.
Whatever it cannot find is reported. **With a real rule: compare `service-soap-spec.json` with the rule form (Service, Request, Response, Faults tabs) before
generating, and tell the user which properties the extractor could not find.** The behaviour of the generated app is verified live; the match with your rule is not.

## What is deterministic and what you write

| Deterministic (scripts) | Dynamic (you write, with the user) |
|---|---|
| Endpoint form `/prweb/PRSOAPServlet/SOAP/<package>/<class>/<method>`, routing by the first element of the Body | What the Pega activity does: the `@JobWorker` bodies |
| Typed request / response parameters and SOAP headers, the WSDL, Mapping / Service faults | The booleans of the Pega When rules (the activity returns them) |
| Authentication from the service package, process ids, job types, tests | WS-Security, SOAPAction values, queued (asynchronous) execution |

## Workflow

1. **Spec.** Get `integration-extract.json` from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`, then
   `python scripts/service_soap_spec.py parsed/integration-extract.json --out service-soap-spec.json [--namespace-prefix urn:pega:soap]`. Read `unresolved` and `notes`.
2. **Decide with the user:** the target namespace consumers expect (Pega's own is not in the pages read), SOAP 1.1 or 1.2 (`--soap-version`), authentication (`--auth`), Java package.
3. **Generate.** `python scripts/gen_springboot_soap.py service-soap-spec.json --out-dir <project> --java-package <pkg>`. Exit 4 = authentication cannot be derived: ask, pass `--auth`.
4. **Write the activities** in `worker/SoapWorkers.java` (ask for the steps; do not invent them). Return a `Map` with the result variables of the response, the boolean of each When
   fault (`OrderBlocked` for rule `OrderBlocked`) and optionally `faultString`. If the steps are unavailable leave the stub and say every call then ends as a Server fault after the timeout.
5. **Verify.** `mvn verify`, start Camunda and the app, fetch `GET /prweb/PRSOAPServlet/<Package>.wsdl`, call each operation with the consumer's real SOAP requests (including a bad value
   and a missing header) and compare with the same call to Pega.

**Activity logic.** Add `--activities parsed/integration-extract.json` to `scripts/gen_springboot_soap.py` and the Pega activity steps (converted, hook, not converted) become the job worker instead of a stub; see the `pega-activity-to-code` skill for what is converted and how to register hooks. Report the counts from `activity-conversion.json` to the user.

## Behaviour (verified live) and choices

- Routing is by the first child of the SOAP Body, as Pega derives the method; any URL under `/prweb/PRSOAPServlet/` works, so Pega URLs need no rewrite. An unknown operation is **HTTP 404**
  (Spring Web Services), not a SOAP fault.
- A value that cannot be converted to its type is a **Client fault** (Pega Mapping Error); a failing or timed-out process is a **Server fault** (Service Error); both are HTTP 500
  as in Pega. A When fault is a Server fault with the constant text of the rule (Map From Constant) or `faultString` from the worker.
- A one-way operation (execution mode "one-way") runs the activity and answers HTTP 202 with no body.
- Child elements of the wrapper are unqualified; reading ignores namespaces. Decimals travel as JSON numbers inside the engine (`19.90` comes back as `19.9`); numbers come back as
  `Integer` or `Long`: compare as `Number`. Dates are ISO-8601 text.
- Security errors are HTTP 401 from Spring Security, not SOAP faults.

## Gotchas (verified on Camunda 8.9.29)

- **Spring Boot 4.0, not 3.x**, and the **httpclient5 5.6.5 / httpcore5 5.4.4** override (already in the pom template; for another Camunda patch version read the versions from
  `camunda-client-java-<version>.pom`).
- Spring Web Services 5.0.x comes with `spring-boot-starter-web-services` 4.0.x; `MessageDispatcherServlet` is registered by the generated `WebServiceConfig` (bean name `messageDispatcherServlet`,
  `transformWsdlLocations` on, so the WSDL address follows the request URL).
- WS-Security (Advanced tab), `RPC/encoded`, queued execution (Service Request Processor) and SOAPAction values are reported, not generated.

## Files

- `scripts/service_soap_spec.py`, `scripts/gen_springboot_soap.py` (`--help` for flags and exit codes). `assets/templates/` - the project parts.
- `references/pega-service-soap-model.md` - the tabs, endpoint, execution modes and faults from the Pega help. `references/springboot-soap.md` - design and measured behaviour.
