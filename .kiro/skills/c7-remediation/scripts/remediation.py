#!/usr/bin/env python3
"""
remediation.py -- turn what is NOT converted (or only partly) into a plan the person edits, approves, and the agent then follows step by step.

    python .claude/skills/c7-remediation/scripts/remediation.py --project projects/<slug> generate         build the plan from the bindings, findings, evidence gate
    ... show | status                                                                print the plan / its progress
    ... add --title T [--after S-003] [--owner human] [--verify "cmd"] | remove S-004 | move S-004 --after S-001 | set S-004 key=value
    ... sync                                                                         read the edited Markdown plan back (clears the approval if it changed)
    ... approve --by NAME --confirm "I APPROVE PLAN <slug>"                          the person approves; the plan is locked by a hash
    ... next                                                                         JSON: the next step to do, or why the run must STOP
    ... start S-001 | research S-001 --source URL --note TEXT | ask S-001 --question TEXT | decide S-001 --answer TEXT --by NAME
    ... done S-001 [--by NAME --note TEXT]                                           runs the step's verify commands; done only if they all exit 0
    ... accept S-001 --by NAME --reason TEXT [--retire]                              the person accepts the risk (or retires the item); no approver needed
    ... finish                                                                       all steps terminal -> before/after summary

Files: migration/<slug>-remediation-plan.json (source of truth after approval), docs/<slug>-remediation-plan.md (the editable view),
.camunda-migration/remediation/<step>.json (evidence). The agent MUST stop (never continue) when `next` says halt: a failed step, a question for the
person, a step that needs research first, a human-owned step, a dependency not done, or an edited plan. Verify commands run without a shell and only
from an allow-list. Templates: .claude/skills/migrate-pipeline/scripts/c7c8/remediation_catalog.py (a category without one becomes a RESEARCH step, never a guess).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402

sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
import outcome_report  # noqa: E402
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
from c7c8 import remediation_catalog as C  # noqa: E402
from c7c8.common import Project, configure_stdio, now_iso, write_json  # noqa: E402
from c7c8.evidence import redact  # noqa: E402

TERMINAL = ("done", "accepted", "retired")
MAX_ATTEMPTS = 3
# What a plan's verify command may run: the migration scripts, the shared scripts and the Camunda 8 build scripts, each from the skill that owns it.
ALLOWED_PREFIXES = ("python .claude/skills/migrate-pipeline/scripts/", "python .claude/skills/c7-", "python .claude/skills/c8-", "python .claude/skills/juel-to-feel/scripts/",
                    "python .claude/skills/orkest-core/scripts/", "python .claude/skills/camunda-e2e-pipeline/scripts/", "python .claude/skills/camunda-bpmn/scripts/",
                    "python .claude/skills/camunda-forms/scripts/", "python .claude/skills/camunda-agentic-ai-governance/scripts/", "node .claude/skills/", "mvn ", "./mvnw ", "c8ctl ")
FORBIDDEN_CHARS = re.compile(r"[|;&><`$]")
PRIORITY_ORDER = {"P1": 0, "P2": 1, "P3": 2}
CLOSED_VERDICTS = ("fixed", "no-action", "superseded", "accepted-risk")


def plan_path(p: Project) -> Path:
    return p.migration / f"{p.slug}-remediation-plan.json"


def md_path(p: Project) -> Path:
    return p.root / pp.DOCS_DIR / f"{p.slug}-remediation-plan.md"


def load(p: Project) -> dict:
    f = plan_path(p)
    if not f.is_file():
        raise SystemExit("ERROR: no plan yet: run `generate`.")
    return json.loads(f.read_text(encoding="utf-8"))


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def save(p: Project, plan: dict) -> None:
    """Writes the JSON plan and the Markdown view. The Markdown is NEVER overwritten while the person has unsynced edits in it
    (it differs from what this tool last wrote): their edits are theirs until `sync`."""
    plan["meta"]["updatedAt"] = now_iso()
    md, text = md_path(p), render(plan)
    md.parent.mkdir(parents=True, exist_ok=True)
    edited = md.is_file() and plan["meta"].get("mdSha") and _sha(md.read_text(encoding="utf-8")) != plan["meta"]["mdSha"]
    if edited:
        print(f"note: {md.name} has edits that are not synced yet; it was not overwritten. Run `sync` to apply them.", file=sys.stderr)
    else:
        md.write_text(text, encoding="utf-8")
        plan["meta"]["mdSha"] = _sha(text)
    write_json(plan_path(p), plan)


# ---- hash of what the person approves -------------------------------------------------------------------------------------------------
def content_hash(plan: dict) -> str:
    keep = [[s["id"], s["title"], s["covers"], s["actions"], s["verify"], s["owner"], s["priority"], s["depends"],
             bool((s.get("research") or {}).get("required")),
             None if (s.get("decision") or {}).get("source") == "agent" else (s.get("decision") or {}).get("question")] for s in plan["steps"]]  # a question the agent raises mid-run is not an edit
    return hashlib.sha256(json.dumps(keep, sort_keys=True).encode()).hexdigest()


def check_command(cmd: str) -> str | None:
    """None if the verify command is allowed, else the reason."""
    if FORBIDDEN_CHARS.search(cmd):
        return "contains a shell character (| ; & > < ` $): verify commands run without a shell"
    if not cmd.startswith(ALLOWED_PREFIXES):
        return f"not in the allow-list {ALLOWED_PREFIXES}"
    return None


# ---- build the plan --------------------------------------------------------------------------------------------------------------------
def fill(tpl: dict, **kw) -> dict:
    def f(x):
        if isinstance(x, str):
            return x.format(**kw) if "{" in x else x
        if isinstance(x, list):
            return [f(i) for i in x]
        return x
    out = {k: f(v) for k, v in tpl.items()}
    return out


def step(sid: str, tpl: dict, covers: list[str], kind: str = "fix", **kw) -> dict:
    t = fill(tpl, **kw)
    res = t.get("research")
    dec = t.get("decision")
    return {"id": sid, "title": t["title"], "type": kind, "covers": covers[:20] + ([f"... (+{len(covers) - 20} more)"] if len(covers) > 20 else []),
            "why": t.get("why") or "", "risk": "", "skill": t.get("skill"), "owner": t["owner"], "priority": t["priority"], "effort": t["effort"],
            "depends": [], "actions": t["actions"], "verify": t["verify"],
            "research": {"required": bool(res), "topic": res or "", "sources": []},
            "decision": ({"question": dec, "answer": None, "by": None, "at": None} if dec else None),
            "status": "proposed", "attempts": 0, "evidence": None, "notes": []}


def _source_found(p: Project, j: dict) -> bool:
    """True when a Java class named by the job type binding exists in c7-source (class name, bean name or topic handler)."""
    ref = (j.get("c7Reference") or "").split("#")[0].split("(")[0].strip("${}# ")
    names = {ref.rsplit(".", 1)[-1], ref[:1].upper() + ref[1:], (j.get("jobType") or "")[:1].upper() + (j.get("jobType") or "")[1:]}
    names.discard("")
    snap = p.snapshot
    return bool(snap.is_dir() and any((f.stem in names) for f in snap.rglob("*.java")))


def build_steps(p: Project) -> list[dict]:
    inv = outcome_report.jload(p.inventory, {}) or {}
    b = outcome_report.jload(p.bindings, {}) or {}
    conv = (outcome_report.jload(p.migration / "converter" / "findings.json", {}) or {}).get("findings", [])
    intake = outcome_report.jload(p.migration / f"{p.slug}-intake.json", {}) or {}
    res = {r.get("findingId"): r.get("verdict") for r in b.get("findingResolutions", [])}
    kw = dict(project=p.root.as_posix(), slug=p.slug, inventory=p.inventory.as_posix(), bindings=p.bindings.as_posix(), n=0, what="", what_text="")
    steps: list[dict] = []

    groups: dict[str, list[dict]] = {}
    seen = set()
    for f in inv.get("findings", []) + conv:
        key = (f.get("id"), f.get("category"), f.get("elementId") or f.get("nodeId"), f.get("message"))
        if key in seen:
            continue
        seen.add(key)
        cat = f.get("category")
        if res.get(f.get("id")) in CLOSED_VERDICTS:
            continue
        if cat in C.CATEGORY_STEPS or f.get("severity") in ("TASK", "BLOCKER"):
            if f.get("severity") == "INFO" and cat not in C.CATEGORY_STEPS:
                continue
            groups.setdefault(cat, []).append(f)
    for cat, items in groups.items():
        covers = [f"{(f.get('elementId') or f.get('nodeId') or f.get('file') or '?')} ({f.get('id')})" for f in items]
        if cat in C.CATEGORY_STEPS:
            s = step("", C.CATEGORY_STEPS[cat], covers, **{**kw, "n": len(items)})
            s["why"] = outcome_report.REVIEW.get(cat, outcome_report.DEFAULT_REVIEW)[1]
            s["risk"] = outcome_report.REVIEW.get(cat, outcome_report.DEFAULT_REVIEW)[2]
        else:
            s = step("", C.UNKNOWN, covers, kind="research", **{**kw, "n": len(items), "what": cat})
            s["why"], s["risk"] = f"category `{cat}` has no known procedure", "a guessed conversion could be wrong"
        s["category"] = cat
        steps.append(s)

    for j in b.get("jobTypeBindings", []):
        if j.get("jobType") != "migrator" and j.get("status") in ("stub", "planned"):
            s = step("", C.JOB_STUB, [f"job type {j['jobType']} (C7: {j.get('c7Implementation')} {j.get('c7Reference') or ''})".strip()], **{**kw, "what": j["jobType"]})
            s["why"], s["risk"] = "the process step does nothing useful until the logic is ported", "process runs with placeholder behaviour"
            if _source_found(p, j):  # the C7 implementation is in the snapshot: porting needs no question to the person
                s["decision"] = None
                s["covers"][0] += " [C7 source found]"
            steps.append(s)
    for c in b.get("classBindings", []):
        if c.get("disposition") in ("pending", "manual"):
            s = step("", C.CLASS_STEP, [f"class {c['c7Class']}"], **{**kw, "what": c["c7Class"]})
            s["why"], s["risk"] = "readiness fails while a C7 class has no disposition", "dead or missing code after cutover"
            steps.append(s)
    for oi in b.get("openItems", []):
        if oi.get("status") in ("open", "blocked") and oi.get("id") != "OI-converter":
            s = step("", C.OPEN_ITEM, [f"open item {oi['id']} ({oi.get('callSite')})"], **{**kw, "what": oi["id"], "what_text": oi.get("question", "?")})
            s["why"], s["risk"] = "a question only a person can answer", "wrong or missing behaviour"
            steps.append(s)
    if (b.get("readiness") or {}).get("docsCiReviewed") is not True:
        s = step("", dict(title="Review the project's README/docs and CI files and record it", skill="c7-assessment", owner="human", priority="P2", effort="0.25 pd", decision=None, research=None,
                          actions=["Check docs and CI inventory in the assessment against the migrated code; update or record why not.", "Set `readiness.docsCiReviewed` to true in the bindings."],
                          verify=[C.P("readiness.py --project {project}")]), ["docs and CI inventory"], **kw)
        s["why"], s["risk"] = "readiness refuses until docs and CI were reviewed", "stale run instructions, CI without migration checks"
        steps.append(s)

    # order: priority, then agent before human within a priority, stable
    steps.sort(key=lambda s: (PRIORITY_ORDER.get(s["priority"], 3), s["owner"] == "human"))
    for i, s in enumerate(steps, 1):
        s["id"] = f"S-{i:03d}"

    # gates after the fixes, final last
    fix_ids = [s["id"] for s in steps]
    gate = outcome_report.evidence.gate(p)
    n = len(steps)
    for r in gate["rows"]:
        if r["state"] != "ok" and r["check"] not in ("open_items",):
            n += 1
            g = step(f"S-{n:03d}", C.GATE_STEP, [f"evidence check {r['check']}: {r['state']}"], kind="verify", **{**kw, "what": r["check"]})
            g["why"], g["risk"] = f"readiness needs `{r['check']}` ok ({r['detail']})", "no proof the migrated result builds and runs"
            others = [c for c in outcome_report.evidence.REQUIRED_CHECKS if c != r["check"]]
            if r["check"] in outcome_report.evidence.REQUIRED_CHECKS:  # run exactly the check this step is about
                g["verify"] = [C.P(f"run_checks.py --project {kw['project']} --skip {','.join(others)}")]
            g["depends"] = list(fix_ids)
            steps.append(g)
    n += 1
    fin = step(f"S-{n:03d}", C.FINAL, ["reports and readiness"], kind="verify", **kw)
    fin["why"], fin["risk"] = "a fresh report must show the end state", "stale report"
    fin["depends"] = [s["id"] for s in steps]
    steps.append(fin)
    return steps


def before_counts(p: Project) -> dict:
    _, summary = outcome_report.build(p)
    return {k: summary[k] for k in ("full", "partial", "notConverted", "units", "gate", "openItems", "stubs")}


def cmd_generate(p: Project, a) -> int:
    if plan_path(p).is_file() and not a.force:
        print("ERROR: a plan exists (it may be approved). Use `show`, edit the Markdown and `sync`, or pass --force to rebuild it (the approval is lost).", file=sys.stderr)
        return 1
    steps = build_steps(p)
    plan = {"meta": {"slug": p.slug, "generatedAt": now_iso(), "approved": None, "before": before_counts(p), "hash": None}, "steps": steps}
    save(p, plan)
    real = [s for s in steps if s["type"] != "verify"]
    print(f"plan written: {plan_path(p)}\neditable view: {md_path(p)}\n{len(steps)} step(s): {len(real)} to fix/decide/research, {len(steps) - len(real)} verification step(s).")
    print("Next: the person reviews and edits the Markdown (add, remove, reword, reorder), then `sync`, then `approve`.")
    return 0


# ---- Markdown view -----------------------------------------------------------------------------------------------------------------------
def render(plan: dict) -> str:
    out = [f"# Remediation plan: {plan['meta']['slug']}\n",
           "Edit this file: reword, reorder, delete or add steps (copy a block). Then run `remediation.py ... sync` and `approve`. After approval the agent follows it "
           "step by step and STOPS on a failed check, a question for you, missing research, a human-owned step or an edited plan. Status lines are written by the tool.\n"]
    ap = plan["meta"].get("approved")
    out.append(f"Approval: {'by ' + ap['by'] + ' at ' + ap['at'] if ap else 'NOT APPROVED'}\n")
    for s in plan["steps"]:
        out.append(f"### {s['id']} | {s['priority']} | {s['owner']} | status: {s['status']}")
        out.append(f"Title: {s['title']}")
        out.append(f"Skill: {s.get('skill') or '-'}")
        out.append(f"Covers: {'; '.join(s['covers'])}")
        out.append(f"Why: {s.get('why') or '-'}")
        out.append(f"Risk if skipped: {s.get('risk') or '-'}")
        out.append(f"Effort: {s['effort']}")
        out.append(f"Depends: {', '.join(s['depends']) if len(s['depends']) < 6 else 'all steps above'}")
        r = s.get("research") or {}
        out.append(f"Research: {('required: ' + r['topic']) if r.get('required') else 'none'}")
        d = s.get("decision")
        out.append(f"Decision: {d['question'] if d else 'none'}")
        if d and d.get("answer"):
            out.append(f"Answer: {d['answer']} ({d.get('by')})")
        out.append("Actions:")
        out += [f"- {x}" for x in s["actions"]]
        out.append("Verify:")
        out += [f"- {x}" for x in s["verify"]] or ["- (none: a person confirms with --by)"]
        out.append("")
    return "\n".join(out)


FIELD = re.compile(r"^(Title|Skill|Covers|Why|Risk if skipped|Effort|Depends|Research|Decision|Answer|Actions|Verify):\s*(.*)$")


def parse_md(text: str, plan: dict) -> list[dict]:
    old = {s["id"]: s for s in plan["steps"]}
    blocks = re.split(r"(?m)^### ", text)[1:]
    steps = []
    for blk in blocks:
        lines = blk.split("\n")
        head = [x.strip() for x in lines[0].split("|")]
        sid, prio, owner = head[0], head[1], head[2]
        fields: dict[str, list[str]] = {}
        cur = None
        for ln in lines[1:]:
            m = FIELD.match(ln)
            if m:
                cur = m.group(1)
                fields[cur] = [m.group(2)] if m.group(2) else []
            elif cur and ln.startswith("- "):
                fields[cur].append(ln[2:])
        o = old.get(sid)
        base = json.loads(json.dumps(o)) if o else step(sid, dict(title="", skill=None, owner=owner, priority=prio, effort="?", decision=None, research=None, actions=[], verify=[]), [])
        base["id"], base["priority"], base["owner"] = sid, prio, owner
        g = lambda k: (fields.get(k) or [""])[0]  # noqa: E731
        base["title"] = g("Title") or base["title"]
        base["skill"] = None if g("Skill") in ("", "-") else g("Skill")
        base["covers"] = [c.strip() for c in g("Covers").split(";") if c.strip()]
        base["why"] = "" if g("Why") == "-" else g("Why")
        base["risk"] = "" if g("Risk if skipped") == "-" else g("Risk if skipped")
        base["effort"] = g("Effort") or base["effort"]
        dep = g("Depends")
        base["depends"] = [x.strip() for x in dep.split(",") if x.strip().startswith("S-")] if dep != "all steps above" else base["depends"]
        rs = g("Research")
        base["research"] = {**(base.get("research") or {"sources": []}), "required": rs.startswith("required"), "topic": rs.split(":", 1)[1].strip() if rs.startswith("required") else ""}
        dc = g("Decision")
        if dc and dc != "none":
            base["decision"] = {**(base.get("decision") or {"answer": None, "by": None, "at": None}), "question": dc}
        else:
            base["decision"] = None
        base["actions"] = [x for x in fields.get("Actions", []) if x]
        base["verify"] = [x for x in fields.get("Verify", []) if x and not x.startswith("(none")]
        steps.append(base)
    return steps


def validate(plan: dict) -> list[str]:
    problems, ids = [], {s["id"] for s in plan["steps"]}
    for s in plan["steps"]:
        for c in s["verify"]:
            why = check_command(c)
            if why:
                problems.append(f"{s['id']}: verify `{c}` {why}")
        for d in s["depends"]:
            if d not in ids:
                problems.append(f"{s['id']}: depends on unknown {d}")
        if s["owner"] not in ("agent", "human"):
            problems.append(f"{s['id']}: owner must be agent or human")
        if not s["actions"]:
            problems.append(f"{s['id']}: no actions")
    return problems


def cmd_sync(p: Project, a) -> int:
    plan = load(p)
    if not md_path(p).is_file():
        print("ERROR: no Markdown plan to read.", file=sys.stderr)
        return 1
    before = content_hash(plan)
    md_text = md_path(p).read_text(encoding="utf-8")
    plan["steps"] = parse_md(md_text, plan)
    plan["meta"]["mdSha"] = _sha(md_text)  # the edits are now taken over: the view may be re-rendered
    bad = validate(plan)
    if bad:
        print("The edited plan is invalid:\n  " + "\n  ".join(bad), file=sys.stderr)
        return 1
    if content_hash(plan) != before and plan["meta"].get("approved"):
        plan["meta"]["approved"] = None
        for s in plan["steps"]:
            if s["status"] in ("todo", "in-progress"):
                s["status"] = "proposed"
        print("The plan changed after approval: the approval was cleared. Approve again.")
    save(p, plan)
    print(f"plan synced: {len(plan['steps'])} step(s).")
    return 0


# ---- editing through the CLI ------------------------------------------------------------------------------------------------------------
def _renumber_safe(plan: dict) -> str:
    n = max([int(s["id"].split("-")[1]) for s in plan["steps"]] + [0]) + 1
    return f"S-{n:03d}"


def cmd_edit(p: Project, a) -> int:
    plan = load(p)
    cmd = a.command
    if cmd == "add":
        if a.verify:
            for v in a.verify:
                why = check_command(v)
                if why:
                    print(f"ERROR: verify `{v}` {why}", file=sys.stderr)
                    return 1
        s = step(_renumber_safe(plan), dict(title=a.title, skill=None, owner=a.owner, priority=a.priority, effort="?", decision=None, research=None,
                                            actions=a.action or ["(describe the action)"], verify=a.verify or []), [])
        idx = next((i + 1 for i, x in enumerate(plan["steps"]) if x["id"] == a.after), len(plan["steps"]) - 1)
        plan["steps"].insert(idx, s)
        print(f"added {s['id']}")
    elif cmd == "remove":
        plan["steps"] = [s for s in plan["steps"] if s["id"] != a.step]
        for s in plan["steps"]:
            s["depends"] = [d for d in s["depends"] if d != a.step]
        print(f"removed {a.step}")
    elif cmd == "move":
        s = next((x for x in plan["steps"] if x["id"] == a.step), None)
        if not s:
            print("ERROR: unknown step", file=sys.stderr)
            return 1
        plan["steps"].remove(s)
        idx = next((i + 1 for i, x in enumerate(plan["steps"]) if x["id"] == a.after), 0)
        plan["steps"].insert(idx, s)
    elif cmd == "set":
        s = next((x for x in plan["steps"] if x["id"] == a.step), None)
        if not s:
            print("ERROR: unknown step", file=sys.stderr)
            return 1
        for kv in a.assign:
            k, _, v = kv.partition("=")
            if k not in ("title", "owner", "priority", "effort", "why", "risk", "skill"):
                print(f"ERROR: cannot set '{k}' (use the Markdown for actions, verify, depends)", file=sys.stderr)
                return 1
            s[k] = v
    bad = validate(plan)
    if bad:
        print("\n".join(bad), file=sys.stderr)
        return 1
    if plan["meta"].get("approved") and content_hash(plan) != plan["meta"]["hash"]:
        plan["meta"]["approved"] = None
        print("The plan changed after approval: the approval was cleared. Approve again.")
    save(p, plan)
    return 0


def cmd_approve(p: Project, a) -> int:
    plan = load(p)
    if md_path(p).is_file():
        steps = parse_md(md_path(p).read_text(encoding="utf-8"), plan)
        if [s["id"] for s in steps] != [s["id"] for s in plan["steps"]] or content_hash({"steps": steps}) != content_hash(plan):
            print("ERROR: the Markdown plan differs from the saved plan: run `sync` first so you approve exactly what you edited.", file=sys.stderr)
            return 1
    phrase = f"I APPROVE PLAN {p.slug}"
    if a.confirm != phrase or not a.by:
        print(f"ERROR: the person must type exactly: {phrase} (and give --by NAME).", file=sys.stderr)
        return 1
    bad = validate(plan)
    if bad:
        print("\n".join(bad), file=sys.stderr)
        return 1
    plan["meta"]["approved"] = {"by": a.by, "at": now_iso()}
    plan["meta"]["hash"] = content_hash(plan)
    for s in plan["steps"]:
        if s["status"] == "proposed":
            s["status"] = "todo"
    save(p, plan)
    print(f"approved by {a.by}: {len(plan['steps'])} step(s). The agent now follows the plan with `next`.")
    return 0


# ---- running ----------------------------------------------------------------------------------------------------------------------------
def _gate(plan: dict) -> str | None:
    if not plan["meta"].get("approved"):
        return "the plan is not approved"
    if content_hash(plan) != plan["meta"]["hash"]:
        return "the plan was edited after approval: sync and approve again"
    return None


def _get(plan: dict, sid: str) -> dict:
    s = next((x for x in plan["steps"] if x["id"] == sid), None)
    if not s:
        raise SystemExit(f"ERROR: unknown step {sid}")
    return s


def blocker(plan: dict, s: dict) -> str | None:
    """Why this step cannot start now (None = it can)."""
    done = {x["id"] for x in plan["steps"] if x["status"] in TERMINAL}
    waiting = [d for d in s["depends"] if d not in done]
    if waiting:
        return f"dependency not done: {', '.join(waiting[:5])}"
    r = s.get("research") or {}
    if r.get("required") and not r.get("sources"):
        return f"RESEARCH FIRST: {r.get('topic')}. Use the camunda-docs skill / official migration docs / web search, then `research {s['id']} --source <url> --note <finding>`"
    d = s.get("decision")
    if d and not d.get("answer") and s["owner"] == "agent":
        return f"DECISION NEEDED from the person: {d['question']} Ask, then `decide {s['id']} --answer ... --by NAME`"
    if d and not d.get("answer") and s["owner"] == "human":
        return f"DECISION NEEDED from the person: {d['question']}"
    return None


def cmd_next(p: Project, a) -> int:
    plan = load(p)
    why = _gate(plan)
    if why:
        print(json.dumps({"state": "halt", "reason": why}))
        return 2
    for s in plan["steps"]:
        if s["status"] in TERMINAL:
            continue
        if s["status"] == "failed":
            print(json.dumps({"state": "halt", "step": s["id"], "reason": f"{s['id']} FAILED after {s['attempts']} attempt(s): {(s.get('evidence') or {}).get('tail', '')[:300]}. Stop and tell the person."}))
            return 2
        b = blocker(plan, s)
        if b:
            s["status"] = "needs-research" if b.startswith("RESEARCH") else ("needs-decision" if b.startswith("DECISION") else s["status"])
            save(p, plan)
            print(json.dumps({"state": "halt", "step": s["id"], "reason": b}))
            return 2
        if s["owner"] == "human":
            print(json.dumps({"state": "halt", "step": s["id"], "reason": f"HUMAN STEP {s['id']}: {s['title']}. The person does: {s['actions']}. Then `done {s['id']} --by NAME --note ...`."}))
            return 2
        s["status"] = "in-progress" if s["status"] in ("todo", "needs-research", "needs-decision") else s["status"]
        save(p, plan)
        print(json.dumps({"state": "step", "step": {k: s[k] for k in ("id", "title", "skill", "covers", "why", "actions", "verify", "attempts")},
                          "rules": "Follow the actions exactly. If anything is unclear or a source is missing: `ask` or research, do not guess. Then `done`."}, indent=2))
        return 0
    print(json.dumps({"state": "complete", "reason": "every step is done, accepted or retired. Run `finish`."}))
    return 0


def cmd_start(p: Project, a) -> int:
    plan = load(p)
    why = _gate(plan)
    if why:
        print(f"ERROR: {why}", file=sys.stderr)
        return 1
    s = _get(plan, a.step)
    b = blocker(plan, s)
    if b:
        print(f"HALT: {b}", file=sys.stderr)
        return 2
    s["status"] = "in-progress"
    save(p, plan)
    print(f"{s['id']} in progress")
    return 0


def cmd_research(p: Project, a) -> int:
    plan = load(p)
    s = _get(plan, a.step)
    if not re.match(r"^(https?://|file:|docs/|\.claude/)", a.source) or not (a.note or "").strip():
        print("ERROR: give a real source (URL or repository path) and a note saying what it established.", file=sys.stderr)
        return 1
    s.setdefault("research", {"required": True, "topic": "", "sources": []}).setdefault("sources", []).append({"source": a.source, "note": a.note, "at": now_iso()})
    if s["status"] == "needs-research":
        s["status"] = "todo"
    save(p, plan)
    print(f"recorded source for {s['id']} ({len(s['research']['sources'])} total)")
    return 0


def cmd_ask(p: Project, a) -> int:
    plan = load(p)
    s = _get(plan, a.step)
    s["decision"] = {"question": a.question, "answer": None, "by": None, "at": None, "source": "agent"}
    s["status"] = "needs-decision"
    save(p, plan)
    print(f"{s['id']} waits for the person: {a.question}\nSTOP the run and ask them. Do not continue with another step.")
    return 2


def cmd_decide(p: Project, a) -> int:
    plan = load(p)
    s = _get(plan, a.step)
    if not (a.answer and a.by):
        print("ERROR: --answer and --by (the person) are required; quote their words.", file=sys.stderr)
        return 1
    s["decision"] = {**(s.get("decision") or {"question": "?"}), "answer": a.answer, "by": a.by, "at": now_iso()}
    if s["status"] == "needs-decision":
        s["status"] = "todo"
    save(p, plan)
    print(f"decision recorded for {s['id']}")
    return 0


def run_verify(p: Project, cmds: list[str]) -> tuple[bool, list[dict]]:
    results, ok = [], True
    for c in cmds:
        why = check_command(c)
        if why:
            results.append({"cmd": c, "exit": 126, "tail": why})
            ok = False
            continue
        argv = shlex.split(c, posix=True)
        if argv[0] == "python":
            argv[0] = sys.executable
        t0 = time.time()
        try:
            done = subprocess.run(argv, cwd=Path(__file__).resolve().parents[4], capture_output=True, text=True, timeout=1800)
            code, out = done.returncode, done.stdout + done.stderr
        except (OSError, subprocess.TimeoutExpired) as e:
            code, out = 127, str(e)
        results.append({"cmd": c, "exit": code, "tail": redact(out)[-1200:], "seconds": round(time.time() - t0, 1)})
        ok &= code == 0
    return ok, results


def cmd_done(p: Project, a) -> int:
    plan = load(p)
    why = _gate(plan)
    if why:
        print(f"ERROR: {why}", file=sys.stderr)
        return 1
    s = _get(plan, a.step)
    b = blocker(plan, s)
    if b:
        print(f"HALT: {b}", file=sys.stderr)
        return 2
    if s["owner"] == "human" and not a.by:
        print("ERROR: a human step is closed with --by NAME and --note (what was done).", file=sys.stderr)
        return 1
    ok, results = run_verify(p, s["verify"])
    ev = {"step": s["id"], "at": now_iso(), "results": results, "by": a.by, "note": a.note}
    d = p.root / ".camunda-migration" / "remediation"
    write_json(d / f"{s['id']}.json", ev)
    s["evidence"] = {"ok": ok, "at": ev["at"], "tail": results[-1]["tail"][-300:] if results else "", "by": a.by}
    if ok:
        if not s["verify"] and not (a.by and a.note):
            print("ERROR: a step with no verify command needs --by and --note.", file=sys.stderr)
            return 1
        s["status"] = "done"
        save(p, plan)
        print(f"{s['id']} DONE ({len(results)} check(s) passed)")
        return 0
    s["attempts"] += 1
    s["status"] = "failed" if s["attempts"] >= MAX_ATTEMPTS else "in-progress"
    save(p, plan)
    for r in results:
        if r["exit"] != 0:
            print(f"FAILED exit {r['exit']}: {r['cmd']}\n{r['tail'][-600:]}")
    print(f"{s['id']} not done (attempt {s['attempts']}/{MAX_ATTEMPTS})." + (" Status FAILED: STOP and tell the person." if s["status"] == "failed" else " Fix the cause and run `done` again."))
    return 1


def cmd_accept(p: Project, a) -> int:
    plan = load(p)
    s = _get(plan, a.step)
    if not (a.by and (a.reason or "").strip()):
        print("ERROR: --by NAME and --reason (the person's words) are required.", file=sys.stderr)
        return 1
    s["status"] = "retired" if a.retire else "accepted"
    s["notes"].append({"at": now_iso(), "by": a.by, "reason": a.reason, "kind": s["status"]})
    save(p, plan)
    print(f"{s['id']} {s['status']} by {a.by}")
    return 0


def cmd_status(p: Project, a) -> int:
    plan = load(p)
    from collections import Counter
    c = Counter(s["status"] for s in plan["steps"])
    print(f"approved: {plan['meta'].get('approved') or 'NO'}")
    print("  ".join(f"{k}: {v}" for k, v in sorted(c.items())))
    for s in plan["steps"]:
        print(f"{s['id']} {s['priority']} {s['owner']:5} {s['status']:15} {s['title'][:90]}")
    return 0


def cmd_finish(p: Project, a) -> int:
    plan = load(p)
    open_ = [s for s in plan["steps"] if s["status"] not in TERMINAL]
    if open_:
        print(f"NOT FINISHED: {len(open_)} step(s) open: {', '.join(s['id'] for s in open_[:10])}", file=sys.stderr)
        return 1
    now = before_counts(p)
    plan["meta"]["completedAt"], plan["meta"]["after"] = now_iso(), now
    save(p, plan)
    b = plan["meta"]["before"]
    acc = [s for s in plan["steps"] if s["status"] in ("accepted", "retired")]
    print(f"Before: {b['full']} full / {b['partial']} partial / {b['notConverted']} not converted; gate {b['gate']}\nAfter:  {now['full']} full / {now['partial']} partial / {now['notConverted']} not converted; gate {now['gate']}")
    print(f"{len(acc)} step(s) accepted or retired by a person instead of fixed. Regenerate the outcome report now (outcome_report.py generate).")
    return 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["generate", "show", "status", "sync", "add", "remove", "move", "set", "approve", "next", "start", "research", "ask", "decide", "done", "accept", "finish"])
    ap.add_argument("step", nargs="?")
    ap.add_argument("assign", nargs="*")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--title")
    ap.add_argument("--after")
    ap.add_argument("--owner", default="agent")
    ap.add_argument("--priority", default="P2")
    ap.add_argument("--action", action="append")
    ap.add_argument("--verify", action="append")
    ap.add_argument("--by")
    ap.add_argument("--confirm")
    ap.add_argument("--note")
    ap.add_argument("--source")
    ap.add_argument("--question")
    ap.add_argument("--answer")
    ap.add_argument("--reason")
    ap.add_argument("--retire", action="store_true")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    if a.command in ("add",) and not a.title:
        print("ERROR: --title is required", file=sys.stderr)
        return 1
    table = {"generate": cmd_generate, "status": cmd_status, "sync": cmd_sync, "approve": cmd_approve, "next": cmd_next, "start": cmd_start,
             "research": cmd_research, "ask": cmd_ask, "decide": cmd_decide, "done": cmd_done, "accept": cmd_accept, "finish": cmd_finish}
    if a.command == "show":
        print(render(load(p)))
        return 0
    if a.command in ("add", "remove", "move", "set"):
        return cmd_edit(p, a)
    return table[a.command](p, a)


if __name__ == "__main__":
    sys.exit(main())
