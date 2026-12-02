"""connector_map_genai.py - Rule-Connect-GenerativeAI -> Camunda 8 AI Agent connector (task).

Template io.camunda.connectors.agenticai.aiagent.v1, job type io.camunda.agenticai:aiagent:1. The AI Agent
template is used rather than the Azure OpenAI / OpenAI "protocol" templates because its inputs are plain
bindings (the protocol templates compute url/body in hidden FEEL that changes between releases).

Pega field (pyGenAIConfig / pyGenAIDef)          -> AI Agent input
  pyModelConfiguration.pyProvider (azure, ...)      provider.type (azureOpenAi | openai | bedrock | google-vertex-ai | anthropic)
  pyModelConfiguration.pyModelName / pyModelId      provider.<p>.model.deploymentName / model.model
  pyModelParameters temperature, topP, maxTokens    provider.<p>.model.parameters.*
  pySystemPrompt (Pega default, not exported)       data.systemPrompt.prompt (generated from the response fields)
  pyUserPrompt                                      data.userPrompt.prompt (property reference -> process variable)
  pyResponseFields + pyExpectedResponseEntity       data.response.format.type=json + JSON schema (Single -> object, List -> items[])
  endpoint / API key                                {{secrets.GENAI_<PROVIDER>_*}} (Pega used its own GenAI gateway)
"""
from connector_map_common import feel_str, ident, pega_ref_to_feel, secret, secret_name, short_name

GENAI_PROVIDER = {"azure": "azureOpenAi", "openai": "openai", "aws": "bedrock", "bedrock": "bedrock",
                  "amazon": "bedrock", "google": "googleVertexAi", "vertex": "googleVertexAi", "gcp": "googleVertexAi",
                  "anthropic": "anthropic"}
PROVIDER_TYPE = {"azureOpenAi": "azureOpenAi", "openai": "openai", "bedrock": "bedrock",
                 "googleVertexAi": "google-vertex-ai", "anthropic": "anthropic"}
PARAMS = {"temperature": "temperature", "topP": "topP", "top_p": "topP", "topK": "topK", "top_k": "topK",
          "maxTokens": "maxTokens", "max_tokens": "maxTokens"}
MAX_TOKENS_NAME = {"openai": "maxCompletionTokens", "googleVertexAi": "maxOutputTokens"}


def map_genai(ctx, c, match):
    s, name = c["summary"], short_name(c)
    ga = s.get("genai") or {}
    svc = s.get("service_name") or name
    it, t = ctx.new_item(ctx.pega_ref(c), "ai_agent", match, "%s (GenAI)" % svc, name)
    if not it["camunda"]:
        return ctx.finish(it, t)
    model_id = ga.get("model_id") or s.get("model_id") or ""
    prov_raw = str(ga.get("provider") or s.get("provider") or model_id.split("/")[0]).lower()
    prov = GENAI_PROVIDER.get(prov_raw)
    if prov:
        _provider(ctx, it, t, prov, prov_raw, ga, model_id)
        _parameters(ctx, it, t, prov, ga.get("model_parameters") or s.get("model_parameters") or {})
    else:
        ctx.unresolved(it, t, "GenAI provider %r has no AI Agent provider: configure provider.type=openaiCompatible" % prov_raw)
        t.open.add("provider.type")
    fields = ga.get("response_fields") or []
    _prompts(ctx, it, t, ga, fields)
    _response(ctx, it, t, ga, fields, svc)
    t.inp("data.context", "=agent.context")
    t.inp("data.memory.storage.type", "in-process")
    t.inp("data.memory.contextWindowSize", "20")
    t.inp("data.limits.maxModelCalls", "10")
    t.headers["resultVariable"] = "agent"
    if fields:
        it["notes"].append("The answer is in process variable agent (agent.responseJson). Map the fields Pega wrote to the "
                           "case (%s) with an output mapping." % ", ".join(fields))
    if str(ga.get("pii_masking")).lower() == "true":
        it["notes"].append("Pega PII masking was on: Camunda has no built-in equivalent; mask the data before the call.")
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)


