# Pega Service-Email, Email Listener and Email Account (as exported and as documented)

Tags: [export] read from a real archive; [doc] stated by a Pega help page (v7.3.1 unless noted, community.pega.com help); [unverified] not confirmed.

## Contents
1. The parts and how a message flows
2. Service-Email rule: stored fields
3. Request tab
4. Response tab
5. Email Listener and Email Account
6. Not stated by the pages read

## 1. The parts and how a message flows
An **Email Listener** (`Data-Admin-Connect-EmailListener`) reads an Email Account's mailbox and routes each message to a **Service-Email** rule named by its
service package, class and method. [doc] The service activity runs with the message mapped to the clipboard; the Response tab then builds the reply, sent
"through the email listener". [doc] The rule's key is package + class + method; the listener names the same three. [export: `pyServicePackage`, `pyServiceClass`, `pyMethod`]

## 2. Service-Email rule: stored fields [export]
`pyCusPackage`, `pyCusClass`, `pyCusMethod` (key parts), `pyServiceActivity` (+ `pyServiceActivityParams`: constant parameters, `pyTempPlaceHolder` is empty),
`pyPrimaryPageClass`, `pyPrimaryPageName`, `pyExecutionMode` (`sync`), `pyIsCreateWork`, `pyOverrideSubject`, `pyRequestHeaders`, `pyRequestParameters`,
`pyRequestProperties`, `pyResponseConditions`. Service tab [doc]: Page Class, Data Transform, Page Name, Activity Name, Params.

## 3. Request tab
- Message Header rows [doc]: To, CC, From, Subject, Date, Thread-Topic, each with Map to and Map to key. [export] The accelerator's mapping: To -> `.pyInboundEmail.pyTo`,
  CC -> `.pyInboundEmail.pyCC`, Subject -> `.pyInboundEmail.pySubject`, sender display name -> `.pyInboundEmail.pyFromDisplayName`, From -> a property of the work class.
- Message Data (body) [doc]: Map to Clipboard (or a parse rule), and **Handle HTML content**: As HTML attachment / Inline - prefer text / Inline - prefer HTML.
  [export] stored as `pyProcessingTextHTML: inline`; the mapping of stored values to the labels is [unverified].
- Attachments [doc]: the listener builds a page `pyAttachmentPage` (class Data-ServiceMessage) with `pyAttachNames` / `pyAttachValues`; Data Options of the listener:
  No attachments, Embed data for inline images into HTML, Save original email (EML).
- Delivery Status Notification data: Reporting-MTA, Action, Status, Original-* fields; only if the listener selects Process DSNs. Not generated.
- Custom headers and Message-ID are not described on the pages read.

## 4. Response tab
- Conditions in order, the first that matches wins [doc]: Default, When, Mapping Error, Security Error, Service Error. Message type: None or Text. [doc]
- Header rows (Subject) and message data take Map From: Clipboard, Constant, XML Stream, HTML Stream, HTML Frame. [doc]
- [export] Two `when` conditions (condition keys = names of when rules, for example `svcOutputStatusIsSuccess`) whose Subject comes from the HTML Stream rule `EmailHeader`
  and body from `EmailResponse` / `EmailErrorResponse`, then a default with message type none.
- The HTML Stream rules and when rules are not in a RAP export: the reply text and the when logic must be supplied. Standard rules `EmailHeader` / `EmailResponse` exist in Pega. [doc]
- How the reply is addressed is not stated. [unverified]

## 5. Email Listener and Email Account
- Listener properties [doc, `propertiestab`]: Email Account, Service package / class / method, Folder name (typically INBOX), Latency period (seconds of rest between
  checks), Maximum number of messages, Maximum processing time (seconds), Concurrent threads, Message format (Text / XML / SOAP), Keep messages on server (IMAP only),
  Forward unprocessed emails, Startup option and nodes, Requestor login. [export] `pyFolderName`, `pyLatency`, `pyMaxMessage`, `pyMaxProcessingTime`, `pyConcurrentThreads`,
  `pyKeepMessagesOnServer`, `pyBlocked`, `pyStartupOption`, `pyEmailListenerLoginID`, `pyProcessDSN`, `pySSLProtocolVersion`.
- Process tab [doc]: Maximum Email Size (KB) and Process Delivery Status Notifications.
- Email Account (`Data-EmailAccount`) [export]: address, provider, send (SMTP host, port, user), receive (protocol imap, host, port, user, ssl). The password is never exported.
- Dynamic System Settings named on the pages [doc]: Services/EmailMaxSize, email/timeout, email/fetchsize, email/blockResponse (all responses blocked).

## 6. Not stated by the pages read
What happens to a message after processing (deleted, marked read, moved); how the reply is addressed; what a failed message does; custom headers; Message-ID; the Faults of a
Service-Email rule. The generator makes explicit, configurable choices for these (see SKILL.md) and reports them.
