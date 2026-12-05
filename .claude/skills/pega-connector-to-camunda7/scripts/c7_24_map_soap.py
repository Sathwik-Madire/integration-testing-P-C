"""c7_24_map_soap.py - Rule-Connect-SOAP -> Camunda 7.24 Connect SOAP HTTP connector (soap-http-connector).

Pega field                       -> soap-http-connector
  endpoint URL                      url
  SOAP version 1.1 / 1.2            headers Content-Type text/xml / application/soap+xml (charset UTF-8)
  SOAP action                       headers SOAPAction (1.1) or the action parameter of Content-Type (1.2)
  pyResponseTimeout (ms)            request-config connection-timeout + response-timeout; throw-http-error=TRUE
  request XML                       payload (unresolved: copy the envelope; JUEL ${var} for values)
  response                          output <name>Response = ${response}, <name>Status = ${statusCode}
  WS-Security                       unresolved (the connector has no WS-Security support)
The reference archive holds no Connect-SOAP rule: the Pega property names are candidates.
"""
from c7_24_map_common import Value, camel, first, juel_ref, juel_text, request_config_script, short_name, timeout_seconds


def map_soap(ctx, c, match):
    P, s, name = c["properties"], c["summary"], short_name(c)
    svc = s.get("service_name") or name
    it, t = ctx.new_item(ctx.pega_ref(c), "soap", match, svc, name)
    it["notes"].append("Connect-SOAP property names are unverified (no SOAP connector in the reference archive): "
                       "check every field against the rule form.")
    f, url = first(P, "pyEndpointURL", "pyServiceEndpoint", "pyResourcePath", "pyURL")
    if url:
        t.inp("url", juel_text(url))
        ctx.field(it, f, url, "url", url, "copied")
    else:
        ctx.unresolved(it, t, "service endpoint URL")
    f, ver = first(P, "pySOAPVersion", "pySoapVersion")
    v12 = bool(ver and "1.2" in str(ver))
    fa, act = first(P, "pySOAPAction", "pySoapAction")
    ctype = "application/soap+xml; charset=UTF-8" + ('; action="%s"' % act if act and v12 else "") if v12 \
        else "text/xml; charset=UTF-8"
    entries = [("Content-Type", Value.text(juel_text(ctype)))]
    if act and not v12:
        entries.append((ctx.info("soap")["soap_action_header"], Value.text(juel_text(act))))
    t.inp("headers", Value.map(entries))
    ctx.field(it, "%s / %s" % (f or "SOAP version (default 1.1)", fa or "no SOAP action"), {"version": ver, "action": act},
              "headers", Value.map(entries), "SOAP 1.2 -> application/soap+xml, else text/xml + SOAPAction")
    ctx.unresolved(it, t, "SOAP envelope: copy the request XML (Pega request mapping / XML stream) into the payload "
                          "input, with ${variable} for values")
    if str(s.get("use_authentication")).lower() == "true" or s.get("auth_profile"):
        ctx.unresolved(it, t, "WS-Security: the soap-http-connector has none; sign/add the security header in the "
                              "payload or use a JavaDelegate / external task")
    t.inp("request-config", Value.script(request_config_script(timeout_seconds(s.get("timeout_ms")))))
    t.out(camel(svc) + "Response", juel_ref("response"))
    t.out(camel(svc) + "Status", juel_ref("statusCode"))
    ctx.error_handling(it, s)
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
