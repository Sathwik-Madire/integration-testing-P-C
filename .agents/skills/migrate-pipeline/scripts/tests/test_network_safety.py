"""The migration tools reach the network only on purpose: no download during a run, and only a local engine or cluster."""
from __future__ import annotations

import io

import pytest

from mfixtures import TOOLS, run_tool  # first: puts tools/migrate on sys.path

from c7c8 import common, official


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def no_network(*args, **kwargs):
    raise AssertionError("the converter must not be downloaded during a run")


def test_a_run_never_downloads_the_converter(monkeypatch, tmp_path):
    monkeypatch.setenv("ORKEST_HOME", str(tmp_path))
    monkeypatch.setattr(official.urllib.request, "urlopen", no_network)
    with pytest.raises(official.ConverterNotDownloaded, match="fetch_converter.py"):
        official.ensure_jar("1.2.3")


def test_ensure_jar_finds_a_jar_that_was_fetched_before(monkeypatch, tmp_path):
    monkeypatch.setenv("ORKEST_HOME", str(tmp_path))
    jar = official.jar_path("1.2.3")
    jar.parent.mkdir(parents=True)
    jar.write_bytes(b"x" * 1_000_001)
    monkeypatch.setattr(official.urllib.request, "urlopen", no_network)
    assert official.ensure_jar("1.2.3") == jar


def test_the_explicit_fetch_downloads_into_the_tools_home(monkeypatch, tmp_path):
    monkeypatch.setenv("ORKEST_HOME", str(tmp_path))
    asked = []
    monkeypatch.setattr(official.urllib.request, "urlopen",
                        lambda url, timeout: asked.append(url) or FakeResponse(b"x" * 1_000_001))
    jar = official.download_jar("1.2.3")
    assert jar == official.jar_path("1.2.3") and jar.stat().st_size == 1_000_001
    assert asked == [f"{official.RELEASES}/1.2.3/camunda-7-to-8-diagram-converter-cli-1.2.3.jar"]


def test_fetch_converter_needs_an_explicit_confirmation():
    done = run_tool("fetch_converter.py", "--target", common.DEFAULT_TARGET)
    assert done.returncode == 2
    assert "--confirm-download" in done.stderr + done.stdout
    assert "github.com" in done.stderr + done.stdout, "it tells the person where the file comes from"


@pytest.mark.parametrize("url", ["http://localhost:8080", "http://127.0.0.1:8081/engine-rest", "https://[::1]:8443", "http://LOCALHOST"])
def test_local_addresses_are_accepted(url):
    assert common.require_local(url) == url


@pytest.mark.parametrize("url", ["http://example.com", "https://cluster.internal:8080", "http://10.0.0.5:8080", "http://localhost.evil.com", "http://localhost@evil.com"])
def test_other_addresses_are_refused(url, monkeypatch):
    monkeypatch.delenv("ORKEST_ALLOW_REMOTE_CLUSTER", raising=False)
    with pytest.raises(SystemExit):
        common.require_local(url)


def test_the_person_can_allow_a_remote_address_explicitly(monkeypatch):
    monkeypatch.setenv("ORKEST_ALLOW_REMOTE_CLUSTER", "1")
    assert common.require_local("http://example.com") == "http://example.com"


@pytest.mark.parametrize("script", ["runtime_smoke.py", "c7_baseline.py"])
def test_the_clients_refuse_a_remote_address_before_any_request(script, workspace):
    done = run_tool(script, "--project", str(workspace), "--rest", "http://example.invalid")
    assert done.returncode != 0
    assert "only a local" in done.stderr + done.stdout
    assert "not reachable" not in done.stderr + done.stdout, "no request was attempted"
