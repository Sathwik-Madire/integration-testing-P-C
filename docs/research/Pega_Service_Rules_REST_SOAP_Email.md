Source: Pega legacy help mirror (community.pega.com help_v72..v82); docs.pega.com pages are a JavaScript app and were not readable; statements marked [unverified] need a live Pega check.

# Pega inbound services: Service REST, Service SOAP, Service Email

## 0. Fetch status and method

- **Current docs pages are not readable.** docs.pega.com is a JavaScript single-page app. WebFetch returns only the navigation shell for `/bundle/...` URLs and HTTP 404 for the legacy `docs.pega.com/sites/default/files/help_vNN/...` and `/data-management-and-integration/NN/...` URLs. docs-previous.pega.com returns a 301 redirect to the archive directory.
- **What worked.** The legacy static help mirror on `community.pega.com/sites/pdn.pega.com/files/help_vNN/...` worked. I used help_v72 (7.2), help_v731 (7.3.1), help_v82 (8.2) and help_v719.
- **Version caveat.** These pages are 7.2 to 8.2 help. Anything added in 8.3 to 24.x is not covered. Examples are the REST "Service version" and URI-template UI beyond the 8.2 create form, and OAuth/App Studio changes.
- **Not fetched.**
  - Email Account help_v71 was fetched, but its field text is old.
  - The WS-Security profile In Flow and Out Flow settings were only partly readable.
  - The pages on "Stateless processing and pooling for service packages", "Defining inbound SOAP messages for WS-Security profile" and "Configuring email listener routing" all redirected or 404'd.
  - Requestor pooling detail comes only from the package Pooling tab.
- **Markers.** [doc] means I read it in a fetched page. [unverified] means it comes from search snippets, general Pega knowledge, or absence from the pages. Nothing is guessed. Where a page is silent I write "not stated".
- **Base path.** `B = https://community.pega.com/sites/pdn.pega.com/files/`. Example: `B + help_v72/rule-/rule-service-/rule-service-rest/service.htm`.

---

## 1. Service REST (Rule-Service-REST)

Category Integration-Services. [doc: help_v72 .../rule-service-rest/main.htm]

### 1.1 Create form (8.2) [doc: B+help_v82/rule-/rule-service-/rule-service-rest/new.htm]

| Field | Req | Behaviour |
|---|---|---|
| Service package name | Yes | Name of a Data-Admin-ServicePackage instance. It becomes the first key part. |
| Service name | Yes | Label for the rule. |
| Service version | Yes | Implementation version of the rule. The URI Template list depends on package name and version. |
| URI Template | Yes | Pick an existing template. **Build URI** creates or edits one. The first component must be a literal. |
| Identifier | No | Auto-populated Java identifier. |

- For an asynchronous service, also create a Data-Admin-RequestProcessor-Service instance whose key is the package name. [doc]
- Pre-8.1 rules use a Resource Path (a URL suffix) instead of a URI template. [doc]

### 1.2 URL format [doc: help_v72 and help_v82 .../rule-service-rest/related.htm]

- Pattern: `http://server:port/contextroot/PRRestService/<packageName>/<className>/<methodName>`. Example: `/prweb/PRRestService/SampleREST/Phonebook/AddContact`. [doc, 7.2 text]
- 8.2 text: `/PRRestService/<package>/<class>/<URItemplate>`. Rules created in 8.1 or later cannot be invoked with partial resource URIs. [doc]
- Pre-8.1 Resource Path can be static (`/PRODUCT/NAME`) or dynamic (`/PRODUCT/{ID}`). Braces map to clipboard properties. [doc]
- **`/prweb/api/<version>`:** the Service REST help pages do not mention it, and the 8.2 page says it does not discuss API versioning. [doc, by absence]
  - In search snippets only, `/prweb/api/` appears as the Pega-provided Pega API and OAuth token-deny-list path. [unverified]
  - Treat `/prweb/api/v1` as the platform Pega API, not Service REST rules. [unverified]
  - The package-level "service version" is the only documented version concept for Service REST.

### 1.3 Service tab

Pages: help_v72 `.../rule-service-rest/service.htm` (7.2) and help_v82 same path (8.2). [doc]

