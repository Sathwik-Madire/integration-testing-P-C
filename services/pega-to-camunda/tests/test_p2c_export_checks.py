"""The checks on a Pega export (export_checks.py): version, records read, what the export holds, and whether the sources agree.

Shapes copied from a real run; names and values here are synthetic."""
import json

import pytest

import export_checks as ec
from report import build_report, write_report

CFG = {"list_cap": 2, "history_prefixes": ["HISTORY-"], "pega_prefixes": ["RULE-", "DATA-", "LINK-", "HISTORY-"], "count_only_types": ["DATA-ADMIN-OPERATOR-ID"],
       "titles": {"RULE-OBJ-CORR": "Email templates", "DATA-ADMIN-OPERATOR-ID": "People (operators)"}}


def inv(kind, name, **extra):
    return {"instance_key": f"{kind} {name}", "instance_class": kind, "rule_name": name, "instance_name": name, "class_name": "X", **extra}


def graph(**extra):
    base = {"pega_version": {"status": "unsupported", "detected": True, "version": "24.52", "line": None},
            "instance_inventory": [inv("HISTORY-RULE", "h1"), inv("HISTORY-RULE", "h2"), inv("RULE-OBJ-CORR", "Welcome"), inv("RULE-OBJ-CORR", "Reminder"), inv("RULE-OBJ-CORR", "Rejected"),
                                   inv("DATA-ADMIN-OPERATOR-ID", "jane@example.org"), inv("Acme-Data-Payment", "row-1"), inv("RULE-FOO-BAR", "Thing"),
                                   inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!APPROVED #2026"), inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!RESOLVED-COMPLETED")],
            "operational_facts": {"case_service_levels": [{"stages": [{"name": "Claim Intake"}, {"name": "Maker Review"}, {"name": "Maker Rejection"}]}]}}
    base.update(extra)
    return base


def test_an_unlisted_version_is_a_plain_warning_naming_the_five_lines():
    v = ec.version_check(graph())
    assert v["state"] == "unsupported" and v["needsDecision"]
    assert "24.52" in v["statement"] and "Pega 8.8, 23, 24, 25 and 26" in v["statement"] and "check the results more closely" in v["statement"] and "planning interview" in v["statement"]


@pytest.mark.parametrize("version,line", [("8.8.1", "8.8"), ("23.2", "23"), ("24.2", "24"), ("25.1", "25"), ("26.1", "26")])
def test_a_listed_line_is_ok_never_unsupported_and_asks_nothing(version, line):
    pv = {"status": "supported", "version": version, "line": line, "detected": True}
    v = ec.version_check({"pega_version": pv}, {"expected_records": 418, "decoded_records": 412})
    assert v["state"] == "ok" and v["needsDecision"] is False and v["line"] == line
    assert v["statement"] == f"Pega Platform {version} detected. Orkest reads this version. 412 of 418 records were read in this export."
    assert "unsupported" not in v["statement"].lower() and "decision" not in v["statement"].lower() and "interview" not in v["statement"].lower()
    assert v["evidence"]["level"] in ("verified", "not_verified")


def test_a_listed_line_still_reads_without_a_coverage_report():
    v = ec.version_check({"pega_version": {"status": "supported", "version": "24.2", "line": "24", "detected": True}})
    assert v["statement"] == "Pega Platform 24.2 detected. Orkest reads this version." and v["needsDecision"] is False


def test_a_graph_built_before_versions_were_read_by_line_asks_for_a_rebuild_instead_of_judging_a_stale_answer():
    old = ec.version_check({"pega_version": {"status": "unsupported", "detected": True, "version": "24.52", "supported_major_versions": [25, 26]}})
    assert old["state"] == "undetected" and old["needsDecision"] is False and "Rebuild the graph" in old["statement"]
    assert "unsupported" not in old["statement"].lower()


def test_unknown_conflicting_and_undetected_versions_have_their_own_words():
    unknown = ec.version_check({"pega_version": {"status": "unknown", "detected": False, "line": None}})
    assert unknown["state"] == "unknown" and unknown["needsDecision"] and "did not guess" in unknown["statement"] and "Pega 8.8, 23, 24, 25 and 26" in unknown["statement"]
    conflicting = ec.version_check({"pega_version": {"status": "conflicting", "detected": False, "line": None}})
    assert conflicting["state"] == "conflicting" and conflicting["needsDecision"]
    old = ec.version_check({})
    assert old["state"] == "undetected" and not old["needsDecision"] and "Rebuild" in old["statement"]


def test_the_report_gives_auditors_the_evidence_level_of_a_listed_line(tmp_path):
    checks = ec.build_checks({"pega_version": {"status": "supported", "version": "24.2", "line": "24", "detected": True}, "instance_inventory": []}, None, None, None, CFG)
    text = chr(10).join(ec.render_markdown(checks))
    assert "Evidence for Pega 24: not yet verified on a real export." in text or "Evidence for Pega 24: verified on" in text
    assert checks["needsDecision"] == [] or "version" not in checks["needsDecision"]


def test_history_records_not_read_are_fine_but_a_real_rule_is_a_named_warning():
    cov = {"expected_records": 10, "decoded_records": 8, "missing": [], "parse_errors": [],
           "undecoded": [{"instance_key": "HISTORY-RULE RULE-APPLICATION X"}, {"instance_key": "HISTORY-RULE RULE-OBJ-FLOW Y"}]}
    r = ec.records_check(graph(), cov, CFG)
    assert r["state"] == "history_only" and not r["needsDecision"] and r["statement"].startswith("8 of 10 records read.") and "old change history" in r["statement"]
    cov["undecoded"].append({"instance_key": "RULE-OBJ-CORR Welcome"})
    r = ec.records_check(graph(), cov, CFG)
    assert r["state"] == "warning" and r["needsDecision"] and 'Email templates "Welcome"' in r["statement"] and len(r["real"]) == 1


READABLE = {**CFG, "unread_list_cap": 3, "unread_default_reason": "Orkest could not read this record.",
            "unread_reasons": [{"match": "record not found inside its binary file", "plain": "Its content could not be found in the file."},
                               {"match": "binary file missing from archive", "plain": "The file that should hold it is missing."}],
            "unread_effects": {"history": "Old change history: nothing is lost.", "rule": "What this rule does is unknown."}}


def test_every_record_not_read_is_listed_in_plain_words_rules_first_with_the_reason_and_what_it_means():
    cov = {"expected_records": 10, "decoded_records": 6, "missing": [{"instance_key": "RULE-OBJ-CORR Welcome", "reason": "binary file missing from archive"}], "parse_errors": [],
           "undecoded": [{"instance_key": "HISTORY-RULE RULE-APPLICATION SHOP 01.01.01!20261113T104339.070 GMT", "reason": "record not found inside its binary file"},
                         {"instance_key": "RULE-OBJ-CORR Reminder", "reason": "something the reader added later"},
                         {"instance_key": "HISTORY-RULE RULE-OBJ-FLOW Pay!20261113", "reason": "record not found inside its binary file"}]}
    r = ec.records_check(graph(), cov, READABLE)
    assert r["unreadTotal"] == 4 and r["unreadTruncated"] is True and len(r["unread"]) == 3
    first, second, third = r["unread"]
    assert [first["kind"], second["kind"], third["kind"]] == ["rule", "rule", "history"]
    assert (first["typeTitle"], first["name"]) == ("Email templates", "Reminder")
    assert first["reason"] == "Orkest could not read this record." and first["technicalReason"] == "something the reader added later", "an unknown reason gets the general sentence, the reader's own words kept apart"
    assert second["reason"] == "The file that should hold it is missing." and second["effect"] == "What this rule does is unknown."
    assert (third["typeTitle"], third["name"]) == ("History of: Application", "SHOP") and third["effect"] == "Old change history: nothing is lost."


def test_a_history_record_is_named_after_the_rule_it_is_the_history_of_and_never_by_its_key():
    cov = {"expected_records": 3, "decoded_records": 2, "missing": [], "parse_errors": [], "undecoded": [{"instance_key": "HISTORY-RULE RULE-APPLICATION SHOP 01.01.01!20261113T104339.070 GMT", "reason": "x"}]}
    (entry,) = ec.records_check(graph(), cov, READABLE)["unread"]
    assert entry["name"] == "SHOP" and entry["typeTitle"].startswith("History of: ")
    assert "20261113" not in entry["name"] and "HISTORY-" not in entry["typeTitle"]


def test_nothing_is_listed_as_not_read_when_everything_was_read():
    r = ec.records_check(graph(), {"expected_records": 4, "decoded_records": 4, "missing": [], "undecoded": [], "parse_errors": []}, READABLE)
    assert r["unread"] == [] and r["unreadTotal"] == 0 and r["unreadTruncated"] is False


def test_the_contents_say_how_many_of_each_kind_were_read_and_name_the_ones_that_were_not():
    g = graph()
    welcome = next(x for x in g["instance_inventory"] if x["rule_name"] == "Welcome")
    c = ec.contents_check(g, CFG, {welcome["instance_key"]})
    corr = next(x for x in c["groups"] if x["type"] == "RULE-OBJ-CORR")
    assert corr["count"] == 3 and corr["readCount"] == 2 and corr["unreadNames"] == ["Welcome"]
    assert all(x["readCount"] == x["count"] and x["unreadNames"] == [] for x in c["groups"] if x["type"] != "RULE-OBJ-CORR")
    assert ec.contents_check(g, CFG)["groups"][0]["readCount"] == ec.contents_check(g, CFG)["groups"][0]["count"], "without a coverage report nothing is marked unread"


def test_the_checks_built_for_a_project_carry_both_lists_from_the_same_coverage_report():
    g = graph()
    welcome = next(x for x in g["instance_inventory"] if x["rule_name"] == "Welcome")
    cov = {"expected_records": 10, "decoded_records": 9, "missing": [], "parse_errors": [], "undecoded": [{"instance_key": welcome["instance_key"], "reason": "record not found inside its binary file"}]}
    checks = ec.build_checks(g, cov, None, None, READABLE)
    assert [u["name"] for u in checks["records"]["unread"]] == ["Welcome"]
    assert next(x for x in checks["contents"]["groups"] if x["type"] == "RULE-OBJ-CORR")["unreadNames"] == ["Welcome"]


def test_a_missing_coverage_file_says_so():
    r = ec.records_check(graph(), None, CFG)
    assert r["state"] == "unknown" and "not been run" in r["statement"] and r["read"] is None


def test_contents_are_grouped_by_plain_type_titles_and_personal_data_is_only_counted():
    c = ec.contents_check(graph(), CFG)
    assert c["history"] == 2 and c["dataRows"] == 1
    by = {g["type"]: g for g in c["groups"]}
    assert by["RULE-OBJ-CORR"]["title"] == "Email templates" and by["RULE-OBJ-CORR"]["names"] == ["Rejected", "Reminder", "Welcome"]
    assert by["DATA-ADMIN-OPERATOR-ID"]["countedOnly"] and by["DATA-ADMIN-OPERATOR-ID"]["names"] == [] and by["DATA-ADMIN-OPERATOR-ID"]["count"] == 1
    assert by["RULE-FOO-BAR"]["title"] == "Foo bar"  # an unknown type falls back to its readable name
    assert "jane@example.org" not in json.dumps(c) and "row-1" not in json.dumps(c)


def doc(tmp_path, text):
    d = tmp_path / "docs"
    d.mkdir(exist_ok=True)
    (d / "overview.md").write_text(text, encoding="utf-8")
    return d


DOC = ("Stage: Create in Payment Application\nStage: Claim Intake in Payment Application\nStage: Maker Review in Payment Application\n"
       " Status associated: | \n • Resolved-Completed | \n • Resolved-Rejected | \n Processes associated: | \nAlternate stage: Approval Rejection in Payment Application\n")


def test_stage_in_one_source_only_needs_a_decision(tmp_path):
    s = ec.sources_check(graph(), doc(tmp_path, DOC))
    assert s["state"] == "differs" and s["needsDecision"]
    assert s["stages"]["onlyExport"] == ["Maker Rejection"] and "Create" in s["stages"]["onlyDocument"] and "Approval Rejection" in s["stages"]["onlyDocument"]
    assert s["stages"]["both"] == ["Claim Intake", "Maker Review"]
    assert s["statuses"]["both"] == ["Resolved-Completed"] and s["statuses"]["onlyDocument"] == ["Resolved-Rejected"] and s["statuses"]["onlyExport"] == ["Approved"]
    assert s["statement"].startswith("Needs a decision:") and "Maker Rejection" in s["statement"]


def test_agreement_and_no_document(tmp_path):
    g = graph()
    d = doc(tmp_path, "Stage: Claim Intake in A\nStage: Maker Review in A\nStage: Maker Rejection in A\n")
    s = ec.sources_check({**g, "instance_inventory": []}, d)
    assert s["state"] == "agree" and not s["needsDecision"]
    none = ec.sources_check(g, tmp_path / "missing")
    assert none["state"] == "no_document" and none["statement"].startswith("No document to compare with") and not none["needsDecision"]


def test_screenshots_are_left_to_the_ai(tmp_path):
    shots = tmp_path / "screens"
    shots.mkdir()
    (shots / "a.png").write_bytes(b"x")
    s = ec.sources_check(graph(), tmp_path / "none", shots)
    assert "compared by the AI in the planning interview" in s["statement"] and s["screenshots"] == 1


def test_build_checks_lists_what_needs_a_decision(tmp_path):
    c = ec.build_checks(graph(), None, doc(tmp_path, DOC), None, CFG)
    assert c["needsDecision"] == ["version", "sources"]


def make_output(tmp_path, coverage=True, docs_text=None):
    out = tmp_path / "pega-to-camunda" / "output"
    (out / "graph").mkdir(parents=True)
    g = graph(workflows=[], project={"application_name": "Demo"})
    (out / "graph" / "graph_results.json").write_text(json.dumps(g), encoding="utf-8")
    if coverage:
        (out / "coverage_report.json").write_text(json.dumps({"expected_records": 10, "decoded_records": 10, "missing": [], "undecoded": [], "parse_errors": []}), encoding="utf-8")
    if docs_text:
        d = out.parent / "context" / "docs"
        d.mkdir(parents=True)
        (d / "o.md").write_text(docs_text, encoding="utf-8")
    return out


def test_the_report_has_the_check_sections_near_the_top_and_reads_coverage_and_documents(tmp_path):
    out = make_output(tmp_path, docs_text=DOC)
    text = build_report(out)
    assert text.index("## Checks on your export") < text.index("## Summary")
    assert "10 of 10 records read." in text and "24.52" in text and "needs your decision" in text and "Maker Rejection" in text
    assert "## What the export contains" in text and "Email templates" in text
    assert write_report(out).is_file()


def test_the_report_says_plainly_when_coverage_is_missing_and_no_document(tmp_path):
    text = build_report(make_output(tmp_path, coverage=False))
    assert "has not been run" in text and "No document to compare with" in text


def test_checks_for_an_output_folder_read_the_graph_and_none_without_one(tmp_path):
    out = make_output(tmp_path)
    assert ec.checks_for_output(out)["version"]["found"] == "24.52"
    assert ec.checks_for_output(tmp_path / "nowhere") is None


def test_a_name_that_is_only_a_version_stamp_shows_the_class_name():
    row = {"rule_name": "#20261113T104337.963 GMT", "instance_name": "#20261113T104337.963 GMT", "class_name": "HSBCPAYM:PEGAAPI"}
    assert ec._display_name(row) == "HSBCPAYM:PEGAAPI"


# Real shape of the application overview: table rules ('---') sit between the heading and each bullet.
REAL_DOC = ("Stage: Maker Review in Payment Application  \n\nStatus associated:  \n---  \n• Resolved-Completed  \n---  \n• Resolved-Rejected  \n  \nProcesses associated:  \n"
            "Status associated:  \n| -- |\n| • Resolved-Rejected |\n")
CFG2 = {**CFG, "final_status_prefixes": ["RESOLVED"]}


def test_table_markup_is_never_read_as_a_status_or_stage_name(tmp_path):
    names = ec.read_document_names(doc(tmp_path, REAL_DOC + "Stage: -- in X\n"))
    assert names["statuses"] == ["Resolved-Completed", "Resolved-Rejected", "Resolved-Rejected"]
    assert names["stages"] == ["Maker Review"]
    assert not any(n.strip("-| ") == "" for n in names["statuses"] + names["stages"])


def test_names_are_compared_ignoring_case_hyphens_underscores_and_spaces():
    c = ec._compare(["Maker-Review", "CLAIM_INTAKE", "Approved"], ["maker review", "Claim Intake", "Resolved-Completed"])
    assert c["both"] == ["CLAIM_INTAKE", "Maker-Review"] and c["onlyExport"] == ["Approved"] and c["onlyDocument"] == ["Resolved-Completed"]


def test_statuses_in_both_are_found_through_the_whole_check(tmp_path):
    g = graph(instance_inventory=[inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!MAKER-REVIEW"), inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!RESOLVED-COMPLETED")])
    s = ec.sources_check(g, doc(tmp_path, "Stage: Claim Intake in A\nStage: Maker Review in A\nStage: Maker Rejection in A\nStatus associated:\n• Maker Review\n• resolved_completed\n"), None, CFG2)
    assert s["statuses"]["both"] == ["Maker-Review", "Resolved-Completed"] and not s["needsDecision"] and s["state"] != "differs"


