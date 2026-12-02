"""c7_24_map_rest.py - Rule-Connect-REST / Rule-Connect-HTTP -> Camunda 7.24 Connect HTTP connector (http-connector).

One asynchronous service task per HTTP method. Connector inputs (c7_24-connector-catalog.json): url, method,
headers, payload, request-config. Outputs: statusCode, response, headers.

Pega field                                  -> http-connector
  HTTP method (data page, else mapping pages)  method
  pyResourcePath                               url: literal, or Groovy when it has {param} placeholders (values
                                               percent-encoded) or query parameters (URL-encoded query string)
  <METHOD>RequestHeaders constant / clipboard  headers: camunda:map | Groovy map when a value is dynamic or secret
  authentication profile (basic/bearer/apikey) Authorization / API-key header from environment variables (Groovy)
  <METHOD>RequestDataList (JSON body)          payload: Groovy, JSON of process variable <service>Request;
                                               Content-Type application/json unless Pega set one
  pyResponseTimeout (ms)                       request-config connection-timeout + response-timeout (Timeout objects)
  pyFollowRedirects                            request-config redirects-enabled
  (always)                                     request-config throw-http-error=TRUE: 4xx/5xx become an error (incident)
  <METHOD>ResponseDataList                     output <service>Response = ${response}, <service>Status = ${statusCode}
  pyHandlerFlow                                camunda:asyncBefore + failedJobRetryTimeCycle R3/PT30S
OAuth 2.0 client credentials: the http-connector has no OAuth support -> unresolved (token request needed).
"""
import re

from c7_24_map_common import (GROOVY_ENV, Value, camel, env_name, first, groovy_str, groovy_var, ident, juel_ref,
                          juel_text, pega_ref, request_config_script, short_name, timeout_seconds)

AUTH_PROFILE_TYPE = [(r"oauth", "oauth2"), (r"basic", "basic"), (r"bearer|jwt", "bearer"), (r"api.?key", "apiKey"),
                     (r"ntlm|kerberos|aws|saml", None)]


def map_rest(ctx, c, match):
    s = c["summary"]
    name = short_name(c)
    svc = s.get("service_name") or name
    declared = ctx.declared_methods(c)
    methods = declared or s.get("methods_configured") or [None]
    for m in methods:
        it, t = ctx.new_item(ctx.pega_ref(c), "http", match, ("%s %s" % (svc, m or "")).strip(), "%s_%s" % (name, m or "call"))
        if c["class"] == "RULE-CONNECT-HTTP":
            it["notes"].append("Connect-HTTP may send XML/text: set Content-Type and build the payload as a string.")
        if m:
            t.inp("method", m)
            ctx.field(it, "HTTP method (%s)" % ("data page" if declared else "inferred from mapping pages"), m, "method", m, "copied")
        else:
            ctx.unresolved(it, t, "HTTP method not found in the connector or any data page that calls it")
        md = (s.get("method_details") or {}).get(m or "", {})
        _url(ctx, it, t, s.get("url"), md.get("query") or [])
        headers = [(r["name"], r) for r in md.get("headers") or []] or \
                  [(k, {"name": k, "from": "Constant", "key": v}) for k, v in (s.get("request_headers") or {}).items()]
        auth_header = _auth(ctx, it, t, s, name)
        has_body = m in ("POST", "PUT", "PATCH")
        _headers(ctx, it, t, headers, auth_header, has_body)
        if has_body:
            var = camel(svc) + "Request"
            ctx.need(it, var, "json")
            script = ("def b = execution.getVariable(%s)\n"
                      "if (b == null) throw new IllegalStateException('process variable %s (request body) is not set')\n"
                      "(b instanceof CharSequence || b.getClass().name.startsWith('org.camunda.spin')) ? b.toString() "
                      ": groovy.json.JsonOutput.toJson(b)" % (groovy_str(var), var))
            t.inp("payload", Value.script(script))
            ctx.field(it, "request body", md.get("body"), "payload", Value.script(script), "process variable -> JSON text")
            dts = ctx.data_transforms(c, "request_data_transform")
            it["notes"].append("Build process variable %s (JSON string, Map or Spin JSON)%s." % (
                var, (" by re-implementing the Pega request data transform %s" % ", ".join(dts)) if dts else ""))
        sec = timeout_seconds(s.get("timeout_ms"))
        fr = str(s.get("follow_redirects")).lower()
        cfg = request_config_script(sec, {"true": True, "false": False}.get(fr))
        t.inp("request-config", Value.script(cfg))
        ctx.field(it, "pyResponseTimeout (ms) / pyFollowRedirects", {"timeout_ms": s.get("timeout_ms"), "follow_redirects": s.get("follow_redirects")},
                  "request-config", Value.script(cfg), "Timeout objects (HttpClient 5) + throw-http-error=TRUE")
        if str(s.get("use_proxy")).lower() == "true":
            ctx.unresolved(it, t, "Pega uses an HTTP proxy: configure it on the engine JVM (http(s).proxyHost) or as request-config 'proxy'")
        t.out(camel(svc) + "Response", juel_ref("response"))
        t.out(camel(svc) + "Status", juel_ref("statusCode"))
        ctx.field(it, "response mapping", md.get("response"), camel(svc) + "Response / " + camel(svc) + "Status",
                  "${response} / ${statusCode}", "response body (text) and status -> process variables")
        dts = ctx.data_transforms(c, "response_data_transform")
        if dts:
            it["notes"].append("Re-implement the Pega response data transform %s on %sResponse (JSON text; parse it "
                               "with Spin S(...) or a script)." % (", ".join(dts), camel(svc)))
        ctx.error_handling(it, s)
        if str(s.get("execution_mode", "")).lower() not in ("", "sync"):
            it["notes"].append("Pega execution mode %r: the task already runs asynchronously (asyncBefore)." % s.get("execution_mode"))
        it["invoked_by"] = ctx.invoked_by(c)
        ctx.finish(it, t)