| Section / field | Details |
|---|---|
| Primary Page: Page Class | Required. Becomes the Applies To of the activity. |
| Primary Page: Data Transform | Optional. Must be in the Page Class. Applied right after the page is created. |
| Primary Page: Page Name | Required. No spaces or special characters. **Default MyServicePage** (7.2). |
| Resource Properties (8.2): Service endpoint URL | Complete URL of the endpoint. |
| Resource Properties (8.2): URI template or Resource Path | Template from the Create page. Called Resource Path before 8.1. |
| Resource Properties (8.2): URI path parameters | Auto-populated from the template. Fields: Name, Description, Map To, Map To Key. A parameter can be a literal or a variable. |
| Map To | `Clipboard`, or Rule-Utility-Function choices from a MapTo library. |
| Map To Key | The property name if Clipboard. Otherwise a result property or blank. |
| Processing Options: End requestor when done | Applies only when the package Processing Mode is Stateful. Ignored for stateless. |
| Processing Options: Method is read-only | Leave cleared normally. If selected, invocations are not counted as service invocations for licensing. |
| Processing Options: Enable service SLA with fallback activity | Shown only for asynchronous modes. Needs a fallback activity on the Methods tab. If none is set, the default response is sent. |
| SLA: Maximum duration for service activity (ms) | **Default 500.** |
| SLA: Maximum consecutive violations | **Default 3.** |
| SLA: Retry interval (seconds) | **Default 10.** |
| Processing Options: Lightweight clipboard mode | Faster. Does not support data-page references, linked or referenced properties, limited declarative support, or change tracking. It does support hierarchy, Java objects, subscripts and serialization. |
| Execution Mode (8.2) | `Execute synchronously`; `Execute synchronously (queue on error)`; `Execute asynchronously (queue for execution)`. Default not stated. |
| Execution Mode: queue on error | On a processing error the request is queued in a Data-Admin-RequestProcessor-Service instance and a Queue Item ID is returned. An agent or admin can reprocess it. |
| Execution Mode: asynchronous | Queues the request and returns a Queue Item ID. Runs under the service's authorization profile. |
| Request Processor | Required for asynchronous mode or a `Queue When` condition. It lists only processors for the same package. |
| Service Monitoring (gear) | Select service monitoring; Capture clipboard state. Effective only when the DSS `service/EnableGlobalMonitoring` is `Deferred` and the package is set to "As defined on service rule". |
| Integration Viewer | Link, available after save. |

The 7.2 Execution Mode offers only sync and async. [doc]

### 1.4 Methods tab [doc: help_v72 and help_v82 .../rule-service-rest/methods.htm]

**Sections.** Methods: GET, POST, PUT, **PATCH** and DELETE. PATCH appears in 8.2. The 7.2 page has no PATCH.

| Method | Method settings | Request tab sections | Response tab |
|---|---|---|---|
| GET | Service Activity; Fallback activity; Page Class/Page Name; Params | HEADERS, QUERY STRING | Full |
| POST | same | HEADERS, QUERY STRING, MESSAGE DATA | Full |
| PUT | same | HEADERS, QUERY STRING, MESSAGE DATA | Full |
| PATCH | same | HEADERS, QUERY STRING, MESSAGE DATA | Full |
| DELETE | same | HEADERS, QUERY STRING | Full |

- **Method settings.**
  - Service Activity is chosen with the SmartPrompt. Page Class is the Applies To of the activity.
  - Page Name is the primary page. If blank, an unnamed page is passed.
  - The Params button sets constant parameters. Incoming request values override them.

**Request tab fields**

| Section | Fields |
|---|---|
| HEADERS and QUERY STRING | Name, Description, Map To (`Clipboard` or a MapTo function), Map To Key. |
| MESSAGE DATA Map To (POST, PUT, PATCH) | `Clipboard`, `XML ParseRule`, `JSON`, `Delimited ParseRule`, `Structured ParseRule`, `HTML PostData`, or a custom MapTo function. |
| MESSAGE DATA Map To Key | Clipboard: property name. XML ParseRule: "Namespace ElementName" separated by a space. JSON: Page or Page List property. Delimited: Namespace and Record Type. Structured: Record Type. HTML PostData: blank, and pairs go to the parameter page. |
| MESSAGE DATA: Use fast processing | Shown when JSON is selected. Requires matching property names and tree structure. Scalar arrays map to page lists. Page groups, value groups and Java objects are not supported. |

