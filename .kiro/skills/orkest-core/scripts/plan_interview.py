"""The planning interview: every question a plan needs answered is asked of the person before the plan is written, one at a time.

The ledger lives in the project (`<project>/.agents/plan-interview-<stage>.json`) and is the evidence that the interview happened. A plan stage cannot
register a version until the ledger is complete (.claude/skills/orkest-core/scripts/generation-state/engine.js checks it), so a plan never reaches review with questions
still waiting for an answer.

    plan_interview.py add      --project P --stage S --id Q1 --topic T --question Q --recommended R --best-practice B [--option O]... [--why W] [--blocking] [--source REF]...
    plan_interview.py next     --project P --stage S [--json]     the next open question, ready to put to the person ("NONE" when nothing is open)
    plan_interview.py answer   --project P --stage S --id Q1 --answer A --source user|recommended --quote "the person's own words" [--chat <.studio-chat.jsonl>]
    plan_interview.py defer    --project P --stage S --id Q1 --reason R --quote "the person's own words"     (only a question that is not blocking)
    plan_interview.py status   --project P --stage S              exit 0 when nothing is open, 1 when something is
    plan_interview.py complete --project P --stage S [--reason R] [--quote Q]   exit 1 while something is open; R is required when there were no questions, and while Studio is in place so is Q (the person's own words)
    plan_interview.py render   --project P --stage S              the decisions as Markdown, for the plan

An answer is recorded only with `--quote`, the person's own words, so the record shows what they said and not what was assumed. Adding a question to a
completed interview reopens it.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import project_paths as pp  # noqa: E402

SOURCES = ("user", "recommended")


def _path(project: str, stage: str) -> Path:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", stage):
        sys.exit(f"The stage name '{stage}' is not a plain stage id.")
    return Path(project) / pp.STATE_DIR / f"plan-interview-{stage}.json"


def _load(project: str, stage: str) -> dict:
    p = _path(project, stage)
    if p.exists():
        return json.loads(p.read_text(encoding="utf-8"))
    return {"schema": 1, "stage": stage, "status": "open", "completedAt": None, "questions": []}


def _save(project: str, data: dict) -> None:
    p = _path(project, data["stage"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _find(data: dict, qid: str) -> dict:
    for q in data["questions"]:
        if q["id"] == qid:
            return q
    sys.exit(f"There is no question {qid} in this interview.")


def _pending(data: dict) -> list:
    return [q for q in data["questions"] if q["status"] == "pending"]


def _need(value, name: str) -> str:
    if not (value or "").strip():
        sys.exit(f"{name} is required: a question without it cannot be put to the person properly.")
    return value.strip()


def cmd_add(a) -> int:
    data = _load(a.project, a.stage)
    if any(q["id"] == a.id for q in data["questions"]):
        sys.exit(f"Question {a.id} already exists.")
    data["questions"].append({
        "id": a.id, "topic": a.topic or "", "question": _need(a.question, "--question"), "why": a.why or "", "options": a.option or [],
        "recommended": _need(a.recommended, "--recommended"), "bestPractice": _need(a.best_practice, "--best-practice"),
        "blocking": bool(a.blocking), "sources": a.source or [], "status": "pending", "answer": None, "answerSource": None,
        "quote": None, "answeredAt": None, "deferReason": None,
        **({"check": a.check} if a.check else {}), **({"covers": list(a.covers)} if a.covers else {}),
    })
    data["status"], data["completedAt"] = "open", None
    _save(a.project, data)
    print(f"Added {a.id}. Open questions: {len(_pending(data))}.")
    return 0


def cmd_next(a) -> int:
    data = _load(a.project, a.stage)
    todo = _pending(data)
    if not todo:
        print(json.dumps({"next": None}) if a.json else "NONE")
        return 0
    # Blocking questions first, then in the order they were added.
    q = sorted(todo, key=lambda x: not x["blocking"])[0]
    if a.json:
        print(json.dumps(q, indent=2, ensure_ascii=False))
        return 0
    answered = len(data["questions"]) - len(todo)
    print(f"Question {answered + 1} of {len(data['questions'])}{' (blocking)' if q['blocking'] else ''}: {q['topic'] or q['id']}")
    print(q["question"])
    if q["why"]:
        print(f"Why it matters: {q['why']}")
    for i, o in enumerate(q["options"], 1):
        print(f"  {i}. {o}")
    print(f"Recommended: {q['recommended']}")
    print(f"Best practice: {q['bestPractice']}")
    print(f"(id {q['id']})")
    return 0


def _squash(s: str) -> str:
    return " ".join(re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", s or "").lower()).split())


MIN_WORDS = 3


def _quote_in_message(wanted: str, text: str) -> bool:
    """A quote counts only when it equals the WHOLE message, or one WHOLE SENTENCE of it of at least three words (a fragment can flip a meaning:
    "use single sign on" inside "Please do not use single sign on"). Sentences are cut at . ! ? and line ends BEFORE squashing: the same rule as signed_chat.js."""
    if not wanted:
        return False
    if _squash(text) == wanted:
        return True
    return len(wanted.split()) >= MIN_WORDS and any(_squash(s) == wanted for s in re.split(r"[.!?\r\n]+", text))


def _check_quote(quote: str, chat) -> None:
    """With --chat <jsonl> (Studio's .studio-chat.jsonl), the quote must be found in a message the person typed (same squashing as Studio's Pega check)."""
    if not chat:
        return
    try:
        lines = Path(chat).read_text(encoding="utf-8").splitlines()
    except OSError as e:
        sys.exit(f"--chat {chat} could not be read ({e.strerror}), so the quote cannot be verified.")
    said = []
    for ln in lines:
        try:
            ev = json.loads(ln).get("event") or {}
        except (ValueError, AttributeError):
            continue
        if ev.get("type") == "message" and ev.get("role") == "user" and isinstance(ev.get("text"), str):
            said.append(ev["text"])
    wanted = _squash(quote)
    if not any(_quote_in_message(wanted, m) for m in said):
        sys.exit("The quote was not found in the person's chat messages, so it is not recorded. A quote must be a whole message, or a whole sentence of at least three words: a piece of a sentence can mean the opposite. Record only what the person actually typed.")


SIGNED_CHAT = Path(__file__).resolve().parent / "signed_chat.js"


def _find_node():
    """The node program, WITHOUT trusting PATH first: an agent can put its own `node` first on PATH. On Linux (the protected environment) the system locations
    come first; on Windows the standard install folder. PATH is the last resort, and is a residual risk outside the protected environment (see signed_chat.js keyFileFor)."""
    fixed = ["C:/Program Files/nodejs/node.exe"] if os.name == "nt" else ["/usr/local/bin/node", "/usr/bin/node"]
    for candidate in fixed:
        if os.path.isfile(candidate):
            return candidate
    return shutil.which("node")


def _node(*args: str):
    """Runs .claude/skills/orkest-core/scripts/signed_chat.js; None when node cannot be run."""
    node = _find_node()
    if not node:
        return None
    try:
        return subprocess.run([node, str(SIGNED_CHAT), *args], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        return None


SIGNED_OFF = 3  # signed_chat.js verify: Studio's key is not in place, so signed messages are not required


def _chat_file(project: str):
    """The chat log Studio keeps for the project, or None when the BRD folder is not named (the check then fails, it is never skipped)."""
    brd = os.environ.get("BRD_DIR") or pp._FILE.get("brdDir")
    if not brd:
        return None
    folder = Path(brd)
    folder = folder if folder.is_absolute() else pp._ROOT / folder
    return folder / Path(project).resolve().name / ".studio-chat.jsonl"


def _project_is_signed(project: str) -> bool:
    """True when Studio attested the project (its attestation file exists): a missing key must then block, not switch the check off.
    Only the file's presence is used here (the key that could verify it is the one that is missing); the engine verifies its signature."""
    return (Path(project) / pp.STATE_DIR / "studio-attestation.json").is_file()


