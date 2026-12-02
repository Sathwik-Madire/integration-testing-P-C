"""connector_map_rest.py - Rule-Connect-REST / Rule-Connect-HTTP -> Camunda 8 REST connector.

Template io.camunda.connectors.HttpJson.v2, job type io.camunda:http-json:1. One task per HTTP method.

Pega field                                   -> REST connector input / header
  HTTP method (data page pyRESTMethod, else    method
   the methods whose mapping pages are filled)
  pyResourcePath (with {param} placeholders)   url (FEEL string concatenation for placeholders)
  <METHOD>RequestHeaders  (Constant/clipboard) headers          ={"Name": "const", "Other": variable}
  <METHOD>RequestParameters / QueryString      queryParameters  ={"name": variable}
  <METHOD>RequestDataList (JSON body)          body             =<service>Request  (built from the request data transform)
  <METHOD>ResponseDataList                     resultExpression ={<service>Response: response.body, <service>Status: response.status}
  pyResponseTimeout (ms)                       connectionTimeoutInSeconds, readTimeoutInSeconds (rounded up)
  pyFollowRedirects                            followRedirects (only where the template has it: 8.10+)
  pyAuthenticationProfile (+ profile type)     authentication.type + secrets
  pyHandlerFlow                                retries / retryBackoff (+ note on error boundary)
"""
import re

from connector_map_common import camel, feel_str, first, ident, pega_ref_to_feel, secret, secret_name, short_name, \
    timeout_seconds

AUTH_PROFILE_TYPE = [  # (regex on the Pega profile type, REST connector authentication.type; None = no equivalent)
    (r"oauth", "oauth-client-credentials-flow"), (r"basic", "basic"), (r"bearer|jwt", "bearer"),
    (r"api.?key", "apiKey"), (r"ntlm|kerberos|aws|saml", None)]
AUTH_SECRETS = {"basic": [("authentication.username", "USERNAME"), ("authentication.password", "PASSWORD")],
                "bearer": [("authentication.token", "TOKEN")],
                "apiKey": [("authentication.name", None), ("authentication.value", "API_KEY")],
                "oauth-client-credentials-flow": [("authentication.oauthTokenEndpoint", "TOKEN_URL"),
                                                  ("authentication.clientId", "CLIENT_ID"),
                                                  ("authentication.clientSecret", "CLIENT_SECRET")]}


def map_rest(ctx, c, match):
    s = c["summary"]
    name = short_name(c)
    svc = s.get("service_name") or name
    declared = ctx.declared_methods(c)
    methods = declared or s.get("methods_configured") or [None]
    method_source = "data page" if declared else "inferred from mapping pages"
    for m in methods:
        it, t = ctx.new_item(ctx.pega_ref(c), "rest", match, ("%s %s" % (svc, m or "")).strip(), "%s_%s" % (name, m or "call"))
        if not it["camunda"]:
            ctx.finish(it, t)
            continue
        if c["class"] == "RULE-CONNECT-HTTP":
            _http_gaps(ctx, it, t, m)
        if m:
            t.inp("method", m)
            ctx.field(it, "HTTP method (%s)" % method_source, m, "method", m, "copied")
        else:
            ctx.unresolved(it, t, "HTTP method not found in the connector or any data page that calls it")
            t.open.add("method")  # no template default (GET): it would hide the gap
        _url(ctx, it, t, s.get("url"), s.get("base_url_setting"), s.get("url_path"))
        md = (s.get("method_details") or {}).get(m or "", {})
        _headers(ctx, it, t, md, None if md else s.get("request_headers"))
        _query(ctx, it, t, md)
        _body(ctx, it, t, md, m, svc, c)
        _auth(ctx, it, t, s, name)
        sec = timeout_seconds(s.get("timeout_ms"))
        if sec:
            for b in ("connectionTimeoutInSeconds", "readTimeoutInSeconds"):
                t.inp(b, sec)
                ctx.field(it, "pyResponseTimeout (ms)", s["timeout_ms"], b, sec, "milliseconds -> seconds (rounded up)")
        fr = str(s.get("follow_redirects")).lower()
        if fr in ("true", "false"):
            t.inp("followRedirects", fr)
            ctx.field(it, "pyFollowRedirects", s["follow_redirects"], "followRedirects", fr, "copied")
        if str(s.get("use_proxy")).lower() == "true":
            ctx.unresolved(it, t, "Pega uses an HTTP proxy: configure it on the connectors runtime (JVM proxy properties)")
        expr = "={%s: response.body, %s: response.status}" % (camel(svc) + "Response", camel(svc) + "Status")
        t.headers["resultExpression"] = expr
        resp = md.get("response") or []
        ctx.field(it, "response mapping " + ", ".join(r["key"] for r in resp) if resp else "response", resp,
                  "resultExpression", expr, "response body/status -> process variables")
        dts = ctx.data_transforms(c, "response_data_transform")
        if dts:
            it["notes"].append("Re-express the Pega response data transform %s as FEEL in resultExpression." % ", ".join(dts))
        if s.get("status_value_property"):
            it["notes"].append("Pega stored the HTTP status in %s / %s; Camunda has it in %sStatus, and errors become "
                               "incidents." % (s.get("status_value_property"), s.get("status_message_property"), camel(svc)))
        ctx.error_handling(it, t, s)
        if str(s.get("execution_mode", "")).lower() not in ("", "sync"):
            it["notes"].append("Pega execution mode %r: Zeebe jobs are already asynchronous to the caller; check whether "
                               "the caller waited for the result." % s.get("execution_mode"))
        it["invoked_by"] = ctx.invoked_by(c)
        ctx.finish(it, t)


