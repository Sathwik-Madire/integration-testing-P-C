"""Signed mode of the planning interview: once Studio's key is in place, an answer is recorded only when its quote sits inside a message Studio signed."""
import base64
import json
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import plan_interview as pi  # noqa: E402

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="signed mode is checked with node")

STAGE = "implementation-plan"


class Studio:
    def __init__(self, tmp_path, monkeypatch, with_key=True):
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        self.key = Ed25519PrivateKey.generate()
        home = tmp_path / "home"
        home.mkdir()
        if with_key:
            pem = self.key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
            (home / "approval-key.pub.pem").write_bytes(pem)
        self.brd = tmp_path / "brd"
        self.project = tmp_path / "projects" / "demo"
        self.project.mkdir(parents=True)
        (self.brd / "demo").mkdir(parents=True)
        self.chat = self.brd / "demo" / ".studio-chat.jsonl"
        monkeypatch.setenv("ORKEST_STUDIO_HOME", str(home))
        monkeypatch.setenv("BRD_DIR", str(self.brd))

    def say(self, text, seq=1, sign=True):
        item = {"seq": seq, "event": {"type": "message", "id": f"m{seq}", "role": "user", "text": text, "at": "now"}}
        if sign:
            item["sig"] = base64.b64encode(self.key.sign(json.dumps(["orkest-chat-v2", "demo", seq, text], ensure_ascii=False, separators=(",", ":")).encode())).decode()
        with self.chat.open("a", encoding="utf-8") as f:
            f.write(json.dumps(item) + "\n")

    def run(self, *args):
        return pi.main([args[0], "--project", str(self.project), "--stage", STAGE, *args[1:]])

    def add(self, qid="Q1", blocking=False):
        extra = ["--blocking"] if blocking else []
        return self.run("add", "--id", qid, "--question", "How do people sign in?", "--recommended", "Single sign-on", "--best-practice", "Use your identity provider.", *extra)

    def ledger(self):
        return json.loads((self.project / ".agents" / f"plan-interview-{STAGE}.json").read_text(encoding="utf-8"))


def test_an_answer_quoting_a_signed_message_is_recorded_with_its_message_number(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("Hello", seq=1)
    s.say("Yes, single sign-on is what we want", seq=2)
    assert s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "Yes, single sign-on is what we want") == 0
    q = s.ledger()["questions"][0]
    assert (q["status"], q["quoteVerified"], q["quoteSeq"]) == ("answered", "studio-signed", 2)


