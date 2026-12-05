"""c7_24_map_genai.py - Rule-Connect-GenerativeAI -> Camunda 7.24 http-connector call to the model provider's API.

Camunda 7 has no AI connector, so the closest one-to-one is an HTTP call to the provider's chat-completions API
(match: partial). Azure OpenAI and OpenAI are mapped; other providers become an external task
(c7_24_map_worker.py).

Pega field (pyGenAIConfig / pyGenAIDef)       -> http-connector
  provider azure                                 url  = env GENAI_AZUREOPENAI_ENDPOINT + /openai/v1/chat/completions
                                                 headers api-key = env GENAI_AZUREOPENAI_API_KEY
  provider openai                                url  = https://api.openai.com/v1/chat/completions
                                                 headers Authorization = Bearer env GENAI_OPENAI_API_KEY
  pyModelName / pyModelId                        payload.model (Azure: your deployment name -> unresolved)
  pyModelParameters temperature, topP, maxTokens payload.temperature, top_p, max_tokens
  pySystemPrompt (Pega default, not exported)    payload.messages[0] system prompt generated from the response fields
  pyUserPrompt                                   payload.messages[1] (property reference -> process variable)
  pyResponseFields + pyExpectedResponseEntity    payload.response_format json_schema (strict; Single -> object, List -> items[])
  response                                       outputs <service>Answer (JSON text) + one variable per field (Single)
Endpoint: Azure OpenAI v1 API (no api-version parameter); verify it on your resource.
"""
from c7_24_map_common import (GROOVY_ENV, Value, camel, env_name, groovy_str, groovy_var, ident, pega_ref,
                          request_config_script, short_name)

PARAMS = {"temperature": "temperature", "topP": "top_p", "top_p": "top_p", "maxTokens": "max_tokens",
          "max_tokens": "max_tokens"}