**Response tab**

- **Default status codes when nothing is configured.** 200 success, 500 processing error, 400 authentication problem.

| Condition | Behaviour |
|---|---|
| Default | Sent when there are no errors. Place it last. Set Status Code here to change the 200. |
| When | Evaluates the when rule named in When Name. If true, returns this response. If all are false, Default is returned. |
| Queue When | If true, the request is queued and the queue item ID is returned. Needs a Request Processor. |
| Mapping Error | Incoming data cannot be mapped. If not configured, **HTTP 500**. |
| Security Error | Client authentication failed. If not configured, **HTTP 401**. |
| Service Error | If not configured, a standard error message is returned. |

- **Per-condition fields.**
  - When Name is optional, but required for When and Queue When. It is the second key part, and the Applies To is the activity's class.
  - Content Type: `text/plain`, `text/html`, `text/xml`, `application/xml`, `application/json`.
  - Status Code is optional.
- **Header Fields.**
  - The platform sets Server, Cache-Control, Content-Type, Content-Length and Date by default.
  - If the package is Stateful, it also sets a Set-Cookie `PegaRULES...` containing the requestor ID.
  - Added headers have Name, Description, Map From (Clipboard, Constant, or a MapFrom function) and Map From Key. Constants go in double quotes. Header data type is String.
- **Message Data (response).** Map From: Clipboard, Constant, JSON, XML Stream, HTML Stream, HTML Frame, or a custom function. Fast processing is also available for JSON. Use `Param.pxQueueItemID` for queued or asynchronous responses. XML/HTML Stream key is `StreamName` or `PageName.StreamName`.
- **Best practice (doc).** Configure error conditions so administrators are notified.

### 1.5 Behaviours from the related page [doc: .../rule-service-rest/related.htm]

- **Authentication.**
  - Credentials are an Operator ID and password, sent in an HTTP header or as URL parameters `UserIdentifier` and `Password`. The password is base64-encoded.
  - The calling application supplies these only when the service runs as an authenticated user.
- **Stateful sessions.** The response carries Set-Cookie `PegaRULES=<requestorId>`, and the client must send it back.
  - A response may have only one Set-Cookie. If the Response tab maps Set-Cookie, the platform stops creating the PegaRULES cookie. The rules must concatenate all cookies, including `PegaRULES=<pxRequestor.pzRequestorId>`.
- **OpenAPI tab (8.2).** Pre-generated YAML. Add models for each return code and for the request body.
- **Monitoring.** Performance statistics go to SERVICES-PAL, and the Tracer can trace the service.

### 1.6 Service Package (Data-Admin-ServicePackage), Context tab

Pages: B+help_v731 and help_v81 `data-/data-admin-/data-admin-servicepackage/context.htm`, plus `main.htm`. [doc]

| Field | Values and behaviour |
|---|---|
| Processing Mode | `Stateless` or `Stateful`. Default not stated in the 7.3/8.1 pages. A search snippet says Stateful is the default in the 6.2 docs. [unverified] |
| Service access group | Text, required. Used for rule resolution to find the service rule. |
| Requires authentication | Check box. It enables Authentication type. |
| Authentication type | `Basic authentication`, `OAuth 2.0` (REST only), `Custom authentication`. |
| Basic: Require TLS/SSL for REST services in this package | Over plain HTTP, the call returns **403** with a warning. |
| Custom authentication | Select a Data-Admin-AuthService instance (LDAP, SAML 2.0). Applies to SOAP, HTTP, SAP and REST. HTTP services may alternatively use the headers UserIdentifier and Password. |
| Suppress - Show HTML? | Skips Show-HTML steps in service activities. |
| Pooling: Maximum Idle Requestors | -1 means unlimited. Surplus requestors are deleted. |
| Pooling: Maximum Active Requestors | Keep at 1 even when pooling is disabled. -1 means unlimited. |
| Pooling: Maximum Wait (seconds) | -1 means never wait, so a new requestor is created. Otherwise the request fails if none is returned in time. |

- **Methods section.**
  - Refresh methods and Service type.
  - Service monitoring gear (REST only).
  - Clear invocation history and a per-rule invocation history grid (REST only).
  - Test Endpoint dialog for URI template variables.