def _provider(ctx, it, t, prov, prov_raw, ga, model_id):
    t.inp("provider.type", PROVIDER_TYPE[prov])
    ctx.field(it, "pyModelConfiguration.pyProvider", prov_raw, "provider.type", PROVIDER_TYPE[prov], "provider name mapping")
    pk = secret_name("GENAI", prov)
    model = ga.get("model_name") or (model_id.split("/")[-2] if model_id.count("/") >= 2 else model_id) or None

    def sec(binding, suffix):
        t.inp(binding, secret(pk, suffix))
        it["secrets"].append(secret_name(pk, suffix))

    if prov == "azureOpenAi":
        sec("provider.azureOpenAi.endpoint", "ENDPOINT")
        t.inp("provider.azureOpenAi.authentication.type", "apiKey")
        sec("provider.azureOpenAi.authentication.apiKey", "API_KEY")
        t.inp("provider.azureOpenAi.model.deploymentName", model)
        ctx.field(it, "pyModelId / pyModelName", model_id, "provider.azureOpenAi.model.deploymentName", model,
                  "model name used as deployment name")
        it["unresolved"].append("Azure OpenAI deployment: Pega model %r ran on the Pega GenAI gateway; deploy that model "
                                "in your own Azure OpenAI resource and put its deployment name in deploymentName (now %r)"
                                % (model_id, model))
        it["complete"] = False
    elif prov == "openai":
        sec("provider.openai.authentication.apiKey", "API_KEY")
        t.inp("provider.openai.model.model", model)
        ctx.field(it, "pyModelId / pyModelName", model_id, "provider.openai.model.model", model, "copied")
    elif prov == "bedrock":
        sec("provider.bedrock.region", "REGION")
        t.inp("provider.bedrock.authentication.type", "credentials")
        sec("provider.bedrock.authentication.accessKey", "ACCESS_KEY")
        sec("provider.bedrock.authentication.secretKey", "SECRET_KEY")
        ctx.unresolved(it, t, "Bedrock model id for Pega model %r (provider.bedrock.model.model)" % model_id)
    elif prov == "googleVertexAi":
        sec("provider.googleVertexAi.projectId", "PROJECT_ID")
        sec("provider.googleVertexAi.region", "REGION")
        t.inp("provider.googleVertexAi.authentication.type", "serviceAccountCredentials")
        sec("provider.googleVertexAi.authentication.jsonKey", "JSON_KEY")
        t.inp("provider.googleVertexAi.model.model", model)
        ctx.field(it, "pyModelId / pyModelName", model_id, "provider.googleVertexAi.model.model", model, "copied")
    elif prov == "anthropic":
        sec("provider.anthropic.authentication.apiKey", "API_KEY")
        t.inp("provider.anthropic.model.model", model)
        ctx.field(it, "pyModelId / pyModelName", model_id, "provider.anthropic.model.model", model, "copied")


def _parameters(ctx, it, t, prov, params):
    for pname, value in sorted(params.items()):
        tail = PARAMS.get(pname)
        if tail is None or value in (None, ""):
            if value not in (None, ""):
                it["notes"].append("Model parameter %s=%s has no AI Agent input." % (pname, value))
            continue
        if tail == "maxTokens":
            tail = MAX_TOKENS_NAME.get(prov, tail)
        b = "provider.%s.model.parameters.%s" % (prov, tail)
        t.inp(b, "=" + str(value))
        ctx.field(it, "model parameter " + pname, value, b, "=" + str(value), "copied")


def _prompts(ctx, it, t, ga, fields):
    sysp = ga.get("system_prompt")
    if str(ga.get("customize_system_prompt", "false")).lower() == "true" and sysp:
        ctx.unresolved(it, t, "custom system prompt %r is a separate rule: copy its text into data.systemPrompt.prompt" % sysp)
    else:
        text = ("You extract information for a business process. Answer only with a JSON object that has the fields: "
                "%s. Use null when a field is not present." % ", ".join(fields)) if fields else \
            "You are a helpful assistant for a business process."
        t.inp("data.systemPrompt.prompt", text)
        ctx.field(it, "pyGenAIDef.pySystemPrompt", sysp, "data.systemPrompt.prompt", text,
                  "Pega default system prompt (not exported) -> generated from the response fields")
    up = ga.get("user_prompt")
    if not up:
        ctx.unresolved(it, t, "user prompt not in the rule")
        return
    ref = None if " " in up.strip() else pega_ref_to_feel(up if up.startswith((".", "Param.")) else "." + up)
    val = "=" + ref if ref else up
    t.inp("data.userPrompt.prompt", val)
    ctx.field(it, "pyGenAIDef.pyUserPrompt", up, "data.userPrompt.prompt", val,
              "property reference -> process variable" if ref else "copied")
    if ref:
        ctx.need(it, ref)
        it["notes"].append("User prompt %r is a property reference: provide process variable %s holding the prompt text "
                           "(or replace it with the literal prompt)." % (up, ref))


def _response(ctx, it, t, ga, fields, svc):
    if not fields:
        t.inp("data.response.format.type", "text")
        return
    props = ", ".join('%s: {"type": "string"}' % feel_str(f) for f in fields)
    obj = '{"type": "object", "properties": {%s}, "required": [%s]}' % (props, ", ".join(feel_str(f) for f in fields))
    if str(ga.get("response_entity", "Single")).lower() == "list":
        obj = '{"type": "object", "properties": {"items": {"type": "array", "items": %s}}, "required": ["items"]}' % obj
    t.inp("data.response.format.type", "json")
    t.inp("data.response.format.schema", "=" + obj)
    t.inp("data.response.format.schemaName", ident(svc))
    ctx.field(it, "pyResponseFields (%s)" % ga.get("response_entity"), fields, "data.response.format.schema", "=" + obj,
              "response fields -> JSON schema (all strings)")
    it["notes"].append("Field types are not in the Pega rule: the schema types every field as string; tighten it if needed.")
