import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import plan_interview as pi  # noqa: E402

STAGE = "implementation-plan"


def run(tmp_path, *args):
    return pi.main(list(args[:1]) + ["--project", str(tmp_path), "--stage", STAGE] + list(args[1:]))


def add(tmp_path, qid="Q1", blocking=False, **over):
    extra = ["--blocking"] if blocking else []
    fields = {"--topic": "Authentication", "--question": "How do people sign in?", "--recommended": "Single sign-on", "--best-practice": "Use the identity provider you already run.", **over}
    flat = [x for kv in fields.items() for x in kv]
    return run(tmp_path, "add", "--id", qid, *flat, *extra)


def ledger(tmp_path):
    return json.loads((tmp_path / ".agents" / f"plan-interview-{STAGE}.json").read_text(encoding="utf-8"))


def test_a_question_needs_a_recommendation_and_the_best_practice_behind_it(tmp_path):
    with pytest.raises(SystemExit) as e:
        add(tmp_path, **{"--recommended": " "})
    assert "--recommended" in str(e.value)
    with pytest.raises(SystemExit) as e:
        add(tmp_path, **{"--best-practice": ""})
    assert "--best-practice" in str(e.value)


def test_next_puts_the_blocking_question_first_with_its_recommendation_and_best_practice(tmp_path, capsys):
    add(tmp_path, "Q1")
    add(tmp_path, "Q2", blocking=True, **{"--topic": "Data", "--question": "Where is data kept?", "--why": "It decides the database stage.", "--option": "PostgreSQL"})
    capsys.readouterr()
    assert run(tmp_path, "next") == 0
    out = capsys.readouterr().out
    assert out.startswith("Question 1 of 2 (blocking): Data")
    assert "Why it matters: It decides the database stage." in out
    assert "  1. PostgreSQL" in out and "Recommended: Single sign-on" in out and "Best practice: Use the identity provider" in out
    assert "(id Q2)" in out


def test_an_answer_is_recorded_only_with_the_persons_own_words(tmp_path):
    add(tmp_path)
    with pytest.raises(SystemExit) as e:
        run(tmp_path, "answer", "--id", "Q1", "--answer", "SSO", "--source", "user")
    assert "own words" in str(e.value)
    assert ledger(tmp_path)["questions"][0]["status"] == "pending"
    run(tmp_path, "answer", "--id", "Q1", "--answer", "Our own login page", "--source", "user", "--quote", "we have our own login page")
    q = ledger(tmp_path)["questions"][0]
    assert (q["status"], q["answer"], q["answerSource"], q["quote"]) == ("answered", "Our own login page", "user", "we have our own login page")