- **Deployment section.** Used for WSDL, EJB, Java, portlet and so on (see section 2). [doc]

---

## 2. Service SOAP (Rule-Service-SOAP)

Pages: B+help_v72/rule-/rule-service-/rule-service-soap/{service,request,response,faults,xmlpage,advanced,related}.htm and help_v82 `.../new.htm`. [doc]

### 2.1 Create form [doc]

- **Customer Package Name:** an existing Data-Admin-ServicePackage instance.
- **Customer Class Name:** a valid Java identifier. It is an external grouping name.
- **Identifier (method):** a valid Java identifier.
- Class and method names are external. Re-pointing the activity leaves the WSDL unchanged.

### 2.2 Service tab [doc]

| Field | Values and behaviour |
|---|---|
| Primary Page: Page Class, Data Transform, Page Name | Same as REST. Page Name default **MyServicePage**. |
| Service Activity: Activity Name; Params | Params sets constants. Inbound values override them. |
| Style and Use | `Document/literal` (preferred for XML-literal mapping). `RPC/literal` (preferred for simple parameters). `RPC/encoded` (not WS-I, deprecated, kept for backward compatibility). |
| Enable MTOM? | **Selected by default.** Applies W3C MTOM to binary data. |
| End requestor when done? | Only for Stateful. Ignored for Stateless. |
| Method is read-only | As in REST. |
| Execution Mode | `Execute synchronously`, `Execute synchronously (one-way operation)` (returns only the HTTP code), `Execute asynchronously (queue for execution)` (returns a Queue Item ID), `One-way operation (queue for execution)` (HTTP code only). Default not stated. |
| Request Processor | Required for asynchronous modes or a Queue When fault. |
| Integration Viewer | Available after save. |

### 2.3 Request tab [doc]

- **Specify custom SOAP action URI** and **SOAP action URI.** The custom URI overrides the generated one. A blank SOAP action means the server assumes the HTTP Request-URI.
- **Service key resolution.** When SOAPAction is empty or does not match the WSDL pattern, package and class come from the endpoint URL path. The method name comes from the first child element of the SOAP body.
  - For document/literal, the first body child may not match the method. Fix it with Save As so the method equals the root element name, or append `package/class/method` to the endpoint path.
- **Request Headers:** Data Type (`string` or `XML Literal`), Name, Description, Map To, Map To Key. For XML Literal, Map To is XML ParseRule.
- **Request Parameters:**
  - Fields: Data Type, Name, Description, Map To, Map To Key.
  - Data Type: a supported XSD subset, plus `XML Page` and `XML Literal`.
    - `XML Page` gives document-literal style. Its schema comes from the XML Page tab, and its only Map To is Clipboard.
    - `XML Literal` maps literal XML.
  - Map To: Clipboard, Requestor ID (for stateful clients without cookies), Username and Password (when the client has no HTTP Basic), XML ParseRule, Delimited ParseRule, Structured ParseRule, HTML PostData, or MapTo functions.
  - Map To Key: XML ParseRule takes "Namespace ElementName" separated by a space. A namespace-only key works only for legacy pre-5.2 rules with a DOM parser and validation off.

### 2.4 Response tab [doc]

- **Character encoding.**
  - **Default UTF-8.** If the request has a Content-Type, the response uses the same encoding.
  - The `PRSOAPServlet` init parameter `CharacterEncoding` overrides it globally.
- **Response Headers:** Data Type, Name, Description, Map To, Map From Key.
- **Response Parameters:**
  - Fields: Data Type (including XML Page and XML Literal), Name, Description, Map From, Map From Key.
  - Map From: Clipboard, Constant, XML Stream, HTML Stream, HTML Frame, or MapFrom functions.
  - XML Stream requirements: its Applies To equals the primary page class, the Stream Name equals the Map From Key, and the XML Type key equals `MapFrom`.
  - Use `Param.pxQueueItemID` for the queue item ID in asynchronous services.

### 2.5 Faults tab [doc]

- A SOAP fault is for fatal errors. It is returned with **HTTP 500**. Use a response parameter for non-fatal status.
- **Condition:**
  - `When`: evaluates the When Key rule. If true, the fault is returned. If all are false, normal output is returned.
  - `Queue When`: queues the request and returns a Pega-specific fault with the queue item ID in the detail. Reason text can be customised with a Constant. Needs a Request Processor.
  - `Mapping Error`, `Security Error`, `Service Error`: return the configured data. If no entry exists, a standard exception is returned.