def _http_gaps(ctx, it, t, m):
    """Connect-HTTP (Pega help: Service / Request / Response tabs) differs from Connect-REST: GET or POST only, the
    POST message data is mapped from Clipboard, Constant, an XML Stream or an HTML Stream rule, and the response
    message data is mapped to the clipboard or through a Parse XML / Parse Delimited / Parse Structured rule."""
    it["notes"].append("Connect-HTTP is deprecated since Pega 8.6 (Connect-REST replaces it). Its property names are "
                       "unverified: no Connect-HTTP rule was available in an exported archive.")
    if m and m not in ("GET", "POST"):
        ctx.unresolved(it, t, "Connect-HTTP supports only GET and POST, but method %r was found: check the rule" % m)
    if m in (None, "POST"):
        ctx.unresolved(it, t, "request message data: Pega maps it from Clipboard, Constant, an XML Stream or an HTML "
                              "Stream rule; rebuild that payload as a FEEL string and set the Content-Type header")
    ctx.unresolved(it, t, "response message data: if Pega maps it through a Parse XML / Delimited / Structured rule, "
                          "the REST connector only returns the raw body as a string (FEEL cannot parse XML): parse "
                          "it in a job worker")
    it["notes"].append("If the rule is 'Intended for: queuing', Pega did not wait for a response.")


def _url(ctx, it, t, url, setting=None, path=None):
    if not url and setting:
        # embedded URL whose base is a Pega application setting: the per-environment value becomes a connector
        # secret named after the setting, the resource path is appended
        sec = secret_name("PEGA_SETTING", setting)
        it["secrets"].append(sec)
        it["notes"].append("Base URL comes from Pega application setting %r: store each environment's value in "
                           "secret %s." % (setting, sec))
        ctx.field(it, "pyEmbeddedURL.pyBaseURLSetting", setting, "url (base)", "{{secrets.%s}}" % sec,
                  "application setting -> connector secret")
        url = "{{secrets.%s}}%s" % (sec, path or "")
    if not url:
        ctx.unresolved(it, t, "endpoint URL not in the rule")
        return
    if url.startswith("=") or "${" in url or "%[" in url:
        ctx.unresolved(it, t, "endpoint %r is a Pega Global Resource Setting: resolve it per environment" % url)
        return
    params = re.findall(r"\{([A-Za-z_][A-Za-z0-9_]*)\}", url)
    if not params:
        t.inp("url", url)
        ctx.field(it, "pyResourcePath", url, "url", url, "copied")
        return
    parts = re.split(r"\{[A-Za-z_][A-Za-z0-9_]*\}", url)
    pieces = []
    for i, p in enumerate(parts):
        if p:
            pieces.append(feel_str(p))
        if i < len(params):
            pieces.append("string(%s)" % params[i])
    expr = "=" + " + ".join(pieces)
    t.inp("url", expr)
    ctx.field(it, "pyResourcePath", url, "url", expr, "path parameters -> FEEL variables")
    it["notes"].append("Provide process variables %s for the URL path." % ", ".join(params))
    for p in params:
        ctx.need(it, p)


