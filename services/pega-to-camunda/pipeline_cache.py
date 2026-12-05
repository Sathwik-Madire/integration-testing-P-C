"""Fast, deterministic reuse detection for the Pega analysis pipeline.

The state file lives inside the project's output folder, so deleting that
folder removes it too. It is only honoured while the output artifacts exist.
"""
from __future__ import annotations
import hashlib, json
from pathlib import Path
from typing import Any
STATE_FILE=".pipeline_state.json"
SKIP_DIRS={"output",".venv",".git","__pycache__"}
def source_fingerprint(source_path: str|Path)->str:
 root=Path(source_path).expanduser().resolve(); h=hashlib.sha256()
 if root.is_file():
  st=root.stat(); h.update(f"{root.name.casefold()}\0{st.st_size}\0{st.st_mtime_ns}".encode()); return h.hexdigest()
 for path in sorted(root.rglob("*"),key=lambda p:str(p).casefold()):
  if not path.is_file(): continue
  rel=path.relative_to(root)
  if any(part.lower() in SKIP_DIRS for part in rel.parts): continue
  try: st=path.stat()
  except OSError: continue
  h.update(str(rel).casefold().encode()); h.update(b"\0"); h.update(str(st.st_size).encode()); h.update(b"\0"); h.update(str(st.st_mtime_ns).encode()); h.update(b"\n")
 return h.hexdigest()
def pipeline_state_path(output_directory: str|Path)->Path:return Path(output_directory)/STATE_FILE
def is_reusable(source_path: str|Path,output_directory: str|Path)->bool:
 out=Path(output_directory); req=[out/"scan/scan_results.json",out/"parsed/parsed_results.json",out/"analysis/analysis_results.json",out/"graph/graph_results.json"]
 if not all(p.exists() for p in req): return False
 try: state=json.loads(pipeline_state_path(out).read_text(encoding="utf-8"))
 except (OSError,json.JSONDecodeError): return False
 if not isinstance(state,dict) or state.get("version")!=3: return False  # a corrupt file, or artifacts an older pipeline built, is a miss
 return str(state.get("source_path") or "")==str(Path(source_path).expanduser().resolve()) and str(state.get("fingerprint") or "")==source_fingerprint(source_path)
def write_state(source_path: str|Path,output_directory: str|Path)->dict[str,Any]:
 out=Path(output_directory);out.mkdir(parents=True,exist_ok=True);state={"version":3,"source_path":str(Path(source_path).expanduser().resolve()),"fingerprint":source_fingerprint(source_path)};pipeline_state_path(out).write_text(json.dumps(state,indent=2),encoding="utf-8");return state