def _signed_on(project: str) -> bool:
    """True when Studio's key is in place or the project was attested; when that cannot be told (no node) the answer is yes, so nothing is skipped."""
    r = _node("status")
    return r is None or r.returncode == 0 or _project_is_signed(project)


def _used_seqs(data: dict, current_id: str) -> list:
    return [o["quoteSeq"] for o in data["questions"] if o["id"] != current_id and o.get("status") in ("answered", "deferred") and o.get("quoteSeq") is not None]


def _verify_quote(a, quote: str, exclude_seqs: list | None = None) -> dict:
    """The fields that show how the quote was checked; empty when signed mode is off (then --chat behaves as before).

    The one check is `node signed_chat.js verify`: exit 3 = signed mode is off, exit 0 = accepted, anything else (a crash, no node, an unreadable answer) refuses.
    """
    slug = Path(a.project).resolve().name
    chat = _chat_file(a.project)
    cmd = ["verify", "--chat", str(chat) if chat else "", "--slug", slug, "--quote", quote]
    if exclude_seqs:
        cmd.extend(["--exclude-seqs", ",".join(str(s) for s in exclude_seqs)])
    r = _node(*cmd)
    if r is None:
        sys.exit("The check that the person's words were signed by Studio could not be run (node is not available), so the answer is not recorded.")
    if r.returncode == SIGNED_OFF:
        if _project_is_signed(a.project):
            sys.exit("This project was made while Studio's key was in place, but the key cannot be found now, so the answer is not recorded.")
        _check_quote(quote, a.chat)
        return {}
    if r.returncode != 0:
        why = (r.stderr or "").strip() or "the check failed"
        sys.exit(f"The answer is not recorded: the quote is not inside a message Studio signed ({why}). Put the question to the person in Studio and record only what they typed there.")
    try:
        return {"quoteVerified": "studio-signed", "quoteSeq": int(json.loads(r.stdout)["seq"])}
    except (ValueError, KeyError, TypeError):
        sys.exit("The signed-message check gave an answer that could not be read, so the answer is not recorded.")