def test_statuses_only_in_the_export_are_information_when_the_document_lists_only_final_ones(tmp_path):
    g = graph(instance_inventory=[inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!MAKER-REVIEW"), inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!RESOLVED-COMPLETED")])
    d = doc(tmp_path, "Stage: Claim Intake in A\nStage: Maker Review in A\nStage: Maker Rejection in A\nStatus associated:\n• Resolved-Completed\n")
    s = ec.sources_check(g, d, None, CFG2)
    assert s["state"] == "notes" and not s["needsDecision"] and s["statuses"]["documentListsOnlyFinal"]
    assert "lists only the final statuses" in s["statement"] and "not a disagreement" in s["statement"] and not s["statement"].startswith("Needs a decision")
    assert ec.build_checks(g, None, d, None, CFG2)["needsDecision"] == ["version"]


def test_a_status_the_document_lists_but_the_export_lacks_still_needs_a_decision_and_stages_always_do(tmp_path):
    g = graph(instance_inventory=[inv("RULE-OBJ-FIELDVALUE", "PYSTATUSWORK!MAKER-REVIEW")])
    s = ec.sources_check(g, doc(tmp_path, "Stage: Claim Intake in A\nStage: Maker Review in A\nStage: Maker Rejection in A\nStatus associated:\n• Resolved-Rejected\n"), None, CFG2)
    assert s["needsDecision"] and "the document lists the status Resolved-Rejected but the export does not" in s["statement"]
    only_stage = ec.sources_check(graph(instance_inventory=[]), doc(tmp_path, "Stage: Claim Intake in A\nStage: Maker Review in A\n"), None, CFG2)
    assert only_stage["needsDecision"] and "Maker Rejection" in only_stage["statement"]
