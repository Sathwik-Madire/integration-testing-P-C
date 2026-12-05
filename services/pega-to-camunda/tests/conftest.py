"""Shared setup for the Pega to Camunda service tests.

* The service folder is importable as the top level (``import parsers``), as the service itself runs (pyproject sets pythonpath).
* Nothing here talks to the network: any connection to a non-loopback address fails the test (see ``no_external_network``).
* No test writes a ``.env`` into the service folder: the pipeline's ``.env`` writer is switched off with PEGA_NO_DOTENV.
* All data is synthetic and built in code (``synth.py``); no zip, jar or binary is committed.
"""
from __future__ import annotations

import ipaddress
import socket
import sys
from pathlib import Path

import pytest

SERVICE = Path(__file__).resolve().parents[1]
REPO = SERVICE.parents[1]
for p in (str(SERVICE), str(Path(__file__).resolve().parent)):
    if p not in sys.path:
        sys.path.insert(0, p)

# The conversion packages and scripts live in their skills: make them importable for the tests that exercise them.
from skill_packages import ensure_flat_on_path, ensure_on_path  # noqa: E402

for _package in ("dmn_migration", "ui_migration", "integration_migration"):
    ensure_on_path(_package)
ensure_flat_on_path()


def _loopback(host) -> bool:
    if isinstance(host, bytes):
        host = host.decode()
    if host in (None, "", "localhost"):
        return True
    try:
        return ipaddress.ip_address(str(host)).is_loopback
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def no_external_network(monkeypatch):
    """Fail on any attempt to reach a non-loopback host (the event loop's own socket pair is loopback and allowed)."""
    attempts: list = []
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex
    real_getaddrinfo = socket.getaddrinfo

    def connect(self, address):
        host = address[0] if isinstance(address, tuple) else address
        if isinstance(address, tuple) and not _loopback(host):
            attempts.append(address)
            raise OSError(f"network blocked in tests: {address!r}")
        return real_connect(self, address)

    def connect_ex(self, address):
        host = address[0] if isinstance(address, tuple) else address
        if isinstance(address, tuple) and not _loopback(host):
            attempts.append(address)
            return 1
        return real_connect_ex(self, address)

    def getaddrinfo(host, *args, **kwargs):
        if not _loopback(host):
            attempts.append(host)
            raise OSError(f"name lookup blocked in tests: {host!r}")
        return real_getaddrinfo(host, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(socket.socket, "connect_ex", connect_ex)
    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    yield attempts
    assert not attempts, f"the code tried to reach the network: {attempts}"


@pytest.fixture(autouse=True)
def clean_environment(monkeypatch):
    """Pipeline settings come only from the test; the machine's own values never leak in."""
    for name in ("PEGA_DATA_DIR", "PEGA_PROJECTS_DIR", "PEGA_OUTPUT_DIR"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PEGA_NO_DOTENV", "1")
    monkeypatch.setenv("PARSER_GRAPHIFY_TRACE", "0")  # quiet; the trace tests switch it on themselves


@pytest.fixture(scope="session", autouse=True)
def service_folder_stays_clean():
    """The suite must not leave a .env behind in the service folder."""
    before = (SERVICE / ".env").exists()
    yield
    assert (SERVICE / ".env").exists() == before, "a test wrote or removed services/pega-to-camunda/.env"


@pytest.fixture
def export_dir(tmp_path):
    import synth
    return synth.export_folder(tmp_path / "ShopExport_20240101")
