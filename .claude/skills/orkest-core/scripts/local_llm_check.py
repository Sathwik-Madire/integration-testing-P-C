#!/usr/bin/env python3
"""Local model readiness check: can an OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, llama.cpp server) do what an agent needs?

It talks ONLY to the --base-url you give (loopback addresses only, unless you add --allow-remote), follows no redirects,
and sends fixed test text, never project data. It makes at most four requests: list models, one tiny chat, one
tool-calling request, and (for an Ollama-style server, best effort) one request for the model's details.

  python .claude/skills/orkest-core/scripts/local_llm_check.py --base-url http://localhost:11434/v1 --model <model name>
  python .claude/skills/orkest-core/scripts/local_llm_check.py --base-url http://gpu-host:8000/v1 --model <name> --allow-remote --api-key-env MY_LLM_KEY
  add --json for machine-readable output

The key (when the server wants one) is read from the environment variable whose NAME you pass; it is never a command line value and never printed.
Result per check: PASS, WARN or FAIL, in plain words. Exit code: 0 no FAIL, 1 at least one FAIL, 2 wrong usage.
A PASS means this one tiny request worked. It does not prove the model can drive a nine-stage build (docs/local-llms.md).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

LOOPBACK = {"localhost", "127.0.0.1", "::1"}
MIN_USEFUL_CONTEXT = 32768   # below this, almost no stage fits (python .claude/skills/orkest-core/scripts/token_budget.py --context <n>)
RECOMMENDED_CONTEXT = 65536
PASS, WARN, FAIL = "PASS", "WARN", "FAIL"

TOOL = {"type": "function", "function": {
    "name": "add_numbers", "description": "Add two integers and return the sum.",
    "parameters": {"type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}}, "required": ["a", "b"]}}}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # a redirect could leave the host the person chose
        return None


def host_allowed(base_url: str, allow_remote: bool) -> tuple[bool, str]:
    parts = urllib.parse.urlsplit(base_url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return False, "The address must start with http:// or https:// and name a host."
    if allow_remote or parts.hostname.lower() in LOOPBACK:
        return True, ""
    return False, ("%s is not this computer. To check a server on another machine add --allow-remote "
                   "(only the fixed test text is sent, no project data)." % parts.hostname)


class Client:
    def __init__(self, base_url: str, api_key: str = "", timeout: float = 60.0):
        self.base = base_url.rstrip("/")
        self.key = api_key
        self.timeout = timeout
        local = (urllib.parse.urlsplit(self.base).hostname or "").lower() in LOOPBACK
        # A proxy named in the environment must not receive what is meant for this computer.
        self.opener = urllib.request.build_opener(_NoRedirect, *([urllib.request.ProxyHandler({})] if local else []))

    def call(self, url: str, body: dict | None = None):
        """Returns (status, parsed JSON or None, error text). Never raises for HTTP or network errors."""
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method="POST" if body is not None else "GET")
        req.add_header("Accept", "application/json")
        if body is not None:
            req.add_header("Content-Type", "application/json")
        if self.key:
            req.add_header("Authorization", "Bearer " + self.key)
        try:
            with self.opener.open(req, timeout=self.timeout) as r:
                raw = r.read(4_000_000)
                status = r.status
        except urllib.error.HTTPError as e:
            return e.code, None, _short((e.read(2000) or b"").decode("utf-8", "replace"))
        except (urllib.error.URLError, OSError, ValueError) as e:
            return 0, None, _short(str(getattr(e, "reason", e)))
        try:
            return status, json.loads(raw), ""
        except ValueError:
            return status, None, "The server did not answer with JSON."


def _short(text: str) -> str:
    text = " ".join(text.split())
    return text[:200]


def _check(name: str, status: str, message: str, **extra) -> dict:
    return {"check": name, "status": status, "message": message, **extra}


def check_models(c: Client, model: str) -> tuple[dict, dict | None]:
    code, doc, err = c.call(c.base + "/models")
    if code == 0:
        return _check("reachable", FAIL, "Cannot reach the server: %s. Is it running, and is the address right (it normally ends in /v1)?" % err), None
    if code in (401, 403):
        return _check("reachable", FAIL, "The server answered but refused access (HTTP %d). It needs a key: pass --api-key-env with the NAME of the environment variable that holds it." % code), None
    if code != 200 or not isinstance(doc, dict):
        return _check("reachable", WARN, "The server answered HTTP %d for the model list (%s). Continuing with the chat test." % (code, err or "no details")), None
    entries = [m for m in doc.get("data", []) if isinstance(m, dict)]
    ids = [str(m.get("id")) for m in entries]
    mine = next((m for m in entries if m.get("id") == model), None)
    if model not in ids:
        return _check("reachable", WARN, "The server is reachable but does not list a model called %r. It lists: %s." % (model, ", ".join(ids[:10]) or "nothing"), models=ids), mine
    return _check("reachable", PASS, "The server is reachable and lists %r (%d model(s) in all)." % (model, len(ids)), models=ids), mine


def check_chat(c: Client, model: str) -> dict:
    body = {"model": model, "messages": [{"role": "user", "content": "Reply with the single word: ready"}], "max_tokens": 32, "temperature": 0}
    code, doc, err = c.call(c.base + "/chat/completions", body)
    if code != 200 or not isinstance(doc, dict):
        return _check("chat", FAIL, "The tiny chat request failed (HTTP %s): %s" % (code or "no answer", err or "no details"))
    try:
        msg = doc["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        return _check("chat", FAIL, "The server answered, but not in the OpenAI chat format (no choices[0].message).")
    text = (msg.get("content") or msg.get("reasoning_content") or msg.get("reasoning") or "").strip()
    if not text:
        return _check("chat", WARN, "The model answered with empty text. It may be spending the small token limit on hidden thinking; try again or check the model.")
    return _check("chat", PASS, "The model answered a tiny question.")


def check_tools(c: Client, model: str) -> dict:
    body = {"model": model, "temperature": 0, "max_tokens": 256, "tools": [TOOL], "tool_choice": "auto",
            "messages": [{"role": "user", "content": "Use the add_numbers tool to add 19 and 23. Call the tool; do not answer in text."}]}
    code, doc, err = c.call(c.base + "/chat/completions", body)
    if code in (400, 404, 422, 500):
        return _check("tool_calling", FAIL, "The server refused a request that offers tools (HTTP %d: %s). Agents cannot work without tool calling. "
                      "vLLM needs --enable-auto-tool-choice and a --tool-call-parser for the model family; Ollama needs a model that lists the tools capability." % (code, err or "no details"))
    if code != 200 or not isinstance(doc, dict):
        return _check("tool_calling", FAIL, "The tool-calling request failed (HTTP %s): %s" % (code or "no answer", err or "no details"))
    try:
        msg = doc["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        return _check("tool_calling", FAIL, "The server answered, but not in the OpenAI chat format.")
    calls = msg.get("tool_calls") or []
    if not calls:
        return _check("tool_calling", WARN, "The model answered in plain text instead of calling the tool. Agents need models that call tools reliably; "
                      "one miss is a warning, not proof, but a model that cannot do this will not drive a pipeline.")
    fn = (calls[0] or {}).get("function") or {}
    try:
        args = json.loads(fn.get("arguments") or "{}") if isinstance(fn.get("arguments"), str) else (fn.get("arguments") or {})
    except ValueError:
        return _check("tool_calling", WARN, "The model made a tool call, but its arguments were not valid JSON. Agents depend on valid arguments.")
    if fn.get("name") != "add_numbers" or not isinstance(args, dict) or not {"a", "b"} <= set(args):
        return _check("tool_calling", WARN, "The model made a tool call, but not the one asked for or with the wrong arguments.")
    return _check("tool_calling", PASS, "The model returned a well-formed tool call.")


def _context_from_entry(entry: dict | None) -> tuple[int | None, str]:
    """Context length when the model list itself states it (vLLM max_model_len; some servers context_length or meta.n_ctx_train)."""
    if not entry:
        return None, ""
    for key in ("max_model_len", "context_length", "context_window", "max_context_length"):
        if isinstance(entry.get(key), int):
            return entry[key], "the server states it (%s)" % key
    meta = entry.get("meta")
    if isinstance(meta, dict) and isinstance(meta.get("n_ctx_train"), int):
        return meta["n_ctx_train"], "the model's trained maximum (meta.n_ctx_train), not necessarily the size the server runs with"
    return None, ""


def check_context(c: Client, model: str, entry: dict | None) -> dict:
    n, how = _context_from_entry(entry)
    if n is None:  # Ollama-style details on the same host; best effort
        root = c.base[:-3] if c.base.endswith("/v1") else c.base
        code, doc, _ = c.call(root + "/api/show", {"model": model})
        if code == 200 and isinstance(doc, dict):
            info = doc.get("model_info")
            if isinstance(info, dict):
                for k, v in info.items():
                    if k.endswith(".context_length") and isinstance(v, int):
                        n, how = v, "the model's trained maximum (Ollama), NOT the window it runs with. Ollama's default window is smaller (OLLAMA_CONTEXT_LENGTH; check with: ollama ps)"
    if n is None:
        return _check("context", WARN, "The server does not state a context length. Check how it was started (vLLM --max-model-len, Ollama OLLAMA_CONTEXT_LENGTH, llama.cpp -c).")
    if n < MIN_USEFUL_CONTEXT:
        return _check("context", WARN, "Context %d tokens (%s). Too small for almost every stage; see python .claude/skills/orkest-core/scripts/token_budget.py --context %d." % (n, how, n), context_tokens=n)
    if n < RECOMMENDED_CONTEXT:
        return _check("context", WARN, "Context %d tokens (%s). Some stages fit; most need %d or more (python .claude/skills/orkest-core/scripts/token_budget.py --context %d)." % (n, how, RECOMMENDED_CONTEXT, n), context_tokens=n)
    return _check("context", PASS, "Context %d tokens (%s)." % (n, how), context_tokens=n)


def run(base_url: str, model: str, allow_remote: bool = False, api_key: str = "", timeout: float = 60.0) -> dict:
    ok, why = host_allowed(base_url, allow_remote)
    if not ok:
        return {"checks": [_check("address", FAIL, why)], "verdict": FAIL, "base_url": base_url, "model": model}
    c = Client(base_url, api_key, timeout)
    reach, entry = check_models(c, model)
    checks = [reach]
    if reach["status"] != FAIL:
        checks += [check_chat(c, model), check_tools(c, model), check_context(c, model, entry)]
    statuses = {x["status"] for x in checks}
    verdict = FAIL if FAIL in statuses else WARN if WARN in statuses else PASS
    return {"base_url": base_url, "model": model, "checks": checks, "verdict": verdict,
            "note": "Each check is one tiny request. A pass does not show the model can drive a gated multi-stage build."}


def render(rep: dict) -> str:
    words = {PASS: "PASS", WARN: "WARN", FAIL: "FAIL"}
    lines = ["Local model readiness: %s  model %s" % (rep["base_url"], rep["model"] or "(none given)"), ""]
    lines += ["%-4s %-13s %s" % (words[x["status"]], x["check"], x["message"]) for x in rep["checks"]]
    summary = {PASS: "Ready for a trial run.", WARN: "Usable for a trial, with the warnings above.", FAIL: "Not ready: fix the FAIL lines first."}[rep["verdict"]]
    lines += ["", summary + " " + rep.get("note", "")]
    return "\n".join(lines).rstrip()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base-url", required=True, help="OpenAI-compatible address, usually ending in /v1")
    ap.add_argument("--model", required=True, help="the model name exactly as the server lists it")
    ap.add_argument("--allow-remote", action="store_true", help="allow a server that is not on this computer")
    ap.add_argument("--api-key-env", default="", help="NAME of the environment variable that holds the key (the key itself is never an argument)")
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    key = ""
    if a.api_key_env:
        key = os.environ.get(a.api_key_env, "")
        if not key:
            print("The environment variable %s is empty or not set." % a.api_key_env, file=sys.stderr)
            return 2
    rep = run(a.base_url, a.model, a.allow_remote, key, a.timeout)
    print(json.dumps(rep, indent=1) if a.json else render(rep))
    return 1 if rep["verdict"] == FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
