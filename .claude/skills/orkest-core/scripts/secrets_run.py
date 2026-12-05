"""Starts a command outside Studio with one project's saved values in its environment, read from the secret store on this computer.

    python .claude/skills/orkest-core/scripts/secrets_run.py --project <project slug> -- <command> [arguments]

The command gets the values saved for all projects and then the project's own (<mount>/shared and <mount>/<project slug>), on top of the environment it would
have had. BAO_TOKEN must be set in your terminal; the command itself is not given it. Nothing is printed or written: not a value, not the token.
The store's port is configuration/ports.json and its names are configuration/openbao.json (BAO_ADDR and ORKEST_BAO_MOUNT override them); it must be on this computer.
This is the Python client of the store; apps/studio/server/src/openbao/client.ts is Studio's.

Exit code: the command's own; 2 when it was not started.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

import ports

CONFIG = Path(__file__).resolve().parents[4] / "configuration" / "openbao.json"
TOKEN_VARIABLES = ("BAO_TOKEN", "VAULT_TOKEN")
PROJECT = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
START = "In a terminal, in the apps/studio folder, run: npm run secrets:start"
SETUP = "In a terminal, in the apps/studio folder, run: npm run secrets:setup"


class StoreProblem(Exception):
    """Why the command was not started, in words for the person. Never holds a value or the token."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


# No proxy and no redirect: the token goes to the configured address and nowhere else.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def settings() -> dict:
    config = json.loads(CONFIG.read_text(encoding="utf-8"))
    address = (os.environ.get("BAO_ADDR") or "").strip() or ports.local_url("openbao")
    parts = urlsplit(address)
    if parts.scheme != "http" or parts.hostname not in LOCAL_HOSTS or parts.username or parts.password or parts.path not in ("", "/"):
        raise StoreProblem(f"The secret store must be on this computer, at an address such as {ports.local_url('openbao')}. Check BAO_ADDR and configuration/ports.json.")
    return {
        "address": f"http://{parts.netloc}",
        "mount": (os.environ.get("ORKEST_BAO_MOUNT") or "").strip() or config["mount"],
        "shared": config["sharedName"],
        "timeout": config["requestTimeoutMs"] / 1000,
    }


def request(store: dict, route: str, token: str | None = None) -> tuple[int, dict]:
    headers = {"X-Vault-Token": token} if token else {}
    try:
        with _OPENER.open(urllib.request.Request(f"{store['address']}/v1/{route}", headers=headers), timeout=store["timeout"]) as answer:
            return answer.status, json.loads(answer.read() or b"{}")
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read() or b"{}")
        except ValueError:
            return error.code, {}
    except (OSError, ValueError):
        raise StoreProblem(f"The secret store on this computer is not running. {START}") from None


def read(store: dict, token: str, name: str) -> dict[str, str]:
    code, body = request(store, f"{store['mount']}/data/{name}", token)
    if code == 200:
        return {key: value for key, value in (body.get("data", {}).get("data") or {}).items() if isinstance(value, str)}
    if code == 403:
        raise StoreProblem(f"The secret store did not accept the token in BAO_TOKEN. {SETUP}")
    if code == 404 and "no handler for route" not in json.dumps(body.get("errors", [])):
        return {}  # nothing saved under this name
    raise StoreProblem(f"The secret store is not ready. {SETUP}")


def saved_values(project: str, token: str | None) -> dict[str, str]:
    """The values for all projects, with the project's own over them."""
    store = settings()
    if not PROJECT.match(project) or project == store["shared"]:
        raise StoreProblem("--project takes a project's folder name under projects/, such as loan-approval.")
    code, status = request(store, "sys/seal-status")
    if code != 200:
        raise StoreProblem(f"The secret store on this computer is not running. {START}")
    if not status.get("initialized"):
        raise StoreProblem(f"The secret store has not been set up yet. {SETUP}")
    if status.get("sealed"):
        raise StoreProblem(f"The secret store is locked. {START}")
    if not token:
        raise StoreProblem("Set BAO_TOKEN in this terminal to the token that setup showed you, then run this again.")
    return {**read(store, token, store["shared"]), **read(store, token, project)}


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    cut = argv.index("--") if "--" in argv else len(argv)
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0], usage="secrets_run.py --project <slug> -- <command> [arguments]")
    parser.add_argument("--project", required=True)
    args = parser.parse_args(argv[:cut])
    command = argv[cut + 1:]
    try:
        if not command:
            raise StoreProblem("Write the command to start after --, for example: -- mvn spring-boot:run")
        token = next((value for name, value in os.environ.items() if name.upper() == TOKEN_VARIABLES[0] and value.strip()), None)
        values = saved_values(args.project, token)
    except StoreProblem as problem:
        print(str(problem), file=sys.stderr)
        return 2
    env = {name: value for name, value in os.environ.items() if name.upper() not in TOKEN_VARIABLES}
    env.update({name: value for name, value in values.items() if name.upper() not in TOKEN_VARIABLES and "\0" not in value})
    program = shutil.which(command[0]) or command[0]
    try:
        return subprocess.run([program, *command[1:]], env=env, check=False).returncode
    except FileNotFoundError:
        print(f"{command[0]} was not found on this computer.", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
