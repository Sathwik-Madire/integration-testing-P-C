""".claude/skills/orkest-core/scripts/secrets_run.py: a command started outside Studio is given one project's saved values and the ones for all projects, never the token.
The secret store is a stand-in on a random loopback port; every value is made up here."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import secrets_run  # noqa: E402

TOKEN = "fake-helper-token"
VALUES = {
    "shared": {"SHARED_API_KEY": "shared-made-up", "OVERRIDDEN_KEY": "from-shared"},
    "shop": {"SHOP_PASSWORD": "shop-made-up", "OVERRIDDEN_KEY": "from-project"},
    "other": {"OTHER_PASSWORD": "other-made-up"},
}


@pytest.fixture
def store(monkeypatch):
    state = {"sealed": False, "initialized": True, "seen": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def answer(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            path = self.path.removeprefix("/v1/")
            state["seen"].append(path)
            if path == "sys/seal-status":
                return self.answer(200, {"initialized": state["initialized"], "sealed": state["sealed"]})
            if not state["initialized"] or state["sealed"]:
                return self.answer(503, {"errors": ["Vault is sealed"]})
            if self.headers.get("X-Vault-Token") != TOKEN:
                return self.answer(403, {"errors": ["permission denied"]})
            name = path.removeprefix("orkest-ai/data/")
            if name not in VALUES:
                return self.answer(404, {"errors": []})
            return self.answer(200, {"data": {"data": VALUES[name], "metadata": {"version": 1}}})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("BAO_ADDR", f"http://127.0.0.1:{server.server_address[1]}")
    monkeypatch.setenv("BAO_TOKEN", TOKEN)
    monkeypatch.delenv("ORKEST_BAO_MOUNT", raising=False)
    # A proxy set for the computer is never used: the token goes only to the store itself.
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    yield state
    server.shutdown()


def child(tmp_path: Path, code: int = 0) -> list[str]:
    script = tmp_path / "child.py"
    script.write_text(f"import json, os, sys\nopen(sys.argv[1], 'w').write(json.dumps(dict(os.environ)))\nsys.exit({code})\n", encoding="utf-8")
    return [sys.executable, str(script), str(tmp_path / "env.json")]


def given(tmp_path: Path) -> dict:
    return json.loads((tmp_path / "env.json").read_text())


def test_the_command_gets_the_project_and_shared_values_without_the_token(store, tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("Vault_Token", "another")
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 0
    env = given(tmp_path)
    assert env["SHARED_API_KEY"] == "shared-made-up"
    assert env["SHOP_PASSWORD"] == "shop-made-up"
    assert env["OVERRIDDEN_KEY"] == "from-project"
    assert "OTHER_PASSWORD" not in env
    assert not [name for name in env if name.upper() in ("BAO_TOKEN", "VAULT_TOKEN")]
    out = capsys.readouterr()
    for value in (TOKEN, "shared-made-up", "shop-made-up", "from-project"):
        assert value not in out.out + out.err
    assert "orkest-ai/data/other" not in store["seen"]


def test_the_exit_code_of_the_command_is_passed_on(store, tmp_path):
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path, 7)]) == 7


@pytest.mark.parametrize("change,words", [
    ({"sealed": True}, "secrets:start"),
    ({"initialized": False}, "secrets:setup"),
])
def test_a_locked_or_unprepared_store_starts_nothing_and_says_what_to_do(store, tmp_path, capsys, change, words):
    store.update(change)
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 2
    assert not (tmp_path / "env.json").exists()
    assert words in capsys.readouterr().err


def test_a_refused_or_missing_token_starts_nothing(store, tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("BAO_TOKEN", "wrong-token")
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 2
    err = capsys.readouterr().err
    assert "did not accept" in err and "wrong-token" not in err
    monkeypatch.delenv("BAO_TOKEN")
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 2
    assert "BAO_TOKEN" in capsys.readouterr().err
    assert not (tmp_path / "env.json").exists()


def test_a_stopped_store_says_so(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("BAO_ADDR", "http://127.0.0.1:1")
    monkeypatch.setenv("BAO_TOKEN", TOKEN)
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 2
    assert "not running" in capsys.readouterr().err


@pytest.mark.parametrize("address", ["http://example.com:8200", "https://127.0.0.1:8200", "http://user:pw@127.0.0.1:8200"])
def test_an_address_that_is_not_this_computer_is_refused(monkeypatch, tmp_path, capsys, address):
    monkeypatch.setenv("BAO_ADDR", address)
    monkeypatch.setenv("BAO_TOKEN", TOKEN)
    assert secrets_run.main(["--project", "shop", "--", *child(tmp_path)]) == 2
    assert "this computer" in capsys.readouterr().err


@pytest.mark.parametrize("project", ["shared", "../shop", "Shop", ""])
def test_a_name_that_is_not_a_project_is_refused(store, tmp_path, project):
    assert secrets_run.main(["--project", project, "--", *child(tmp_path)]) == 2
    assert store["seen"] == []


def test_no_command_is_refused(store, capsys):
    assert secrets_run.main(["--project", "shop"]) == 2
    assert "--" in capsys.readouterr().err