def _headers(ctx, it, t, md, fallback):
    rows = md.get("headers") or [{"name": k, "from": "Constant", "key": v} for k, v in (fallback or {}).items()]
    if not rows:
        return
    entries = []
    for r in rows:
        if r.get("from") == "Constant":
            entries.append("%s: %s" % (feel_str(r["name"]), feel_str(r["key"])))
        else:
            var = (pega_ref_to_feel(r["key"]) or camel(r["name"])).split(".")[-1]
            entries.append("%s: %s" % (feel_str(r["name"]), var))
            it["notes"].append("Header %s came from %s in Pega; provide process variable %s." % (r["name"], r["key"], var))
            ctx.need(it, var)
    expr = "={" + ", ".join(entries) + "}"
    t.inp("headers", expr)
    ctx.field(it, "request headers", rows, "headers", expr, "constants copied, references -> variables")


def _query(ctx, it, t, md):
    rows = md.get("query") or []
    if not rows:
        return
    entries = ["%s: %s" % (feel_str(r["name"]), feel_str(r["key"]) if r.get("from") == "Constant" else ident(r["name"]))
               for r in rows]
    expr = "={" + ", ".join(entries) + "}"
    t.inp("queryParameters", expr)
    ctx.field(it, "query parameters", rows, "queryParameters", expr,
              "constants copied; clipboard values -> process variables named after the parameter")
    refs = [ident(r["name"]) for r in rows if r.get("from") != "Constant"]
    for r in refs:
        ctx.need(it, r)
    if refs:
        it["notes"].append("Provide process variables %s before this task (Pega filled them from the clipboard)."
                           % ", ".join(refs))


def _body(ctx, it, t, md, m, svc, c):
    if m not in ("POST", "PUT", "PATCH"):
        return
    rows = md.get("body") or []
    var = camel(svc) + "Request"
    ctx.need(it, var, "json")
    t.inp("body", "=" + var)
    ctx.field(it, "request body " + ", ".join(r["key"] for r in rows) if rows else "request body", rows, "body",
              "=" + var, "Pega request JSON -> process variable")
    dts = ctx.data_transforms(c, "request_data_transform")
    it["notes"].append("Build process variable %s (the JSON body)%s." % (
        var, (" by re-expressing the Pega request data transform %s in FEEL" % ", ".join(dts)) if dts else ""))


def _auth(ctx, it, t, s, name):
    profile = s.get("auth_profile")
    if str(s.get("use_authentication")).lower() != "true" and not profile:
        t.inp("authentication.type", "noAuth")
        ctx.field(it, "pyUseAuthentication", s.get("use_authentication"), "authentication.type", "noAuth", "copied")
        return
    prof = ctx.auth_profiles.get(str(profile).upper()) if profile else None
    ptype = first(prof["properties"], "pyAuthenticationType", "pyAuthType", "pyType", "pyAuthenticationScheme")[1] \
        if prof else None
    c8 = None
    for rx, val in AUTH_PROFILE_TYPE:
        if ptype and re.search(rx, str(ptype), re.I):
            c8 = val or "unsupported"
            break
    key = secret_name(profile or name)
    if c8 in (None, "unsupported"):
        why = ("authentication profile %r is not in the archive" % profile if not prof else
               "authentication profile %r has type %r, which has no REST connector equivalent" % (profile, ptype))
        ctx.unresolved(it, t, "%s: set authentication.type (basic | bearer | apiKey | oauth-client-credentials-flow) "
                              "and its secrets by hand" % why)
        t.open.add("authentication.type")  # no template default (noAuth) here: it would hide the gap
        it["secrets"].append("%s_* (depends on the profile type)" % key)
        return
    t.inp("authentication.type", c8)
    ctx.field(it, "auth profile %s type" % profile, ptype, "authentication.type", c8, "profile type -> auth type")
    for binding, suffix in AUTH_SECRETS[c8]:
        if suffix:
            t.inp(binding, secret(key, suffix))
            it["secrets"].append(secret_name(key, suffix))
        else:
            ctx.unresolved(it, t, "API key header/parameter name for profile %r" % profile)
