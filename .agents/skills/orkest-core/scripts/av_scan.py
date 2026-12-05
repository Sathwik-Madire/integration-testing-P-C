"""
av_scan.py  --  Antivirus scan of an uploaded file or folder with the scanners installed on this computer.

    python .claude/skills/orkest-core/scripts/av_scan.py <file or folder>        prints one JSON object

Scanners used, every one that is installed (a file is clean only when every available scanner says so):
  * Microsoft Defender (Windows): MpCmdRun.exe, a custom scan with remediation OFF, so nothing is deleted or quarantined by this check.
  * ClamAV (any system): clamdscan when its daemon answers, otherwise clamscan.

Answer: {"status": "clean" | "infected" | "unavailable" | "error", "engines": [names that ran], "threats": [names found]}.
  clean        at least one scanner ran and none found anything
  infected     a scanner reported a threat (or the file vanished while being scanned, which is what real-time protection does)
  unavailable  no scanner is installed or usable on this computer (the caller decides whether that blocks)
  error        a scanner ran but did not finish (timeout, crash): the caller treats it as a block, never as clean

ORKEST_AV chooses the policy the caller applies: "auto" (default: a missing scanner is a warning), "required" (a missing scanner blocks)
or "off" (no scan). This module only scans; it never decides. Nothing is uploaded: scanning happens on this computer.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

# A scan of one large zip can take a while; this is the longest one scanner may run for one call.
SCAN_TIMEOUT_SECONDS = 120
MAX_THREATS = 20
MAX_NAME = 120
POLICIES = ("auto", "required", "off")


def policy(env=None) -> str:
    """The policy from ORKEST_AV; anything unknown is the safe default "auto"."""
    value = ((env if env is not None else os.environ).get("ORKEST_AV") or "auto").strip().lower()
    return value if value in POLICIES else "auto"


def _run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, text=True, timeout=SCAN_TIMEOUT_SECONDS, errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def defender_path() -> str | None:
    """MpCmdRun.exe: the newest copy in the platform folder, else the one in Program Files. None off Windows or when Defender is not installed."""
    if os.name != "nt":
        return None
    candidates: list[Path] = []
    program_data = os.environ.get("ProgramData")
    if program_data:
        platform = Path(program_data) / "Microsoft" / "Windows Defender" / "Platform"
        if platform.is_dir():
            candidates += sorted(platform.glob("*/MpCmdRun.exe"), reverse=True)
    program_files = os.environ.get("ProgramFiles")
    if program_files:
        candidates.append(Path(program_files) / "Windows Defender" / "MpCmdRun.exe")
    return next((str(c) for c in candidates if c.is_file()), None)


def clam_paths() -> tuple[str | None, str | None]:
    """(clamdscan, clamscan): found on PATH or in the usual Windows folder."""
    def find(name: str) -> str | None:
        found = shutil.which(name)
        if found:
            return found
        if os.name == "nt":
            guess = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "ClamAV" / f"{name}.exe"
            return str(guess) if guess.is_file() else None
        return None
    return find("clamdscan"), find("clamscan")


def _clean_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._:/\-! ]", "", name).strip()[:MAX_NAME]


def scan_defender(target: Path, exe: str) -> dict:
    """Exit 0 = nothing found, 2 = a threat was found. Anything else (Defender off, replaced by another product, a failed run) is "unavailable"
    when it never started a scan, and "error" when it did."""
    try:
        done = _run([exe, "-Scan", "-ScanType", "3", "-File", str(target), "-DisableRemediation"])
    except subprocess.TimeoutExpired:
        return {"engine": "Microsoft Defender", "status": "error", "threats": []}
    except OSError:
        return {"engine": "Microsoft Defender", "status": "unavailable", "threats": []}
    out = (done.stdout or "") + (done.stderr or "")
    if done.returncode == 0 and target.exists():
        return {"engine": "Microsoft Defender", "status": "clean", "threats": []}
    if done.returncode == 2 or not target.exists():
        threats = [_clean_name(m) for m in re.findall(r"(?im)^\s*Threat\s*:\s*(.+)$", out)] or ["a threat was found"]
        return {"engine": "Microsoft Defender", "status": "infected", "threats": threats[:MAX_THREATS]}
    # 0x800106ba and similar: the Defender service is not running (another antivirus is the active one).
    if re.search(r"0x800106ba|0x80508023|service.*(not|isn't).*running|disabled", out, re.I):
        return {"engine": "Microsoft Defender", "status": "unavailable", "threats": []}
    return {"engine": "Microsoft Defender", "status": "error", "threats": []}


def scan_clam(target: Path, clamdscan: str | None, clamscan: str | None) -> dict:
    """Exit 0 = clean, 1 = found ("<path>: <Name> FOUND"), 2 = could not scan. clamdscan is tried first (its database is already loaded)."""
    engine = "ClamAV"
    last = "unavailable"
    for exe, extra in ((clamdscan, ["--fdpass"]), (clamscan, ["-r"])):
        if not exe:
            continue
        try:
            done = _run([exe, "--no-summary", *extra, str(target)])
        except subprocess.TimeoutExpired:
            return {"engine": engine, "status": "error", "threats": []}
        except OSError:
            continue
        if done.returncode == 0:
            return {"engine": engine, "status": "clean", "threats": []}
        if done.returncode == 1:
            threats = [_clean_name(m) for m in re.findall(r": (.+?) FOUND", done.stdout or "")] or ["a threat was found"]
            return {"engine": engine, "status": "infected", "threats": threats[:MAX_THREATS]}
        last = "error" if exe is clamscan else last  # clamdscan not reachable: try clamscan; clamscan itself failing is an error
    return {"engine": engine, "status": last, "threats": []}


def scan_path(target) -> dict:
    """Scans a file or folder with every installed scanner. See the module note for the answer."""
    target = Path(target)
    if not target.exists():
        # Real-time protection removes a detected file the moment it is written, so a file that is gone is treated as found.
        return {"status": "infected", "engines": [], "threats": ["the file was removed by the antivirus on this computer"]}
    results = []
    exe = defender_path()
    if exe:
        results.append(scan_defender(target, exe))
    clamd, clam = clam_paths()
    if clamd or clam:
        results.append(scan_clam(target, clamd, clam))
    ran = [r for r in results if r["status"] in ("clean", "infected")]
    threats = [t for r in results if r["status"] == "infected" for t in r["threats"]]
    if threats or any(r["status"] == "infected" for r in results):
        return {"status": "infected", "engines": [r["engine"] for r in ran], "threats": threats[:MAX_THREATS]}
    if any(r["status"] == "error" for r in results):
        return {"status": "error", "engines": [r["engine"] for r in ran], "threats": []}
    if ran:
        return {"status": "clean", "engines": [r["engine"] for r in ran], "threats": []}
    return {"status": "unavailable", "engines": [], "threats": []}


def findings_for(result: dict, mode: str | None = None) -> list[dict]:
    """The document guard's findings for a scan answer, under the ORKEST_AV policy. [] when the file is clean or scanning is off."""
    mode = mode or policy()
    if mode == "off":
        return []
    status = result["status"]
    if status == "infected":
        names = ", ".join(result["threats"][:3]) or "a threat"
        return [{"id": "malware-detected", "severity": "block", "message": f"The antivirus on this computer found malware in this file ({names}). It was not accepted."}]
    if status == "error":
        return [{"id": "av-failed", "severity": "block", "message": "The antivirus scan did not finish, so this file was not accepted."}]
    if status == "unavailable":
        if mode == "required":
            return [{"id": "av-unavailable", "severity": "block", "message": "No antivirus is available on this computer, and this installation requires one (ORKEST_AV=required). Install or enable Microsoft Defender or ClamAV."}]
        return [{"id": "av-unavailable", "severity": "warn", "message": "No antivirus was available on this computer, so this file was not scanned for malware. Install or enable Microsoft Defender or ClamAV."}]
    return []


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print("usage: av_scan.py <file or folder>", file=sys.stderr)
        return 2
    print(json.dumps(scan_path(args[0])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
