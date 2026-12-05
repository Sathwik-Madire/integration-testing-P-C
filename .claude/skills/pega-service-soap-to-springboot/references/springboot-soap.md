# Spring Boot + Spring Web Services + Camunda 8.9 design notes (verified on c8run 8.9.29)

## Contents
1. Versions and build
2. Design
3. Measured behaviour
4. Alternatives

## 1. Versions and build
- `io.camunda:camunda-spring-boot-starter:8.9.29` is built on Spring Boot **4.0.9**; `spring-boot-starter-web-services` 4.0.9 brings Spring Web Services 5.0.x
  (the Boot BOM manages `spring-ws.version`). Override `httpclient5.version` 5.6.5 and `httpcore5.version` 5.4.4 (the Camunda client needs them).
- No JAXB code generation: endpoints work on DOM `Element`s (`@RequestPayload Element`, `@ResponsePayload Element`), so the WSDL and the code stay in step with the spec only.

## 2. Design
- `WebServiceConfig`: `@EnableWs`, the `MessageDispatcherServlet` registered at `/prweb/PRSOAPServlet/*` (bean name `messageDispatcherServlet`, so Boot's own registration backs off),
  `transformWsdlLocations` on, one `SimpleWsdl11Definition` per service package named after the package (`GET /prweb/PRSOAPServlet/<Package>.wsdl`), SOAP 1.2 factory when asked.
- WSDL: generated as text by the generator (WSDL 1.1, document or rpc style, literal use, `elementFormDefault="unqualified"`, headers as separate parts), one per package.
- `<Operation>Endpoint`: `@Endpoint` with `@PayloadRoot(namespace, localPart = operation)`; `SoapSupport.value` reads and converts a parameter by local name (a bad value throws
  `MappingFaultException`, a `@SoapFault(CLIENT)`), `SoapSupport.header` reads a request header, the process runs through `ProcessInvoker`, `ServiceFaultException` (`@SoapFault(SERVER)`) for a
  failing process or a When fault, `SoapSupport.response` builds the wrapper element; one-way operations return `void`.

## 3. Measured behaviour (live, synthetic Service-SOAP rules)
| Case | Result |
|---|---|
| `GET /prweb/PRSOAPServlet/ShopSoap.wsdl` | the WSDL with the operations; `soap:address` replaced by the request's host and port |
| POST without credentials (Basic package) | 401 |
| Typed request with a SOAP header and a constant activity parameter | 200, response wrapper with the result values, response SOAP header |
| Non-numeric value for a Long parameter | HTTP 500 SOAP Fault, faultcode Client |
| When fault condition true (constant text) | HTTP 500 SOAP Fault, faultcode Server, the constant text |
| One-way operation | HTTP 202, empty body |
| Activity never implemented | Server fault after `pega.camunda.request-timeout` |
| Unknown first Body element | HTTP 404 |
A `BigDecimal` result `19.90` is returned as `19.9`: process variables are JSON numbers; send a String variable when the exact text matters.

## 4. Alternatives
- Apache CXF or JAX-WS with generated classes give typed endpoints; use them when the consumers need a WSDL with named complex types from an existing XSD.
- If the consumers can move to REST, `pega-service-rest-to-springboot` is simpler; there is no inbound SOAP connector in Camunda 8.9 (see `pega-service-to-camunda`).
- WS-Security: add Spring WS `Wss4jSecurityInterceptor` with the profile the user gives; the generated app uses HTTP-level authentication only.