def groovy_value(v):
    """Python value -> Groovy literal (maps, lists, strings, numbers, booleans)."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, dict):
        return "[%s]" % (", ".join("%s: %s" % (groovy_str(k), groovy_value(x)) for k, x in v.items()) or ":")
    if isinstance(v, list):
        return "[%s]" % ", ".join(groovy_value(x) for x in v)
    return groovy_str(v)


def provider_of(ga, s):
    model_id = ga.get("model_id") or s.get("model_id") or ""
    return str(ga.get("provider") or s.get("provider") or model_id.split("/")[0]).lower(), model_id


def map_genai(ctx, c, match):
    s, name = c["summary"], short_name(c)
    ga = s.get("genai") or {}
    svc = s.get("service_name") or name
    prov, model_id = provider_of(ga, s)
    it, t = ctx.new_item(ctx.pega_ref(c), "http", match, "%s (GenAI)" % svc, name)
    model = ga.get("model_name") or (model_id.split("/")[-2] if model_id.count("/") >= 2 else model_id) or None
    key = env_name("GENAI", "AZUREOPENAI" if prov == "azure" else "OPENAI")
    if prov == "azure":
        url = Value.script(GROOVY_ENV + "\nenv(%s).replaceAll('/+$', '') + '/openai/v1/chat/completions'" % groovy_str(key + "_ENDPOINT"))
        auth = "'api-key': env(%s)" % groovy_str(key + "_API_KEY")
        it["env"] += [key + "_ENDPOINT", key + "_API_KEY"]
        it["unresolved"].append("Azure OpenAI deployment: Pega model %r ran on the Pega GenAI gateway; deploy it in your "
                                "own Azure OpenAI resource and put the deployment name in payload.model (now %r)" % (model_id, model))
        it["complete"] = False
        t.comments.append("TODO: " + it["unresolved"][-1])
    else:
        url = Value.text("https://api.openai.com/v1/chat/completions")
        auth = "'Authorization': 'Bearer ' + env(%s)" % groovy_str(key + "_API_KEY")
        it["env"].append(key + "_API_KEY")
    t.inp("url", url)
    t.inp("method", "POST")
    t.inp("headers", Value.script(GROOVY_ENV + "\n[%s, 'Content-Type': 'application/json']" % auth))
    ctx.field(it, "pyGenAIConfig.pyModelConfiguration.pyProvider", prov, "url / headers", url,
              "provider chat-completions endpoint, key from environment variables")

    fields = ga.get("response_fields") or []
    body = {"model": model} if model else {}
    if not model:
        ctx.unresolved(it, t, "model name not in the rule: set payload.model")
    for pname, value in sorted((ga.get("model_parameters") or s.get("model_parameters") or {}).items()):
        if pname in PARAMS and value not in (None, ""):
            try:
                body[PARAMS[pname]] = float(value) if "." in str(value) else int(value)
            except ValueError:
                it["notes"].append("Model parameter %s=%r is not a number: left out." % (pname, value))
        elif value not in (None, ""):
            it["notes"].append("Model parameter %s=%s has no chat-completions equivalent." % (pname, value))
    sysp = ga.get("system_prompt")
    if str(ga.get("customize_system_prompt", "false")).lower() == "true" and sysp:
        ctx.unresolved(it, t, "custom system prompt %r is a separate rule: copy its text into the system message" % sysp)
    system = ("You extract information for a business process. Answer only with a JSON object that has the fields: %s. "
              "Use null when a field is not present." % ", ".join(fields)) if fields else \
        "You are a helpful assistant for a business process."
    up = ga.get("user_prompt")
    user_expr = None
    if not up:
        ctx.unresolved(it, t, "user prompt not in the rule")
    else:
        ref = None if " " in up.strip() else pega_ref(up if up.startswith((".", "Param.")) else "." + up)
        if ref:
            ctx.need(it, ref)
            user_expr = "String.valueOf(prompt)"
            it["notes"].append("User prompt %r is a property reference: provide process variable %s with the prompt text."
                               % (up, ref))
        else:
            user_expr = groovy_str(up)
    single = str(ga.get("response_entity", "Single")).lower() != "list"
    if fields:
        obj = {"type": "object", "properties": {f: {"type": ["string", "null"]} for f in fields},
               "required": list(fields), "additionalProperties": False}
        schema = obj if single else {"type": "object", "properties": {"items": {"type": "array", "items": obj}},
                                     "required": ["items"], "additionalProperties": False}
        body["response_format"] = {"type": "json_schema", "json_schema": {"name": ident(svc), "strict": True, "schema": schema}}
    lines = []
    if user_expr == "String.valueOf(prompt)":
        lines += ["def prompt = %s" % groovy_var(ref, False),
                  "if (prompt == null) throw new IllegalStateException('process variable %s (user prompt) is not set')" % ref]
    msgs = "[[role: 'system', content: %s]%s]" % (groovy_str(system),
                                                   ", [role: 'user', content: %s]" % user_expr if user_expr else "")
    entries = ["messages: %s" % msgs] + ["%s: %s" % (groovy_str(k), groovy_value(v)) for k, v in body.items()]
    lines.append("def body = [%s]" % ", ".join(entries))
    lines.append("groovy.json.JsonOutput.toJson(body)")
    payload = Value.script("\n".join(lines))
    t.inp("payload", payload)
    ctx.field(it, "model, parameters, prompts, response fields", {"model": model_id, "fields": fields}, "payload", payload,
              "chat-completions request with strict JSON schema")
    t.inp("request-config", Value.script(request_config_script(None)))
    answer = camel(svc) + "Answer"
    parse = "new groovy.json.JsonSlurper().parseText(response).choices[0].message.content"
    t.out(answer, Value.script(parse))
    if fields and single:
        for f in fields:
            t.out(f, Value.script("def a = new groovy.json.JsonSlurper().parseText(%s)\na.%s == null ? null : String.valueOf(a.%s)"
                                  % (parse, ident(f), ident(f))))
        it["notes"].append("Each response field becomes a process variable (%s); the raw JSON answer is in %s."
                           % (", ".join(fields), answer))
    elif fields:
        it["notes"].append("List response: the JSON answer (object with items[]) is in %s; parse it where needed." % answer)
    it["notes"].append("Camunda 7 has no AI connector: this is a direct call to the provider's chat-completions API.")
    if str(ga.get("pii_masking")).lower() == "true":
        it["notes"].append("Pega PII masking was on: Camunda has no built-in equivalent; mask the data before the call.")
    ctx.error_handling(it, s)
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