def _url(ctx, it, t, url, query):
    if not url:
        ctx.unresolved(it, t, "endpoint URL not in the rule")
        return
    if url.startswith("=") or "${" in url or "%[" in url:
        ctx.unresolved(it, t, "endpoint %r is a Pega Global Resource Setting: resolve it per environment" % url)
        return
    params = re.findall(r"\{([A-Za-z_][A-Za-z0-9_]*)\}", url)
    parts = re.split(r"\{[A-Za-z_][A-Za-z0-9_]*\}", url)
    if not query and not params:
        t.inp("url", juel_text(url))
        ctx.field(it, "pyResourcePath", url, "url", url, "copied")
    else:
        # JUEL cannot URL-encode, so placeholders and query parameters are built in Groovy: path values are
        # percent-encoded as one segment (space -> %20, / -> %2F); a missing path variable fails the task.
        base = " + ".join(x for i, p in enumerate(parts)
                          for x in ([groovy_str(p)] if p else []) + (["seg(%s)" % groovy_str(params[i])]
                                                                       if i < len(params) else []))
        q = ", ".join("%s: %s" % (groovy_str(r["name"]), groovy_str(r["key"]) if r.get("from") == "Constant"
                                  else groovy_var(ident(r["name"]))) for r in query)
        script = ("def enc = { v -> URLEncoder.encode(String.valueOf(v), 'UTF-8') }\n"
                  "def seg = { String n -> def v = execution.getVariable(n); "
                  "if (v == null) throw new IllegalStateException('process variable ' + n + ' (URL path) is not set'); "
                  "enc(v).replace('+', '%%20') }\n"
                  "def q = [%s].findAll { k, v -> v != null }.collect { k, v -> enc(k) + '=' + enc(v) }.join('&')\n"
                  "def base = %s\n"
                  "q ? base + (base.contains('?') ? '&' : '?') + q : base" % (q or ":", base))
        t.inp("url", Value.script(script))
        ctx.field(it, "pyResourcePath" + (" + query parameters" if query else ""), {"url": url, "query": query}, "url",
                  Value.script(script), "path values percent-encoded; query string URL-encoded (null values left out)")
        refs = [ident(r["name"]) for r in query if r.get("from") != "Constant"]
        for r in refs:
            ctx.need(it, r)
        if refs:
            it["notes"].append("Provide process variables %s before this task (Pega filled them from the clipboard)."
                               % ", ".join(refs))
    for p in params:
        ctx.need(it, p)
    if params:
        it["notes"].append("Provide process variables %s for the URL path." % ", ".join(params))