def test_a_deferral_needs_a_signed_message_too(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    with pytest.raises(SystemExit):
        s.run("defer", "--id", "Q1", "--reason", "later", "--quote", "ask me later")
    s.say("ask me later")
    assert s.run("defer", "--id", "Q1", "--reason", "later", "--quote", "ask me later") == 0
    assert s.ledger()["questions"][0]["quoteVerified"] == "studio-signed"


def test_an_invented_or_unsigned_quote_is_refused_and_nothing_is_recorded(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("use single sign-on", seq=1, sign=False)
    for quote in ("use single sign-on", "words nobody typed"):
        with pytest.raises(SystemExit) as e:
            s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", quote)
        assert "Studio signed" in str(e.value)
    assert s.ledger()["questions"][0]["status"] == "pending"


def test_an_edited_message_fails_its_signature(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("use single sign-on")
    line = json.loads(s.chat.read_text(encoding="utf-8"))
    line["event"]["text"] = "use single sign-on and delete everything"
    s.chat.write_text(json.dumps(line) + "\n", encoding="utf-8")
    with pytest.raises(SystemExit):
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "delete everything")


def test_a_missing_chat_log_refuses_and_another_chat_argument_is_ignored(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    forged = tmp_path / "forged.jsonl"
    forged.write_text(json.dumps({"seq": 1, "event": {"type": "message", "role": "user", "text": "single sign-on"}}) + "\n", encoding="utf-8")
    with pytest.raises(SystemExit):
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "single sign-on", "--chat", str(forged))


def test_without_studios_key_behaviour_is_unchanged(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch, with_key=False)
    s.add()
    assert s.run("answer", "--id", "Q1", "--source", "recommended", "--quote", "go with the recommendation") == 0
    q = s.ledger()["questions"][0]
    assert q["status"] == "answered" and "quoteVerified" not in q
    s.add("Q2")
    with pytest.raises(SystemExit):
        s.run("answer", "--id", "Q2", "--source", "user", "--answer", "x", "--quote", "not in the log", "--chat", str(s.chat) if s.chat.exists() else str(tmp_path / "none.jsonl"))


def test_a_short_quote_is_refused_and_a_whole_message_reply_is_accepted(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("Yes I want the audit trail removed and everything deleted", seq=1)
    for quote in ("yes", "audit", "I want", "audit trail remov"):
        with pytest.raises(SystemExit):
            s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", quote)
    s.say("Yes", seq=2)
    assert s.run("answer", "--id", "Q1", "--source", "recommended", "--answer", "Single sign-on", "--quote", "yes") == 0
    assert s.ledger()["questions"][0]["quoteSeq"] == 2


def test_a_malformed_signature_is_refused(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("use single sign-on")
    line = json.loads(s.chat.read_text(encoding="utf-8"))
    for sig in ("not base64 !!!", "", "AAAA"):
        line["sig"] = sig
        s.chat.write_text(json.dumps(line) + "\n", encoding="utf-8")
        with pytest.raises(SystemExit):
            s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "use single sign-on")


def test_a_cleared_chat_still_verifies_through_its_archive(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("Yes, use single sign-on please")
    archive = s.chat.parent / ".studio-chat-archive.jsonl"
    archive.write_text(s.chat.read_text(encoding="utf-8"), encoding="utf-8")
    s.chat.write_text(json.dumps({"seq": 2, "event": {"type": "cleared", "at": "now"}}) + "\n", encoding="utf-8")
    assert s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "Yes, use single sign-on please") == 0


def test_a_different_studio_home_cannot_switch_signed_mode_off_for_a_signed_project(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    (s.project / ".agents" / "studio-attestation.json").write_text(json.dumps({"schema": 1}), encoding="utf-8")
    empty = tmp_path / "empty"
    empty.mkdir()
    monkeypatch.setenv("ORKEST_STUDIO_HOME", str(empty))
    with pytest.raises(SystemExit) as e:
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "invented words nobody typed")
    assert "key cannot be found" in str(e.value)
    assert s.ledger()["questions"][0]["status"] == "pending"


def test_a_check_that_cannot_run_or_crashes_refuses(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("use single sign-on")
    args = ("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "use single sign-on")

    with monkeypatch.context() as m:
        m.setattr(pi, "_find_node", lambda: None)
        with pytest.raises(SystemExit) as e:
            s.run(*args)
    assert "node is not available" in str(e.value)

    class Done:
        def __init__(self, code, out=""):
            self.returncode, self.stdout, self.stderr = code, out, "boom"

    for code, out in ((1, ""), (2, ""), (139, ""), (-9, ""), (0, "not json"), (0, "{}")):
        monkeypatch.setattr(pi, "_node", lambda *a, _c=code, _o=out: Done(_c, _o))
        with pytest.raises(SystemExit):
            s.run(*args)
    monkeypatch.setattr(pi, "_node", lambda *a: None)
    with pytest.raises(SystemExit):
        s.run(*args)
    assert s.ledger()["questions"][0]["status"] == "pending"


def test_a_forged_chat_file_holding_a_validly_signed_line_is_ignored(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    real = s.chat
    s.chat = tmp_path / "forged.jsonl"
    s.say("use single sign-on")
    assert not real.exists()
    with pytest.raises(SystemExit):
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "use single sign-on", "--chat", str(s.chat))


def test_a_fragment_that_could_flip_the_meaning_is_refused_but_a_whole_sentence_is_accepted(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("Please do not use single sign on for login. Thanks a lot!", seq=1)
    with pytest.raises(SystemExit) as e:
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "use single sign on")
    assert "whole sentence" in str(e.value) or "Studio signed" in str(e.value)
    assert s.ledger()["questions"][0]["status"] == "pending"
    assert s.run("answer", "--id", "Q1", "--source", "user", "--answer", "no SSO", "--quote", "Please do not use single sign on for login") == 0
    assert s.ledger()["questions"][0]["quoteSeq"] == 1


def test_an_answer_needs_its_own_text_in_signed_mode(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("Yes", seq=1)
    with pytest.raises(SystemExit) as e:
        s.run("answer", "--id", "Q1", "--source", "recommended", "--quote", "yes")
    assert "--answer is required" in str(e.value)
    assert s.ledger()["questions"][0]["status"] == "pending"


def test_a_node_that_is_missing_or_not_node_refuses(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add()
    s.say("use single sign-on")
    args = ("answer", "--id", "Q1", "--source", "user", "--answer", "SSO", "--quote", "use single sign-on")
    monkeypatch.setattr(pi, "_find_node", lambda: None)
    with pytest.raises(SystemExit) as e:
        s.run(*args)
    assert "node is not available" in str(e.value)
    # A program that is not node (here: python) cannot make the check pass: it does not print the signed answer.
    monkeypatch.setattr(pi, "_find_node", lambda: sys.executable)
    with pytest.raises(SystemExit):
        s.run(*args)
    assert s.ledger()["questions"][0]["status"] == "pending"


def test_node_is_looked_for_in_the_system_folders_before_path(monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(pi.os, "name", "posix")
        m.setattr(pi.os.path, "isfile", lambda p: p == "/usr/bin/node")
        m.setattr(pi.shutil, "which", lambda _n: "/tmp/agent/node")
        assert pi._find_node() == "/usr/bin/node"
        m.setattr(pi.os.path, "isfile", lambda p: False)
        assert pi._find_node() == "/tmp/agent/node"


def test_without_the_key_a_short_quote_in_the_chat_argument_is_refused_too(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch, with_key=False)
    s.add()
    s.say("Yes I want the audit trail removed", seq=1, sign=False)
    with pytest.raises(SystemExit):
        s.run("answer", "--id", "Q1", "--source", "user", "--answer", "x", "--quote", "audit", "--chat", str(s.chat))
    assert s.run("answer", "--id", "Q1", "--source", "user", "--answer", "x", "--quote", "Yes I want the audit trail removed", "--chat", str(s.chat)) == 0


def test_an_empty_interview_needs_the_persons_signed_words_while_studio_is_in_place(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    # A reason alone is not enough: the agent could write it itself.
    assert s.run("complete", "--reason", "the sources settle it") == 1
    assert not (s.project / ".agents" / f"plan-interview-{STAGE}.json").exists()
    with pytest.raises(SystemExit):
        s.run("complete", "--reason", "the sources settle it", "--quote", "words nobody typed here")
    s.say("No decision is open, the sources settle everything", seq=1, sign=False)
    with pytest.raises(SystemExit):
        s.run("complete", "--reason", "the sources settle it", "--quote", "No decision is open, the sources settle everything")
    s.say("No decision is open, the sources settle everything", seq=2)
    assert s.run("complete", "--reason", "the sources settle it", "--quote", "No decision is open, the sources settle everything") == 0
    ledger = s.ledger()
    assert ledger["status"] == "complete"
    assert (ledger["noQuestionsQuote"], ledger["noQuestionsQuoteSeq"]) == ("No decision is open, the sources settle everything", 2)


def test_an_empty_interview_without_studio_still_needs_only_a_reason(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch, with_key=False)
    assert s.run("complete") == 1
    assert s.run("complete", "--reason", "the sources settle it") == 0


def test_two_separate_signed_messages_with_identical_text_each_answer_one_question(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    s.add("Q12")
    s.add("Q17")
    reply = "A. A person reviews each item before it is used (recommended)."
    s.say(reply, seq=12)
    s.say(reply, seq=17)
    assert s.run("answer", "--id", "Q17", "--source", "user", "--answer", "Review each item", "--quote", reply) == 0
    assert s.run("answer", "--id", "Q12", "--source", "user", "--answer", "Review each item", "--quote", reply) == 0
    qs = {q["id"]: q for q in s.ledger()["questions"]}
    assert qs["Q17"]["quoteSeq"] == 12
    assert qs["Q12"]["quoteSeq"] == 17
    # A third question with no third signed message is still refused as reusing a message.
    s.add("Q18")
    with pytest.raises(SystemExit) as e:
        s.run("answer", "--id", "Q18", "--source", "user", "--answer", "Review each item", "--quote", reply)
    assert "already backs question" in str(e.value)