- **When Key:** required for When and Queue When.
- **Map From:**
  - `Clipboard`, `XML Stream` and `HTML Stream` are available only with a When condition.
  - `Constant`, `HTML Frame` and `RequestorID` are also available. For RequestorID the Map From Key is blank.
- **Map From Key** and **Fault Detail Key.** Fault Detail Key is the XML Stream name for the fault detail, and is available only when Map From is XML Stream.

### 2.6 XML Page and Advanced tabs [doc]

- **XML Page tab:** schema definition rows.
  - Fields: Page Name, Class Name, Data Transform. The Data Transform's Target column names the mapped properties, and the Source column is ignored.
  - Properties in the transform but absent from the message are ignored.
  - Using it makes the generated WSDL include complex-type schemas and sets document-literal style.
- **Advanced tab, Web Service Security:** **Enable WS Security** (option) and **Security Profile** (selects a Data-Admin-Security-WSSecurityProfile instance). Defaults are not stated.

### 2.7 WS-Security profile [doc, partial]

- The profile is referenced on the Advanced tab of Service SOAP, Connect SOAP and Connect dotNet. Once enabled, every SOAP message on the connection is secured.
- Tabs: Out Flow, In Flow, Keystore.
- The In Flow tab starts empty. You add the types Encrypt, Signature, Timestamp and Username.
- **Not read:** the per-type settings, including username-token validation behaviour. A search snippet says the Username type has a "User name" field. [unverified]
- A search snippet says Pega docs suggest app-server facilities (EJB/Java services) when WS-Security authentication is required. [unverified]
- A community thread reports that WS-Addressing may also be needed. [unverified]

### 2.8 Runtime and WSDL [doc: .../rule-service-soap/related.htm and Service Package Deployment]

- **WSDL generation.**
  - Open the Service Package instance, Deployment section, and choose Deployment type `WSDL` or `WSDL for WebLogic`. Set Service class if you want to limit the output.
  - **Specify custom target namespace** and **Target namespace URI** are available. The default namespace is `urn:PegaRULES:SOAP.<servicepackage>:<serviceclass>`.
  - The WSDL link appears under Deployment Results. The generated WSDL omits `nillable` attributes.
- **Servlet.** Requests go to `PRSOAPServlet`. Package, class and method identify the rule.
- **Stateful.** When Processing Mode is Stateful, the servlet uses token passing and cookies.
- **Attachments.** Binary attachments are supported (MTOM).
- **Debugging.** The Tracer, TCPMon, or INFO logging on `com.pega.pegarules.web.PRSOAPServlet`.
- **Sample.** A sample is in the Pega-LP-Integration RuleSet.
- **Package authentication.** The package-level settings from section 1.6 apply to SOAP. That covers Basic and Custom/LDAP or SAML. OAuth 2.0 is REST only.

---

## 3. Service Email (Rule-Service-Email), Email Listener, Email Account

### 3.1 Service Email rule

Pages: B+help_v72 and help_v82 `rule-/rule-service-/rule-service-email/{main,new,service,request,response,related}.htm`, and help_v719 `.../response.htm`. [doc]

**Create form:**
- **Customer Package Name:** a Data-Admin-ServicePackage instance.
- **Customer Class Name:** letters and digits only, starting with a letter.
- **Identifier (method name):** starts with a letter, then letters, digits and hyphens. Legacy rules may have blank package or class.

**Service tab:**
- **Primary Page:** Page Class, Data Transform (optional) and Page Name (default MyServicePage).
- **Service Activity:** Activity Name and Params. Request fields whose Map To Key starts with `param.` override the Params.
- **Processing Options:** Method (read-only) and Integration Viewer.
- **No Execution Mode and no Request Processor on this form.** These are not in the page.

**Request tab:**
- **Message Header:**
  - Field name: `To`, `CC`, `From`, `Subject`, `Date`, `Thread-Topic`.
  - The tab also has Description, Map to and Map to key.
  - Map to: Clipboard, XML ParseRule, Delimited ParseRule, Structured Parserule, HTML PostData, or a MapTo function.
