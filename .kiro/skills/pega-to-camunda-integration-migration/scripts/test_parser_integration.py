#!/usr/bin/env python3
"""Unit tests for the integration-detection helpers of .claude/skills/pega-to-camunda-integration-migration/scripts/parser_integration.py (synthetic rule pages, no
customer data). The binary decoding itself is covered by smoke_test.py.

Covers: embedded REST URLs (literal base, application-setting base, mapped path segments), structural e-mail
sender detection, calls to application e-mail activities with parameters set by earlier Property-Set steps,
out-of-the-box e-mail activities, Connect-* method calls, data-page connector sources.

Usage: test_parser_integration.py          Exit codes: 0 pass | 1 failure
"""
import os
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, str(_SKILLS / "pega-to-camunda-integration-migration" / "scripts"))

import parser_integration as pi  # noqa: E402


def seg(name, key=None, mapfrom="CONSTANT"):
    return {"pyParameterName": name, "pyMapFrom": mapfrom, "pyMapFromKey": key if key is not None else name}


def step(method, call=None, pass_params=None, assigns=None):
    st = {"pyStepsActivityName": method, "pyStepsCallParams": dict(call or {})}
    if pass_params is not None:
        st["pyPassCurrentParameterPage"] = "true" if pass_params else "false"
    if assigns:
        st["pyParamArray"] = [{"PropertiesName": k, "PropertiesValue": v} for k, v in assigns]
    return st


def test_embedded_url():
    setting = {"pyHasEmbedUrl": "true", "pyEmbeddedURL": {
        "pyBaseURLSelectionType": "SETTING", "pyBaseURLSetting": "Lib!BaseURL",
        "pyResourcePathParameters": [seg("api"), seg("v1"), seg("id", "customerId", "CLIPBOARD"), seg("files", "files/")]}}
    assert pi._embedded_url(setting) == {"url_path": "/api/v1/{id}/files/", "base_url_selection": "SETTING",
                                         "base_url_setting": "Lib!BaseURL"}, pi._embedded_url(setting)
    literal = {"pyEmbeddedURL": {"pyBaseURLSelectionType": "URL", "pyBaseURL": "https://x.example.com/",
                                 "pyResourcePathParameters": [seg("a"), seg("b")]}}
    assert pi._embedded_url(literal)["url"] == "https://x.example.com/a/b"
    assert pi._embedded_url({"pyResourcePath": "https://y"}) == {}
    # summarize: an explicit resource path wins; otherwise the embedded URL is used
    s = pi.summarize("connectors", "Rule-Connect-REST", dict(setting, pyClassName="C"))
    assert s["base_url_setting"] == "Lib!BaseURL" and s["url_path"] == "/api/v1/{id}/files/" and "url" not in s
    s = pi.summarize("connectors", "Rule-Connect-REST", dict(literal, pyResourcePath="https://z/p"))
    assert s["url"] == "https://z/p" and "base_url_setting" not in s