ACCEPT_ALL_FILE = pp._ROOT / "configuration" / "interview-accept-all.json"


def _accept_all_phrases() -> set:
    """The replies that accept every recommendation at once (configuration/interview-accept-all.json), squashed; empty when the file cannot be read, so nothing is then accepted as accept-all."""
    try:
        return {_squash(x) for x in json.loads(ACCEPT_ALL_FILE.read_text(encoding="utf-8")).get("phrases", []) if isinstance(x, str) and _squash(x)}
    except (OSError, ValueError, AttributeError):
        return set()


def _is_accept_all(quote: str) -> bool:
    return _squash(quote) in _accept_all_phrases()


def _whole_message_is_accept_all(a, proof: dict, quote: str) -> bool:
    """Accept-all must be the WHOLE message. Signed: the message with that number is read from the chat log; unsigned: the quote itself is compared."""
    if not _is_accept_all(quote):
        return False
    if "quoteSeq" not in proof:
        return True
    chat = _chat_file(a.project)
    try:
        lines = chat.read_text(encoding="utf-8").splitlines() if chat else []
    except OSError:
        return False
    for ln in lines:
        try:
            item = json.loads(ln)
        except ValueError:
            continue
        ev = item.get("event") or {}
        if item.get("seq") == proof["quoteSeq"] and isinstance(ev.get("text"), str):
            return _squash(ev["text"]) in _accept_all_phrases()
    return False


def _same_message(other: dict, proof: dict, quote: str) -> bool:
    if proof.get("quoteSeq") is not None and other.get("quoteSeq") is not None:
        # One message may back several questions when each quotes its own sentence of it; the same words backing several is refused.
        return proof["quoteSeq"] == other["quoteSeq"] and _squash(other.get("quote") or "") == _squash(quote)
    return _squash(other.get("quote") or "") == _squash(quote)


def _one_message_one_question(data: dict, q: dict, proof: dict, quote: str, accept_all: bool) -> None:
    """One message backs at most one question, unless it is an accept-all reply: a single "yes" cannot stand for different decisions."""
    if accept_all:
        return
    for other in data["questions"]:
        if other["id"] != q["id"] and other["status"] in ("answered", "deferred") and _same_message(other, proof, quote):
            sys.exit(f"The answer is not recorded: this message of the person already backs question {other['id']}. One message answers one question; "
                     "ask this question on its own and record the person's reply to it (only an explicit accept-all reply may cover several).")