- **Delivery Status Notification (DSN) Data.**
  - Field name: Reporting-MTA, Action, Status, Original-text-plain, Original-text-html, Original-to, Original-from, Original-subject, Original-sentdate.
  - The listener must have Process Delivery Status Notifications selected.
- **Message Data:**
  - Description, Map to, Map to Key.
  - **Handle HTML content:** `As HTML attachment`, `Inline - prefer text`, `Inline - prefer HTML`.
- **Message ID.** There is no Message ID field in the Request tab list. [doc, by absence]
- **Standard clipboard mapping (More about).**
  - `Work-.pyInboundEmail` (class Embed-Services-InboundEmailInfo) has pyTo, pyCC, pyFrom, pySubject, pyBody and Date.
  - The DSN properties are pyAction, pyOriginalFrom, pyOriginalSentDate, pyOriginalSubject, pyOriginalTextHTML, pyOriginalTextPlain, pyOriginalTo, pyReportingMTA and pyStatus.
- **Attachments** are placed on `pyAttachmentPage` (class Data-ServiceMessage). Services built with the Email Wizard save them as work attachments automatically.

**Response tab:**
- Several rows. The first matching condition wins, evaluated in list order.
- **Condition:**
  - `Default`: place it last.
  - `When`: uses When Name.
  - `Mapping Error`, `Security Error`, `Service Error`: if absent, a standard error message is returned.
  - There is no Queue When on the Email response.
- **Message Type:** `None` (sends no response) or `Text`.
- **Header Fields:** Name is `From` or `Subject`, plus Description, Map From and Map From Key. Standard HTML rule `EmailHeader` is for the subject.
- **Message Data:** Description, Map From, Map From Key. `EmailResponse` is the thank-you message with the work item ID.
- **Map From:** Clipboard, Constant, XML Stream, HTML Stream, HTML Frame, or a MapFrom function.
- **Reply path.** The response is sent through the listener. Later flow email goes through the outbound email account.
- **Email conversations.** Threading uses `EmailDefault.Work-.CreateEmailFlow` and `Work-.ProcessInboundEmail`. Email approvals use `pyCreateAndManageWorkFromEmail` and the `pyProcessEmailRequest` agent.
- **Virus scan hook.** `Data-WorkAttach-File.CallVirusCheck` can be overridden.
- **Restart rule.** Any change to the Service, Request or Response tab takes effect only after the listener is restarted from Admin Studio. [doc: help_v82 listener related page]

### 3.2 Email Listener (Data-Admin-Connect-EmailListener)

Pages: B+help_v82 `data-/data-admin-/data-admin-connect-/data-admin-connect-emaillistener/{new,propertiestab,process,related}.htm`, and help_v72 `propertiestab.htm` and `process.htm`. [doc]

**Create form.** Listener name: begins with a letter, then letters, numbers, ampersands and hyphens. It is usually created with the Email Wizard.

**Properties tab (8.2).**

| Field | Meaning and values |
|---|---|
| Block startup / Blocked (7.2 label "Blocked") | Disables the listener. It does not start with the platform and cannot be started from Admin Studio. When cleared, it starts with the platform. |
| Startup option | `Run on all nodes`, `Node based startup` (Node ID list), `Host based startup` (Host name plus Node count), `NodeClassification based startup` (Node type). The 7.2 page has no NodeClassification option. |
| Reset startup | Clears Log-Connect-AssignedNodes. |
| Email account | Required. A Data-EmailAccount rule. Labelled "Account name" in 7.2. |
| Service package | First key part of the Service Email rule. For SOAP, the Customer Package Name. |
| Service class | Second key part. For SOAP, the Customer Class Name. |
| Service method | Third key part, for Text/XML. Blank for SOAP. |
| Folder name | Typically `INBOX`. |
| Latency period | Rest seconds between checks. This is the polling pause. A search snippet says 30 s is a tuning example. [unverified] There is **no field called "polling interval"**. |
| Maximum number of messages | Per run before a rest. **Minimum 1.** A tuning snippet warns that values above 10 add lag. [unverified] |
| Maximum processing time | Seconds before a forced rest. **Minimum 1.** |
| Concurrent threads | Threads per server node, created at listener start. |
| Message format | `Text`, `XML`, `SOAP`. SOAP goes to Service SOAP rules. Text and XML go to Service Email rules. |
| Send email as | From address for replies when there are multiple To addresses. It overrides the email-server setting and supports Global Resource Settings syntax. **Default property `pyReplyAsEmail`.** |
| Keep messages on server (IMAP) | Check box, IMAP only. |
| Forward unprocessed emails and Forwarding email address | Failed mail is forwarded to an admin as an attachment. This covers messages over the size limit or messages that cannot be decrypted. The address is required if forwarding is on. |
| Requestor user ID and Password | Operator ID used to run the service. Required if the package requires authentication. |
| Remote logging: Remote host and Port | Port **default 8887**. |

