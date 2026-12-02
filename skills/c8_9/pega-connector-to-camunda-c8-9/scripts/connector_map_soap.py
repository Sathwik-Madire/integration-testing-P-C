"""connector_map_soap.py - Rule-Connect-SOAP -> Camunda 8 SOAP connector (template io.camunda:soap, job io.camunda:soap:1).

Pega field                              -> SOAP connector input
  endpoint URL                             serviceUrl
  SOAP version                             soapVersion.version (1.1 default, 1.2)
  SOAP action (1.1 only)                   soapVersion.soapAction
  pyResponseTimeout (ms)                   connectionTimeoutInSeconds
  request XML / mapping                    body.template + body.context  (unresolved: copy by hand)
  authentication (WS-Security)             authentication.authentication (unresolved unless none)
The reference archive holds no Connect-SOAP rule, so the Pega property names below are candidates: the item
says which one matched, and every value not found is reported as unresolved.
"""
from connector_map_common import camel, first, short_name, timeout_seconds


def map_soap(ctx, c, match):
    P, s, name = c["properties"], c["summary"], short_name(c)
    it, t = ctx.new_item(ctx.pega_ref(c), "soap", match, s.get("service_name") or name, name)
    if not it["camunda"]:
        return ctx.finish(it, t)
    it["notes"].append("Connect-SOAP property names are unverified (no SOAP connector in the reference archive): "
                       "check every field against the rule form.")
    f, url = first(P, "pyEndpointURL", "pyServiceEndpoint", "pyResourcePath", "pyURL")
    if url:
        t.inp("serviceUrl", url)
        ctx.field(it, f, url, "serviceUrl", url, "copied")
    else:
        ctx.unresolved(it, t, "service endpoint URL")
    f, ver = first(P, "pySOAPVersion", "pySoapVersion")
    v = "1.2" if ver and "1.2" in str(ver) else "1.1"
    t.inp("soapVersion.version", v)
    ctx.field(it, f or "(not set)", ver, "soapVersion.version", v, "copied" if ver else "default 1.1")
    f, act = first(P, "pySOAPAction", "pySoapAction")
    if act and v == "1.1":
        t.inp("soapVersion.soapAction", act)
        ctx.field(it, f, act, "soapVersion.soapAction", act, "copied")
    t.inp("header.type", "none")
    t.inp("body.type", "template")
    ctx.unresolved(it, t, "SOAP body: copy the request XML (Pega request mapping / XML stream) into body.template with "
                          "{{variable}} placeholders, and the variables into body.context")
    if str(s.get("use_authentication")).lower() == "true" or s.get("auth_profile"):
        ctx.unresolved(it, t, "WS-Security: set authentication.authentication (usernameToken | signature) and its secrets")
        t.open.add("authentication.authentication")
    else:
        t.inp("authentication.authentication", "none")
    sec = timeout_seconds(s.get("timeout_ms"))
    if sec:
        t.inp("connectionTimeoutInSeconds", sec)
        ctx.field(it, "pyResponseTimeout (ms)", s["timeout_ms"], "connectionTimeoutInSeconds", sec, "milliseconds -> seconds")
    t.headers["resultVariable"] = camel(name) + "Response"
    ctx.error_handling(it, t, s)
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
