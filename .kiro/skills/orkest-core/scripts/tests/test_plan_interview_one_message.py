"""One recorded answer is one decision: a recommended answer is the recommendation itself, and one message of the person backs at most one question
unless it is an explicit accept-all reply (configuration/interview-accept-all.json). Checked unsigned (a plain quote) and signed (Studio's message number)."""
import json
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import plan_interview as pi  # noqa: E402
from test_plan_interview_signed import Studio  # noqa: E402

STAGE = "implementation-plan"
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="signed mode is checked with node")


def run(project, *args):
    return pi.main([args[0], "--project", str(project), "--stage", STAGE, *args[1:]])


def add(project, qid):
    return run(project, "add", "--id", qid, "--question", f"Question {qid}?", "--recommended", f"Recommendation {qid}", "--best-practice", "Best practice.")


def refused(project, *args):
    with pytest.raises(SystemExit) as e:
        run(project, *args)
    return str(e.value)


def ledger(project):
    return json.loads((Path(project) / ".agents" / f"plan-interview-{STAGE}.json").read_text(encoding="utf-8"))


def test_the_accept_all_phrases_are_read_from_the_configuration_file():
    assert pi._is_accept_all("Accept all recommendations!") and pi._is_accept_all("go with all the recommendations")
    assert not pi._is_accept_all("Please accept all recommendations except Q2")


# ---------------------------------------------------------------- unsigned mode (no Studio key): the same rules, on the quote itself

def test_unsigned_a_recommended_answer_must_be_the_recommendation(tmp_path):
    add(tmp_path, "Q1")
    assert "recommendation itself" in refused(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--answer", "Something else", "--quote", "yes go with that")
    assert run(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--answer", "recommendation q1", "--quote", "yes go with that") == 0


def test_unsigned_one_message_cannot_back_two_questions(tmp_path):
    add(tmp_path, "Q1")
    add(tmp_path, "Q2")
    assert run(tmp_path, "answer", "--id", "Q1", "--source", "user", "--answer", "A", "--quote", "yes that one is fine") == 0
    assert "already backs question Q1" in refused(tmp_path, "answer", "--id", "Q2", "--source", "user", "--answer", "B", "--quote", "Yes, that one is fine.")
    assert ledger(tmp_path)["questions"][1]["status"] == "pending"


def test_unsigned_an_accept_all_reply_may_back_several_recommended_answers(tmp_path):
    for qid in ("Q1", "Q2", "Q3"):
        add(tmp_path, qid)
    for qid in ("Q1", "Q2", "Q3"):
        assert run(tmp_path, "answer", "--id", qid, "--source", "recommended", "--quote", "Accept all recommendations") == 0
    assert [q["answer"] for q in ledger(tmp_path)["questions"]] == ["Recommendation Q1", "Recommendation Q2", "Recommendation Q3"]


def test_unsigned_an_accept_all_reply_cannot_carry_a_different_answer(tmp_path):
    add(tmp_path, "Q1")
    assert "recommendation itself" in refused(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--answer", "Own text", "--quote", "accept all recommendations")
    assert "accept-all" in refused(tmp_path, "answer", "--id", "Q1", "--source", "user", "--answer", "Own text", "--quote", "accept all recommendations")


def test_unsigned_defer_follows_the_same_rules(tmp_path):
    add(tmp_path, "Q1")
    add(tmp_path, "Q2")
    assert run(tmp_path, "defer", "--id", "Q1", "--reason", "later", "--quote", "put that off for now") == 0
    assert "already backs question Q1" in refused(tmp_path, "defer", "--id", "Q2", "--reason", "later", "--quote", "put that off for now")
    assert "accept-all" in refused(tmp_path, "defer", "--id", "Q2", "--reason", "later", "--quote", "accept all recommendations")


# ---------------------------------------------------------------- signed mode: the message number is the key

@needs_node
def test_signed_a_recommended_answer_must_be_the_recommendation(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    add(s.project, "Q1")
    s.say("Yes, the recommendation is fine", seq=1)
    assert "recommendation itself" in refused(s.project, "answer", "--id", "Q1", "--source", "recommended", "--answer", "Different", "--quote", "Yes, the recommendation is fine")


@needs_node
def test_signed_one_signed_message_cannot_back_two_questions(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    add(s.project, "Q1")
    add(s.project, "Q2")
    s.say("Yes, that is fine with me", seq=1)
    assert run(s.project, "answer", "--id", "Q1", "--source", "user", "--answer", "A", "--quote", "Yes, that is fine with me") == 0
    assert ledger(s.project)["questions"][0]["quoteSeq"] == 1
    assert "already backs question Q1" in refused(s.project, "answer", "--id", "Q2", "--source", "user", "--answer", "B", "--quote", "Yes, that is fine with me")


@needs_node
def test_signed_an_accept_all_message_backs_several_recommended_answers(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    for qid in ("Q1", "Q2"):
        add(s.project, qid)
    s.say("Use all recommendations", seq=1)
    for qid in ("Q1", "Q2"):
        assert run(s.project, "answer", "--id", qid, "--source", "recommended", "--answer", f"Recommendation {qid}", "--quote", "Use all recommendations") == 0
    assert {q["quoteSeq"] for q in ledger(s.project)["questions"]} == {1}


@needs_node
def test_signed_accept_all_with_a_non_recommended_answer_is_refused(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    add(s.project, "Q1")
    s.say("Use all recommendations", seq=1)
    assert "recommendation itself" in refused(s.project, "answer", "--id", "Q1", "--source", "recommended", "--answer", "Mine", "--quote", "Use all recommendations")
    assert "accept-all" in refused(s.project, "answer", "--id", "Q1", "--source", "user", "--answer", "Mine", "--quote", "Use all recommendations")


@needs_node
def test_signed_an_accept_all_sentence_inside_a_longer_message_is_not_accept_all(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    add(s.project, "Q1")
    add(s.project, "Q2")
    s.say("Accept all recommendations. But Q2 needs more thought.", seq=1)
    msg = refused(s.project, "answer", "--id", "Q1", "--source", "recommended", "--answer", "Recommendation Q1", "--quote", "Accept all recommendations")
    assert "whole message" in msg