- **Delete and move processed mail.** The Properties tab has no delete or move-to-folder field. Only "Keep messages on server (IMAP)" is documented. [doc, by absence] Behaviour for POP3 deletion is not stated. [unverified]
- **Process tab (8.2).**
  - Maximum Email Size (KB): optional. It overrides the DSS `prconfig/services/emailMaxSize/default` and skips larger messages. Default not stated. The related page says the DSS value -1 means no limit.
  - Process Delivery Status Notifications (DSNs): when cleared, DSN messages do not invoke the service.
  - Data Options: **No attachments**, **Embed data for inline images into HTML** (base64), **Save original email (in EML format)**.
  - Defaults for these Process-tab check boxes are not stated.
- **How the listener selects the rule.** It uses the Service package, Service class and Service method fields on the Properties tab as the key of the Rule-Service-Email rule (package, class, method), within the Service access group for that package.
  - The listener (via Requestor user ID or the package access group) resolves the rule.
  - The create page and listener pages do not spell out the matching logic. [doc, by absence]
  - A Text/XML listener is bound to exactly one method.
- **Startup.** Listeners start at node startup only if `prconfig/initServices/initEmail/default` is true. It defaults to true. [doc]

**Email DSS table [doc: help_v72 .../rule-service-email/related.htm]**

| DSS | Meaning |
|---|---|
| `Services/EmailMaxSize` | Max message size in KB. -1 means unlimited. |
| `Services/EmailSuppressUnknownContentError` | Suppresses unknown content-type errors. |
| `Services/EmailSuppressMailAPILogging` | Suppresses mail API debug messages. |
| `email/timeout` | SMTP connection timeout. |
| `email/fetchsize` | IMAP partial-fetch size. **Default 16 KB.** |
| `email/partialfetch` | **Default true.** |
| `email/blockResponse` | Blocks all responses when true. |
| `email/enableTextAttachmentInEmailBody` | Allows text attachments in the body. |
| `prconfig/initServices/initEmail/default` | **Default true.** Per-node enable/disable. |

### 3.3 Email Account (Data-EmailAccount), help_v71 [doc]

- **Sender (SMTP):** Full Name, From, Host (SMTP), Port (**default 25**), User ID (falls back to From), Password, Reply To, Use SSL?, Keystore Instance, Certificate Alias, Test Connectivity.
- **Receiver:** Host, Port (**default 143** in the 7.1 text), Protocol (`IMAP` or `POP3`), User ID, Password, Use SSL, Test Connectivity.
- **Optional.** Select Email Provider fills Host, Port and Protocol.
- **Ports** (8.1 snippet): IMAP 143 or 993 (SSL), POP3 110 or 995 (SSL), and a Use SSL/TLS check box. [unverified]
- **Error handling.** If the listener fails, the 7.1.8 release notes describe a backoff of 5, 30, 60 and 90 s before reset. [unverified]

---

## 4. What a Spring Boot facade migration must preserve

### 4.1 Service REST
1. **Routing.**
   - Each (package, class, URI-template or method) becomes one route. Preserve the literal-first URI templates, the `{var}` path parameters and their Map To destinations, and the per-package service version.
   - Preserve the legacy `/PRRestService/<package>/<class>/<method>` URL if existing clients use it.
   - `/prweb/api/<version>` is Pega's own API, not Service REST. Do not conflate them.
2. **Methods.** GET, POST, PUT, PATCH, DELETE each map to a distinct activity. Message Data exists for POST/PUT/PATCH only. Fixed Params are overridden by inbound values.
3. **Request mapping.**
   - Headers, query string and path parameters map to properties or parameters.
   - Body types are JSON, XML via parse rule, delimited, structured and HTML form posts. Form posts go to the parameter page, not the primary page.
   - Data transform normalisation applies after the page is created.
