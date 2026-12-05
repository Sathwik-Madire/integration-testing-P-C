"""local_llm_check against a fake local HTTP server (no real model, no network beyond 127.0.0.1)."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import local_llm_check as llc  # noqa: E402


def serve(behaviour):
    seen = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, doc):
            raw = json.dumps(doc).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            seen.append(("GET", self.path, self.headers.get("Authorization"), None))
            code, doc = behaviour("GET", self.path, None)
            self._send(code, doc)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            seen.append(("POST", self.path, self.headers.get("Authorization"), body))
            code, doc = behaviour("POST", self.path, body)
            self._send(code, doc)

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, "http://127.0.0.1:%d/v1" % srv.server_address[1], seen


def good(method, path, body):
    if path.endswith("/models"):
        return 200, {"data": [{"id": "m1", "max_model_len": 131072}]}
    if body and body.get("tools"):
        return 200, {"choices": [{"message": {"tool_calls": [{"function": {"name": "add_numbers", "arguments": '{"a": 19, "b": 23}'}}]}}]}
    return 200, {"choices": [{"message": {"content": "ready"}}]}


def statuses(rep):
    return {c["check"]: c["status"] for c in rep["checks"]}


def test_everything_works():
    srv, url, seen = serve(good)
    try:
        rep = llc.run(url, "m1")
    finally:
        srv.shutdown()
    assert rep["verdict"] == llc.PASS, rep
    assert statuses(rep) == {"reachable": "PASS", "chat": "PASS", "tool_calling": "PASS", "context": "PASS"}
    posts = [s for s in seen if s[0] == "POST"]
    assert len(posts) == 2  # one chat, one tool request: nothing else is sent
    sent = json.dumps([p[3] for p in posts])
    assert "add_numbers" in sent and "Reply with the single word" in sent


def test_no_tool_call_is_a_warning_and_http_400_a_failure():
    def plain(method, path, body):
        if body and body.get("tools"):
            return 200, {"choices": [{"message": {"content": "42"}}]}
        return good(method, path, body)
    srv, url, _ = serve(plain)
    try:
        rep = llc.run(url, "m1")
    finally:
        srv.shutdown()
    assert statuses(rep)["tool_calling"] == "WARN" and rep["verdict"] == llc.WARN

    def refuse(method, path, body):
        if body and body.get("tools"):
            return 400, {"error": "auto tool choice requires --enable-auto-tool-choice"}
        return good(method, path, body)
    srv, url, _ = serve(refuse)
    try:
        rep = llc.run(url, "m1")
    finally:
        srv.shutdown()
    assert statuses(rep)["tool_calling"] == "FAIL" and "enable-auto-tool-choice" in json.dumps(rep) and rep["verdict"] == llc.FAIL


def test_unknown_model_and_small_context_warn():
    def small(method, path, body):
        if path.endswith("/models"):
            return 200, {"data": [{"id": "other", "max_model_len": 4096}]}
        return good(method, path, body)
    srv, url, _ = serve(small)
    try:
        rep = llc.run(url, "m1")
    finally:
        srv.shutdown()
    assert statuses(rep)["reachable"] == "WARN"
    srv, url, _ = serve(small)
    try:
        rep = llc.run(url, "other")
    finally:
        srv.shutdown()
    ctx = [c for c in rep["checks"] if c["check"] == "context"][0]
    assert ctx["status"] == "WARN" and ctx["context_tokens"] == 4096


def test_ollama_style_context_comes_from_api_show():
    def ollama(method, path, body):
        if path == "/api/show":
            return 200, {"model_info": {"llama.context_length": 131072}}
        if path.endswith("/models"):
            return 200, {"data": [{"id": "m1"}]}
        return good(method, path, body)
    srv, url, seen = serve(ollama)
    try:
        rep = llc.run(url, "m1")
    finally:
        srv.shutdown()
    ctx = [c for c in rep["checks"] if c["check"] == "context"][0]
    assert ctx["status"] == "PASS" and "NOT the window" in ctx["message"]
    assert any(s[1] == "/api/show" for s in seen)


def test_unreachable_server_fails_without_more_requests():
    rep = llc.run("http://127.0.0.1:9/v1", "m1", timeout=3)
    assert rep["verdict"] == llc.FAIL and [c["check"] for c in rep["checks"]] == ["reachable"]


def test_remote_host_is_refused_unless_allowed_and_nothing_is_sent():
    rep = llc.run("http://example.invalid:8000/v1", "m1")
    assert rep["verdict"] == llc.FAIL and "--allow-remote" in rep["checks"][0]["message"]
    assert llc.host_allowed("http://10.0.0.5:8000/v1", False)[0] is False
    assert llc.host_allowed("http://10.0.0.5:8000/v1", True)[0] is True
    assert llc.host_allowed("http://[::1]:8000/v1", False)[0] is True
    assert llc.host_allowed("ftp://localhost/v1", True)[0] is False


def test_redirect_is_not_followed():
    srv, url, _ = serve(lambda m, p, b: (302, {}))
    try:
        c = llc.Client(url)
        code, _, _ = c.call(url + "/models")
    finally:
        srv.shutdown()
    assert code == 302


def test_key_comes_from_the_named_variable_and_is_never_printed(monkeypatch, capsys):
    monkeypatch.setenv("LLM_TEST_KEY_NAME", "s3cret-value")
    srv, url, seen = serve(good)
    try:
        code = llc.main(["--base-url", url, "--model", "m1", "--api-key-env", "LLM_TEST_KEY_NAME", "--json"])
    finally:
        srv.shutdown()
    out = capsys.readouterr().out
    assert code == 0 and "s3cret-value" not in out
    assert all(s[2] == "Bearer s3cret-value" for s in seen)
    monkeypatch.delenv("LLM_TEST_KEY_NAME")
    assert llc.main(["--base-url", url, "--model", "m1", "--api-key-env", "LLM_TEST_KEY_NAME"]) == 2


def test_text_output_is_plain(capsys):
    srv, url, _ = serve(good)
    try:
        assert llc.main(["--base-url", url, "--model", "m1"]) == 0
    finally:
        srv.shutdown()
    out = capsys.readouterr().out
    assert "PASS" in out and "Ready for a trial run" in out
