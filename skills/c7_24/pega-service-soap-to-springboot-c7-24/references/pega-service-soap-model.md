# Pega Service-SOAP rule (as documented)

Tags: [doc] stated by a Pega help page (community.pega.com help v8.1, with v7.2, v7.4 and v7.22 pages agreeing where noted); [export] seen in a real archive;
[unverified] not confirmed. No exported archive contained a Service-SOAP rule: nothing here is [export] except where marked.

## Contents
1. The rule and the endpoint
2. Service tab
3. Request tab
4. Response tab
5. Faults tab
6. Advanced tab and the package
7. How the spec extractor reads a rule
8. Not stated by the pages read

## 1. The rule and the endpoint
- Each method of a service package corresponds to one Service SOAP rule that names an activity and maps the incoming and outgoing data. [doc]
- The external application posts the envelope to the `PRSOAPServlet` servlet; the form is `http://<host>/prweb/PRSOAPServlet/SOAP/<Package>/<Class>/<Method>`. [doc, example text]
- When the SOAPAction header is empty or does not match the WSDL, package and class come from the URL path and the **method from the element name of the first child of
  the SOAP Body**; with document-literal that element may differ from the method name. [doc]
- The WSDL is generated from the Service Package data instance after all its rules exist. [doc] Its naming rules are not described.

## 2. Service tab
Primary Page (Page Class, Data Transform, Page Name default MyServicePage); Service Activity (Activity Name, Params for constant values; request values override them);
Style and Use: Document/literal (preferred for XML data), RPC/literal (preferred for simple values), RPC/encoded (not WS-I compliant); Processing Options: Enable MTOM
(on by default), End requestor when done, Method is read-only; Execution Mode: synchronous, synchronous one-way (returns only the HTTP code), asynchronous (queue, returns the
queue item id), one-way queue; Request Processor (needed for the queue modes); SLA fields (v7.4 and v8.1). [doc]
[export, Service-REST and Service-Email rules] `pyCusPackage`, `pyCusClass`, `pyCusMethod`, `pyServiceActivity`, `pyServiceActivityParams`, `pyPrimaryPageClass`, `pyExecutionMode`.

## 3. Request tab
SOAP action section (custom SOAP action URI); Request Headers (Data Type string or XML Literal, Name, Map To, Map To Key); Request Parameters (Data Type from a subset of XML Schema types,
XML Page for document-literal, XML Literal; Name = external name used in the WSDL; Map To: Clipboard, Requestor ID, Username, Password, XML ParseRule, Delimited ParseRule,
Structured ParseRule, HTML PostData). [doc]

## 4. Response tab
Encoding UTF-8 by default; Response Headers (Data Type, Name, Map From Key); Response Parameters (Data Type, Name, Map From: Clipboard, Constant, XML Stream, HTML Stream,
HTML Frame, or a custom function). [doc]

## 5. Faults tab
For fatal errors Pega returns a SOAP fault with **HTTP 500**. Fault conditions: When (a when rule; if all are false the normal response is returned), Queue When (queues the request),
Mapping Error, Security Error, Service Error; with no entry for a type a standard exception is returned. Map From: Clipboard, Constant, XML Stream, HTML Stream, HTML Frame,
RequestorID; Fault Detail Key for an XML Stream. [doc] The page names no fault code or fault string field. [unverified]

## 6. Advanced tab and the package
Enable WS Security with a Security Profile (a WS Security data instance). [doc] Package: authentication, access group, stateless/stateful, SSL: as for Service-REST
(see `pega-service-rest-to-springboot`). [export, package rows]

## 7. How the spec extractor reads a rule
Rows are read from `pyRequestParameters`, `pyRequestHeaders`, `pyResponseParameters`, `pyResponseHeaders` (or the first default entry of `pyResponseConditions`), faults from
`pyFaultConditions` / `pyFaults` or from the typed entries of `pyResponseConditions`; style and use and the execution mode are found by their text anywhere in the rule;
`ws-sec` and `soap action` by property-name pattern. Every one of these names is a [unverified] guess modelled on the rows Service-REST and Service-Email rules store.

## 8. Not stated by the pages read
SOAP version; target namespace; the Pega-generated SOAPAction; WS-Security profile contents; the WSDL naming rules; fault code and fault string element names; pass-by semantics.
The generator makes explicit choices (SOAP 1.1, namespace `urn:pega:soap:<package>`, no SOAPAction, routing by Body) and reports them.