def _auth(ctx, it, t, s, name):
    """(header name, Groovy expression) for the credential header, None when no authentication."""
    profile = s.get("auth_profile")
    if str(s.get("use_authentication")).lower() != "true" and not profile:
        return None
    prof = ctx.auth_profiles.get(str(profile).upper()) if profile else None
    ptype = first(prof["properties"], "pyAuthenticationType", "pyAuthType", "pyType", "pyAuthenticationScheme")[1] if prof else None
    kind = None
    for rx, val in AUTH_PROFILE_TYPE:
        if ptype and re.search(rx, str(ptype), re.I):
            kind = val or "unsupported"
            break
    key = env_name(profile or name)
    if kind in (None, "unsupported"):
        why = ("authentication profile %r is not in the archive" % profile if not prof else
               "authentication profile %r has type %r, which the http-connector cannot do" % (profile, ptype))
        ctx.unresolved(it, t, "%s: add the credential header (basic | bearer | API key) to headers by hand" % why)
        it["env"].append("%s_* (depends on the profile type)" % key)
        return None
    if kind == "oauth2":
        ctx.unresolved(it, t, "OAuth 2.0 profile %r: the Camunda 7 http-connector has no OAuth support; add a token "
                              "request (http-connector to the token endpoint) before this task and pass the token" % profile)
        it["env"] += [key + "_CLIENT_ID", key + "_CLIENT_SECRET", key + "_TOKEN_URL"]
        return None
    if kind == "basic":
        it["env"] += [key + "_USERNAME", key + "_PASSWORD"]
        expr = "'Basic ' + (env(%s) + ':' + env(%s)).getBytes('UTF-8').encodeBase64().toString()" % (
            groovy_str(key + "_USERNAME"), groovy_str(key + "_PASSWORD"))
        hdr = "Authorization"
    elif kind == "bearer":
        it["env"].append(key + "_TOKEN")
        expr, hdr = "'Bearer ' + env(%s)" % groovy_str(key + "_TOKEN"), "Authorization"
    else:
        it["env"].append(key + "_API_KEY")
        ctx.unresolved(it, t, "API key header name for profile %r (header X-API-Key used as placeholder)" % profile)
        expr, hdr = "env(%s)" % groovy_str(key + "_API_KEY"), "X-API-Key"
    ctx.field(it, "auth profile %s type" % profile, ptype, "headers." + hdr, expr, "credential from environment variables")
    return hdr, expr


def _headers(ctx, it, t, rows, auth, has_body):
    entries, dynamic = [], bool(auth)
    for nm, r in rows:
        if r.get("from") == "Constant":
            entries.append((nm, "const", r["key"]))
        else:
            var = (pega_ref(r["key"]) or camel(nm)).split(".")[-1]
            entries.append((nm, "var", var))
            dynamic = True
            it["notes"].append("Header %s came from %s in Pega; provide process variable %s." % (nm, r["key"], var))
            ctx.need(it, var)
    if has_body and not any(n.lower() == "content-type" for n, _, _ in entries):
        entries.append(("Content-Type", "const", "application/json"))
    if not entries and not auth:
        return
    if not dynamic:
        val = Value.map([(n, Value.text(juel_text(v))) for n, _, v in entries])
    else:
        body = ", ".join("%s: %s" % (groovy_str(n), groovy_str(v) if k == "const" else "String.valueOf(%s)" % groovy_var(v, False))
                         for n, k, v in entries)
        if auth:
            body += (", " if body else "") + "%s: (%s)" % (groovy_str(auth[0]), auth[1])
        val = Value.script(GROOVY_ENV + "\n" + "def h = [%s]\nh.collectEntries { k, v -> [(k): v.toString()] }" % body)
    t.inp("headers", val)
    ctx.field(it, "request headers", [n for n, _, _ in entries], "headers", val,
              "camunda:map of constants" if not dynamic else "Groovy map (dynamic values / credentials)")