def test_email_detection():
    sender = {"pySteps": [step("Obj-Open", {"OpenClass": "Data-EmailAccount"}), step("Property-Set"),
                          step("Page-New", {"NewClass": "Data-Corr-Email"}),
                          step("Property-Set-Stream", {"StreamType": "Email", "StreamName": "Param.CorrName"})]}
    sig = pi._email_signals(sender)
    assert sig == ["step 1 opens Data-EmailAccount", "step 3 creates Data-Corr-Email",
                   "step 4 streams Email correspondence Param.CorrName"], sig
    assert pi._email_signals({"pySteps": [step("Obj-Open", {"OpenClass": "Data-Customer"})]}) == []

    caller = {"pySteps": [
        step("Property-Set", assigns=[("Param.To", '"a@example.com"'), ("Param.CorrName", '"Welcome"'), (".Local", "1")]),
        step("Call MyMailer", {"SendDiscreteMails": "true"}, pass_params=True),
        step("Call MyMailer", {"To": "Param.Other"}, pass_params=False),
        step("Call SendSimpleEmail", {"To": "Param.Email", "CorrName": "Approve"}),
        step("Connect-REST", {"ServiceName": "GetX"}),
        step("Call SomethingElse", {}),
        step("RDB-List", {"ObjClass": "MyApp-Data-Acct", "RequestType": "Lookup", "Access": "ORACLE"}),
        step("Connect-SQL", {"RequestType": "NotAMethod"})]}
    calls = pi._integration_calls(caller, set(pi.EMAIL_ACTIVITIES) | {"MYMAILER"})
    assert [c["step"] for c in calls] == [2, 3, 4, 5, 7], calls
    c2, c3, c4, c5, c7 = calls
    # Connect-SQL rules run through RDB- methods (there is no Connect-SQL method)
    assert c7["kind"] == "connector" and c7["connector_class"] == "RULE-CONNECT-SQL" and c7["connector_name"] == "Lookup"
    assert c2["kind"] == "email" and c2["activity"] == "MyMailer" and "activity_source" in c2
    assert c2["params"] == {"To": '"a@example.com"', "CorrName": '"Welcome"', "SendDiscreteMails": "true"}, c2
    assert c2["params_from_property_set"] == ["CorrName", "To"]
    assert c3["params"] == {"To": "Param.Other"} and "params_from_property_set" not in c3  # parameter page not passed
    assert c4["activity"] == "SendSimpleEmail" and "activity_source" not in c4
    assert c5["kind"] == "connector" and c5["connector_name"] == "GetX"
    # without the archive's sender the call to MyMailer is not an e-mail send
    assert [c["step"] for c in pi._integration_calls(caller)] == [4, 5, 7]
    # notification summary: default e-mail preference and user preference flag
    ns = pi.summarize("notifications", "Rule-Notification", {
        "pyNotificationSubject": "S", "pyShowInUserPreference": "true", "pyChannelsList": {
            "Email": {"pyEnableChannel": "true", "pyCorrespondence": "C",
                      "pyDefaultUserPreference": {"pyFrequency": "DIGEST"}}}})
    assert ns["channels"]["Email"]["default_frequency"] == "DIGEST" and ns["show_in_user_preference"] == "true", ns
    # summarize keeps senders (with signals) and callers
    s = pi.summarize("integration_activities", "Rule-Obj-Activity", dict(sender, pyClassName="Work-"))
    assert s["email_sender"] and s.get("calls", []) == []
    assert pi.summarize("integration_activities", "Rule-Obj-Activity", {"pySteps": [step("Property-Set")]}) == {}


def test_data_page_sources():
    P = {"pyDataSourceList": [
        {"pyDeclarePagesDataSource": "Connector", "pyConnectorList": "Rule-Connect-REST", "pyConnectorClassName": "C",
         "pyConnectorName": "Get", "pyRESTMethod": "POST", "pyReqDataTransform": "Req", "pyResDataTransform": "Res"},
        {"pyDeclarePagesDataSource": "ObjOpen", "pyConnectorList": "Rule-Connect-REST"},  # default field, no integration
        {"pyDeclarePagesDataSource": "ReportDefinition"}]}
    src = pi._data_page_sources(P)
    assert len(src) == 1 and src[0]["method"] == "POST" and src[0]["request_data_transform"] == "Req", src


def test_categories():
    assert pi.category_of("Rule-Corr-Fragment") == "correspondence_fragments"
    assert pi.category_of("Rule-Obj-Corr") == "correspondence"
    frag = pi.summarize("correspondence_fragments", "Rule-Corr-Fragment",
                        {"pySourceStream": '<p>Link <pega:reference name=".Url"/></p>', "pyStreamName": "Link"})
    assert frag["stream_name"] == "Link" and frag["referenced_properties"] == [".Url"], frag


def main():
    test_embedded_url()
    test_email_detection()
    test_data_page_sources()
    test_categories()
    print("parser integration helper tests passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        import traceback
        traceback.print_exc()
        print("FAILED: %s" % e, file=sys.stderr)
        sys.exit(1)