def test_accepting_the_recommendation_records_it_as_the_answer(tmp_path):
    add(tmp_path)
    run(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--quote", "yes, recommended")
    q = ledger(tmp_path)["questions"][0]
    assert (q["answer"], q["answerSource"]) == ("Single sign-on", "recommended")


def test_a_blocking_question_cannot_be_put_off_but_another_can_with_a_reason(tmp_path):
    add(tmp_path, "Q1", blocking=True)
    add(tmp_path, "Q2")
    with pytest.raises(SystemExit) as e:
        run(tmp_path, "defer", "--id", "Q1", "--reason", "later", "--quote", "later")
    assert "blocking" in str(e.value)
    run(tmp_path, "defer", "--id", "Q2", "--reason", "decided with the security team next week", "--quote", "ask me later")
    q = ledger(tmp_path)["questions"][1]
    assert (q["status"], q["answer"]) == ("deferred", "Single sign-on")


def test_status_and_complete_refuse_while_a_question_is_open(tmp_path, capsys):
    add(tmp_path)
    assert run(tmp_path, "status") == 1
    assert "1 open" in capsys.readouterr().out
    assert run(tmp_path, "complete") == 1
    assert ledger(tmp_path)["status"] == "open"
    run(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--quote", "ok")
    assert run(tmp_path, "status") == 0
    assert run(tmp_path, "complete") == 0
    assert ledger(tmp_path)["status"] == "complete" and ledger(tmp_path)["completedAt"]


def test_an_interview_with_no_questions_must_say_why(tmp_path, capsys):
    assert run(tmp_path, "complete") == 1
    assert "--reason" in capsys.readouterr().out
    assert run(tmp_path, "complete", "--reason", "the sources settle every decision") == 0
    assert ledger(tmp_path)["noQuestionsReason"] == "the sources settle every decision"


def test_adding_a_question_to_a_finished_interview_reopens_it(tmp_path):
    add(tmp_path)
    run(tmp_path, "answer", "--id", "Q1", "--source", "recommended", "--quote", "ok")
    run(tmp_path, "complete")
    add(tmp_path, "Q2", **{"--question": "Who approves?"})
    assert ledger(tmp_path)["status"] == "open" and ledger(tmp_path)["completedAt"] is None
    assert run(tmp_path, "complete") == 1


def test_duplicate_ids_and_unknown_questions_are_refused(tmp_path):
    add(tmp_path)
    with pytest.raises(SystemExit):
        add(tmp_path)
    with pytest.raises(SystemExit):
        run(tmp_path, "answer", "--id", "Q9", "--answer", "x", "--source", "user", "--quote", "x")


def test_render_lists_each_decision_with_how_it_was_made_and_the_best_practice(tmp_path, capsys):
    add(tmp_path, "Q1")
    add(tmp_path, "Q2", **{"--topic": "Reports", "--best-practice": "Keep | pipes safe"})
    add(tmp_path, "Q3", **{"--topic": "Hosting"})
    run(tmp_path, "answer", "--id", "Q1", "--answer", "Our login", "--source", "user", "--quote", "our login")
    run(tmp_path, "answer", "--id", "Q2", "--source", "recommended", "--quote", "yes")
    run(tmp_path, "defer", "--id", "Q3", "--reason", "needs the ops team", "--quote", "later")
    capsys.readouterr()
    assert run(tmp_path, "render") == 0
    out = capsys.readouterr().out
    assert "| 1 | Authentication | Our login | The person chose it |" in out
    assert "The person accepted the recommendation" in out
    assert "Keep \\| pipes safe" in out
    assert "Put off by the person (needs the ops team); the recommendation is the assumption" in out


def test_render_says_so_when_no_decision_was_needed(tmp_path, capsys):
    run(tmp_path, "complete", "--reason", "nothing was left open")
    capsys.readouterr()
    run(tmp_path, "render")
    assert "No decisions were needed: nothing was left open" in capsys.readouterr().out


def test_a_stage_name_cannot_point_outside_the_project(tmp_path):
    with pytest.raises(SystemExit):
        pi.main(["status", "--project", str(tmp_path), "--stage", "../escape"])


def _chat(tmp_path, *texts):
    f = tmp_path / "chat.jsonl"
    f.write_text(chr(10).join(json.dumps({"event": {"type": "message", "role": r, "text": x}}) for r, x in texts), encoding="utf-8")
    return str(f)


def test_chat_flag_accepts_only_a_quote_the_person_typed(tmp_path):
    add(tmp_path)
    chat = _chat(tmp_path, ("assistant", "Shall we pick SAML?"), ("user", "Yes, use  Single Sign-On please."))
    with pytest.raises(SystemExit) as e:  # said by the assistant only / invented
        run(tmp_path, "answer", "--id", "Q1", "--answer", "SSO", "--source", "user", "--quote", "shall we pick saml", "--chat", chat)
    assert "not found" in str(e.value)
    assert ledger(tmp_path)["questions"][0]["status"] == "pending"
    run(tmp_path, "answer", "--id", "Q1", "--answer", "SSO", "--source", "user", "--quote", "yes use single sign-on please", "--chat", chat)
    assert ledger(tmp_path)["questions"][0]["status"] == "answered"


def test_chat_flag_also_checks_defer_and_an_unreadable_log(tmp_path):
    add(tmp_path)
    chat = _chat(tmp_path, ("user", "later"))
    with pytest.raises(SystemExit):
        run(tmp_path, "defer", "--id", "Q1", "--reason", "r", "--quote", "never said", "--chat", chat)
    with pytest.raises(SystemExit) as e:
        run(tmp_path, "defer", "--id", "Q1", "--reason", "r", "--quote", "later", "--chat", str(tmp_path / "missing.jsonl"))
    assert "could not be read" in str(e.value)
    run(tmp_path, "defer", "--id", "Q1", "--reason", "r", "--quote", "later", "--chat", chat)
    assert ledger(tmp_path)["questions"][0]["status"] == "deferred"
