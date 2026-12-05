# Pega Service-REST rule model (as exported in a RAP)

Tags: [export] read from a real Service-REST rule in an exported archive; [doc] stated by docs.pega.com; [unverified] not confirmed.

## Contents
1. Endpoint
2. Rule fields and where the spec takes them from
3. Response conditions
4. Service package
5. What a RAP does not contain

## 1. Endpoint
- Form in current Pega: `/prweb/api/<service package>/<version>/<resource path>` ([doc] REST/JSON channel pages show `/prweb/api/EDA/v2/Events`;
  [export] the rule stores `pyEndpointURL` = `https://<host>/prweb/api/HSBC/01/casestatuscount`).
- The rule's "service class" (`pyCusClass`) is the API version (`01`) in this form, the package is `pyCusPackage`.
- The older form `/prweb/PRRestService/<package>/<class>/<method>` still appears in some applications. [doc] Check the rule's `pyEndpointURL`.
- The resource path (`pyResourcePath`) is a URI template: `{name}` segments are variables, others literal. [export, `pyURISegmentType` Literal / Variable]

## 2. Rule fields and where the spec takes them from
| Spec field | Stored property [export] |
|---|---|
| methods present | keys of `pyRESTMethods` (POST, PATCH, GET, DELETE, PUT: a rule keeps a page for every method, enabled or not) |
| method enabled, activity | `py<METHOD>ServiceActivity` (empty for unused methods) |
| activity input parameters | `pyServiceActivityParams` (`pyTempPlaceHolder` is an empty placeholder) |
| path parameters | `pyResourcePathParams` / `pyRESTMethods.<M>.pyRequestResourcePathParameters`: `pyParameterName`, `pyDataType`, `pyMapToKey` |
| query parameters | `py<METHOD>RequestQueryString`: name, type, `pyMapTo` + `pyMapToKey` (the clipboard property, for example `.pyStatusWork`) |
| request headers | `py<METHOD>RequestHeaders` |
| body parameters | `py<METHOD>RequestParameters` (a row with only `pyMappingMethod` is an empty row and is skipped) |
| response | `py<METHOD>ResponseConditions` |
| activity class | `pyRESTMethods.<M>.pyServicePrimaryPageClass`, `pyPrimaryPageClass` |
| execution mode | `pyExecutionMode` (`sync`) |
| SLA | `py<METHOD>`'s `pyEnableServiceSLA` |

Parameter names may contain spaces ("Work Status"). A parameter's data type is `pyDataType` (String, Integer, Decimal, Date, DateTime, Boolean ...).
Whether a parameter is required is not stored in the rows seen; the spec carries `required: null` and the controller makes it optional.

## 3. Response conditions
`Embed-ResponseCondition` rows: `pyConditionType` (`default`, ...), `pyHTTPStatusCode`, `pyResponseType` (content type),
`pyResponseHeaders`, `pyResponseParameters` (`pyMapFrom`, `pyMapFromKey`, optionally `pyParameterName`), `pySingleResponseParameter`
(the whole body from one property). [export] In the real rule `pyParameterName` of the response parameter was empty: the JSON name is then
derived from the last segment of the Map-From key (`Param.casecount` -> `casecount`) and reported as derived. [unverified] that Pega uses the same name.
Docs: Pega's Service REST response/fault handling pages were not reachable; the default status for mapping, security and service errors is [unverified].
Pega Service-Email documents conditions Default, When, Mapping Error, Security Error, Service Error (v7.3.1): REST rules are believed to follow the same scheme.

## 4. Service package (`Data-Admin-ServicePackage`)
`pyAuthenticationType` (Basic seen), `pyRequiresAuthentication`, `pyAccessGroup`, `pyProcessingMode` (stateless), pool sizes, `pyUseSSL`.
- [doc] The access group is used to find the service rules and sets the ruleset list available to the caller; the REST/JSON channel docs recommend
  requiring authentication so the security context is set.
- [doc] HTTP Basic for inbound service packages is deprecated since Platform 26; OAuth 2.0 client credentials is the recommended replacement.
- The package maps to Spring Security (see `springboot-camunda89.md`), the access group to who may call (Camunda authorizations of the worker, not of the caller).

## 5. What a RAP does not contain
- The service activity's steps and data transforms: application logic, to be written.
- Error responses of the service (mapping, security, service errors) unless a rule defines them.
- Caller credentials, the consumers' real requests and responses (ask the user for samples).