def cmd_answer(a) -> int:
    data = _load(a.project, a.stage)
    q = _find(data, a.id)
    quote = _need(a.quote, "--quote (the person's own words)")
    if a.source == "recommended" and (a.answer or "").strip() and _squash(a.answer) != _squash(q["recommended"]):
        sys.exit("A recommended answer is the recommendation itself; if the person chose something else, record source user and their words.")
    proof = _verify_quote(a, quote, _used_seqs(data, q["id"]))
    accept_all = _whole_message_is_accept_all(a, proof, quote)
    if _is_accept_all(quote) and not accept_all:
        sys.exit("The answer is not recorded: an accept-all reply must be the whole message of the person, and this one holds more than that.")
    if accept_all and a.source != "recommended":
        sys.exit("The answer is not recorded: an accept-all reply stands only for the recommendations; record source recommended with the recommendation itself.")
    _one_message_one_question(data, q, proof, quote, accept_all)
    # With Studio's signature in play the answer must be written out: it is what the plan will carry, so it cannot be left to a default the person never read.
    if proof and not (a.answer or "").strip():
        sys.exit("--answer is required: write down the decision the person gave, so the plan holds what they said.")
    answer = a.answer if (a.answer or "").strip() else (q["recommended"] if a.source == "recommended" else "")
    q.update(status="answered", answer=_need(answer, "--answer"), answerSource=a.source, quote=quote, answeredAt=_now(), deferReason=None, **proof)
    _save(a.project, data)
    print(f"Recorded {a.id}. Open questions: {len(_pending(data))}.")
    return 0


def cmd_defer(a) -> int:
    data = _load(a.project, a.stage)
    q = _find(data, a.id)
    if q["blocking"]:
        sys.exit(f"{a.id} is a blocking question: the plan cannot be written without an answer, so it cannot be put off.")
    quote = _need(a.quote, "--quote (the person's own words)")
    proof = _verify_quote(a, quote, _used_seqs(data, q["id"]))
    if _is_accept_all(quote):
        sys.exit("The answer is not recorded: putting a question off needs the person's own reason, not an accept-all reply.")
    _one_message_one_question(data, q, proof, quote, False)
    q.update(status="deferred", answer=q["recommended"], answerSource="user", quote=a.quote,
             answeredAt=_now(), deferReason=_need(a.reason, "--reason"), **proof)
    _save(a.project, data)
    print(f"{a.id} put off by the person; the plan will carry the recommendation as an assumption. Open questions: {len(_pending(data))}.")
    return 0


def cmd_status(a) -> int:
    data = _load(a.project, a.stage)
    todo = _pending(data)
    print(f"{data['stage']}: {len(data['questions']) - len(todo)} of {len(data['questions'])} answered, {len(todo)} open, interview {data['status']}.")
    for q in todo:
        print(f"  open {q['id']}{' (blocking)' if q['blocking'] else ''}: {q['question']}")
    return 1 if todo else 0


def _uncovered_candidates(project: str, stage: str, data: dict) -> list:
    """Candidates of the Pega conversion report (Studio writes <project>/.agents/plan-candidates-<stage>.json) that no question names in `check` or `covers`. None without the file."""
    try:
        wanted = json.loads((Path(project) / pp.STATE_DIR / f"plan-candidates-{stage}.json").read_text(encoding="utf-8")).get("candidates") or []
    except (OSError, ValueError, AttributeError):
        return []
    named = set()
    for q in data["questions"]:
        if q.get("check"):
            named.add(q["check"])
        named.update(q.get("covers") or [])
    return [c for c in wanted if isinstance(c, dict) and c.get("id") and c["id"] not in named]