4. **Response and errors.**
   - Defaults: 200 / 500 / 400.
   - Mapping Error returns 500, Security Error returns 401, Service Error returns a standard message.
   - Ordered conditions run first match wins, with Default last.
   - Per-condition Content Type and Status Code.
   - Custom headers, and Set-Cookie/PegaRULES handling if sessions are used.
   - Queue When and asynchronous modes return `pxQueueItemID`.
5. **Execution mode.** Synchronous, queue on error (8.x), asynchronous queue, and the Service Request Processor for reprocessing. Preserve SLA fallback (500 ms, 3 violations, 10 s retry) if used.
6. **Package security.**
   - Basic with operator ID and password, optionally base64 via the `UserIdentifier` and `Password` parameters, OAuth 2.0, custom (LDAP/SAML). Require TLS (403 over HTTP).
   - The service access group governs rule resolution and the effective identity.
   - Stateless pooled versus stateful sessions, with pool limits (idle, active, wait) mapped to thread or pool settings.
7. **Other.** Operations like OpenAPI docs, invocation history, and monitoring (including the clipboard capture option).

### 4.2 Service SOAP
1. **Contract.** Package/class/method names and the generated WSDL (namespace `urn:PegaRULES:SOAP.<pkg>:<class>`, or a custom target namespace), with operation style (document/literal, RPC/literal, legacy RPC/encoded). Preserve the missing-`nillable` behaviour. The WSDL must stay stable.
2. **Operation resolution.** SOAPAction and custom URI. Fallback key resolution from the endpoint path and the first body-child element name.
3. **Mapping.** Request and response header and parameter mappings, XML Page and XML Literal types, XML Page schema (data-transform Target properties), and MTOM (on by default).
4. **Faults.**
   - A SOAP fault carries HTTP 500.
   - Mapping, Security and Service fault conditions, When and Queue When conditions with Map From options, and the Fault Detail.
   - One-way and queued operations return only an HTTP code or a queue ID.
5. **Encoding.** UTF-8 default, mirroring the request's encoding.
6. **Security.**
   - WS-Security profile: Username token, Timestamp, Signature, Encrypt, Keystore. The exact validation semantics of the Username token must be checked on a live system.
   - Authentication from the package, and credentials via Username/Password Map To parameters for clients without HTTP Basic.
   - Requestor ID via a parameter for stateful clients without cookies.

### 4.3 Service Email
1. **Listener to rule binding.** One listener binds to one (package, class, method). Message formats: Text, XML or SOAP. SOAP routes to Service SOAP.
2. **Polling and throughput.** Folder name (INBOX), Latency period (seconds), Maximum number of messages per run (minimum 1), Maximum processing time (minimum 1 s), Concurrent threads per node, Startup option (all nodes, node, host, node type) and Blocked. Preserve single-consumer semantics per node.
3. **Message handling.** Keep messages on server (IMAP). The delete or move behaviour is undocumented and must be confirmed. Size limit (Maximum Email Size, KB, and DSS `Services/EmailMaxSize`). Forward unprocessed mail to the admin address. The DSN toggle. Attachment options (No attachments, inline image embedding, save original EML) and `pyAttachmentPage`.
4. **Request mapping.** From, To, CC, Subject, Date, Thread-Topic, body with the HTML handling modes, and DSN fields. Message-ID is not offered. Conversation threading by header identifier tied to the work item.
5. **Response and errors.**
   - Ordered conditions: Default, When, Mapping Error, Security Error, Service Error.
   - Message Type None or Text.
   - From and Subject headers, and the body. Reply From comes from Send email as or the To address.
   - The standard error message when no error condition is configured.
6. **Account and runtime.** Email Account (SMTP and IMAP/POP3 host, port, protocol, SSL, credentials, keystore for signing). Operator context from the listener's Requestor user ID. The restart-to-apply-changes behaviour. The initEmail startup switch.
7. **Behaviours to confirm on a live Pega system.** Error and backoff behaviour on a mail-server failure, the default state of the Process tab check boxes, and what happens to mail after processing for POP3 versus IMAP.
