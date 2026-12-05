"""Rule types that carry no flow logic but still matter to a migration. All data is synthetic."""
import pytest

from parsers.record_extractor import BUSINESS_RULE_KINDS, _summarise


@pytest.mark.parametrize("rule_type", ["RULE-OBJ-CORR", "RULE-OBJ-CORRESPONDENCE"])
def test_a_correspondence_rule_is_recognised_under_both_pega_class_names(rule_type):
    inst = {"instance_key": f"{rule_type} SHOP-WORK WELCOMEMAIL", "instance_class": rule_type, "rule_type": rule_type, "rule_name": "WELCOMEMAIL"}
    assert _summarise(inst, None)["rule_kind"] == "correspondence"
    assert BUSINESS_RULE_KINDS[rule_type] == "correspondence"