def cmd_complete(a) -> int:
    data = _load(a.project, a.stage)
    todo = _pending(data)
    missing = _uncovered_candidates(a.project, a.stage, data)
    if missing:
        print(f"Not complete: {len(missing)} open point(s) of the Pega conversion report have no question ({', '.join(c['id'] for c in missing)}). Add a question for each with --check <id> (or --covers), ask it, then complete.")
        return 1
    if todo:
        print(f"Not complete: {len(todo)} question(s) are still open ({', '.join(q['id'] for q in todo)}). Ask them, one at a time, first.")
        return 1
    if not data["questions"]:
        if not (a.reason or "").strip():
            print("There were no questions. Say why with --reason (for example: the sources settle every decision), so the plan can state it.")
            return 1
        data["noQuestionsReason"] = a.reason.strip()
        # Under Studio's signatures an empty interview stands only with the person's own words agreeing that no question was needed, checked like an answer.
        if _signed_on(a.project):
            quote = (a.quote or "").strip()
            if not quote:
                print("There were no questions. While Studio is in place, ask the person in Studio whether any decision is open, then pass their own words with --quote (a whole message, or a whole sentence of at least three words).")
                return 1
            proof = _verify_quote(a, quote)
            data["noQuestionsQuote"], data["noQuestionsQuoteSeq"] = quote, proof.get("quoteSeq")
    data["status"], data["completedAt"] = "complete", _now()
    _save(a.project, data)
    print(f"Interview complete: {len(data['questions'])} question(s) decided.")
    return 0


def cmd_render(a) -> int:
    data = _load(a.project, a.stage)
    if not data["questions"]:
        print(f"No decisions were needed: {data.get('noQuestionsReason', 'the sources settle every decision.')}")
        return 0
    print("| # | Decision | Chosen | How it was decided | Best practice behind the recommendation |")
    print("|---|----------|--------|--------------------|------------------------------------------|")
    cell = lambda s: (s or "").replace("|", "\\|").replace("\n", " ")
    for i, q in enumerate(data["questions"], 1):
        how = {"user": "The person chose it", "recommended": "The person accepted the recommendation"}.get(q["answerSource"] or "", "Not decided")
        if q["status"] == "deferred":
            how = f"Put off by the person ({cell(q['deferReason'])}); the recommendation is the assumption"
        print(f"| {i} | {cell(q['topic'] or q['question'])} | {cell(q['answer'])} | {how} | {cell(q['bestPractice'])} |")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--project", required=True)
        p.add_argument("--stage", required=True)
        return p

    p = common(sub.add_parser("add"))
    for f in ("--id", "--question", "--recommended", "--best-practice"):
        p.add_argument(f, required=True)
    p.add_argument("--topic")
    p.add_argument("--why")
    p.add_argument("--option", action="append")
    p.add_argument("--source", action="append")
    p.add_argument("--blocking", action="store_true")
    p.add_argument("--check", help="the id of the Pega conversion-report candidate this question settles (plan-candidates-<stage>.json)")
    p.add_argument("--covers", action="append", help="another candidate id this one question also settles (repeatable)")
    p.set_defaults(fn=cmd_add)
    p = common(sub.add_parser("next"))
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_next)
    p = common(sub.add_parser("answer"))
    p.add_argument("--id", required=True)
    p.add_argument("--answer", default="")
    p.add_argument("--source", required=True, choices=SOURCES)
    p.add_argument("--quote", default="")
    p.add_argument("--chat", help="optional chat log (.studio-chat.jsonl): the quote must appear in a message the person typed")
    p.set_defaults(fn=cmd_answer)
    p = common(sub.add_parser("defer"))
    p.add_argument("--id", required=True)
    p.add_argument("--reason", default="")
    p.add_argument("--quote", default="")
    p.add_argument("--chat", help="optional chat log (.studio-chat.jsonl): the quote must appear in a message the person typed")
    p.set_defaults(fn=cmd_defer)
    common(sub.add_parser("status")).set_defaults(fn=cmd_status)
    p = common(sub.add_parser("complete"))
    p.add_argument("--reason")
    p.add_argument("--quote", default="", help="with no questions, while Studio is in place: the person's own words agreeing that none were needed")
    p.add_argument("--chat", help="optional chat log (.studio-chat.jsonl), used only when Studio's key is not in place")
    p.set_defaults(fn=cmd_complete)
    common(sub.add_parser("render")).set_defaults(fn=cmd_render)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
