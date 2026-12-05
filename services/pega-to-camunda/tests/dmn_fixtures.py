"""Synthetic Pega decision rules for the dmn_migration tests, written in both XML formats the converters read:
Pega "View XML" (<pagedata>) and the extractor format (<pegaRule> with pegaType attributes, as the pipeline writes it)."""
from __future__ import annotations

from xml.sax.saxutils import escape, quoteattr


def pagedata(rule: dict) -> str:
    """dict -> <pagedata>; str = scalar, list[str] = value list, list[dict] = page list, dict = embedded page."""
    def body(d: dict) -> str:
        out = []
        for k, v in d.items():
            if isinstance(v, dict):
                out.append(f"<{k}>{body(v)}</{k}>")
            elif isinstance(v, list) and v and isinstance(v[0], dict):
                out.append(f'<{k} REPEATINGTYPE="PageList">' + "".join(f'<rowdata REPEATINGINDEX="{i}">{body(r)}</rowdata>' for i, r in enumerate(v, 1)) + f"</{k}>")
            elif isinstance(v, list):
                out.append(f'<{k} REPEATINGTYPE="PropertyList">' + "".join(f'<rowdata REPEATINGINDEX="{i}">{escape(x)}</rowdata>' for i, x in enumerate(v, 1)) + f"</{k}>")
            else:
                out.append(f"<{k}>{escape(str(v))}</{k}>")
        return "".join(out)
    return f"<?xml version=\"1.0\"?><pagedata>{body(rule)}</pagedata>"


def pega_rule(rule: dict, key: str = "", ruleset: str = "Demo") -> str:
    """dict -> <pegaRule> as the pipeline's rule XML export writes it."""
    def body(d: dict, indent: str) -> str:
        out = []
        for k, v in d.items():
            if isinstance(v, dict):
                out.append(f'{indent}<{k} pegaType="@Z:S*N:">\n{body(v, indent + "  ")}{indent}</{k}>\n')
            elif isinstance(v, list) and v and isinstance(v[0], dict):
                pages = "".join(f'{indent}  <page index="{i}">\n{body(r, indent + "    ")}{indent}  </page>\n' for i, r in enumerate(v, 1))
                out.append(f'{indent}<{k} pegaType="@Z:L*N:">\n{pages}{indent}</{k}>\n')
            elif isinstance(v, list):
                items = "".join(f"{indent}  <item>{escape(x)}</item>\n" for x in v)
                out.append(f'{indent}<{k} pegaType="@Z:lTN:">\n{items}{indent}</{k}>\n')
            else:
                out.append(f'{indent}<{k} pegaType="@Z:sTN:">{escape(str(v))}</{k}>\n')
        return "".join(out)
    cls = rule.get("pxObjClass", "")
    return (f'<?xml version="1.0" encoding="UTF-8"?>\n<pegaRule class={quoteattr(cls)} instanceKey={quoteattr(key)} '
            f'ruleSet={quoteattr(ruleset)} ruleSetVersion="01-01-01" decodeStatus="decoded">\n{body(rule, "  ")}</pegaRule>\n')


TABLE = "Rule-Declare-DecisionTable"
TREE = "Rule-Declare-DecisionTree"


def table(**extra) -> dict:
    """Amount < 1000 -> Low, < 10000 -> Medium, otherwise High (blank condition = any)."""
    rule = {
        "pxObjClass": TABLE, "pyRuleName": "UrgencyByAmount", "pyClassName": "Demo-Work-Payment", "pyRuleSet": "Demo",
        "pyRuleSetVersion": "01-01-01", "pzInsKey": "RULE-DECLARE-DECISIONTABLE DEMO-WORK-PAYMENT URGENCYBYAMOUNT #20260101T000000.000 GMT",
        "pyAllowedResultsProperty": ".Urgency",
        "pyColumns": [{"pyProperty": ".Amount", "pyPropertyLabel": "Amount", "pyColumnDataType": "Decimal",
                       "pyDefaultOperator": "<", "pyCondition": ["1000", "10000", ""]}],
        "pyResults": ["Low", "Medium", "High"],
    }
    rule.update(extra)
    return rule


def table_with_range() -> dict:
    return table(pyColumns=[{"pyProperty": ".Age", "pyPropertyLabel": "Age", "pyColumnDataType": "Integer", "pyUseRange": "true",
                             "pyCondition": ["0", "18", "65"], "pyRangeEnd": ["17", "64", "120"]}],
                 pyResults=["Minor", "Adult", "Senior"], pyAllowedResultsProperty=".Group")


def table_with_or_rows() -> dict:
    return table(pyColumns=[{"pyProperty": ".Country", "pyPropertyLabel": "Country", "pyColumnDataType": "Text",
                             "pyDefaultOperator": "=", "pyCondition": ["US", "DE"],
                             "pyOrConditions": [{"pyRowNum": "1", "pyOrCondition": ["CA", "MX"]}]}],
                 pyResults=["Americas", "Europe"], pyAllowedResultsProperty=".Region")


def table_default_and_sets() -> dict:
    return table(pyDefaultResult="Unknown",
                 pyColumns=[{"pyProperty": ".Tier", "pyPropertyLabel": "Tier", "pyColumnDataType": "Text", "pyDefaultOperator": "=",
                             "pyCondition": ["Gold", "Silver"]}],
                 pyResults=["10", "5"], pyAllowedResultsProperty=".Discount",
                 pyPropertyColumns=[{"pyProperty": ".Approved", "pyPropertyValues": ["true", "false"]}])


def table_evaluate_all() -> dict:
    return table(pyEvaluateAllRows="true",
                 pyColumns=[{"pyProperty": ".Amount", "pyPropertyLabel": "Amount", "pyColumnDataType": "Decimal", "pyDefaultOperator": ">",
                             "pyCondition": ["100", "1000"]}],
                 pyResults=[], pyPropertyColumns=[{"pyProperty": ".Fee", "pyPropertyValues": ["1", "2"]}])


def table_call() -> dict:
    """A row that calls another table: converted, but flagged for review."""
    return table(pyResults=["Low", "Call OtherTable", "High"])


def table_stub() -> dict:
    return {"pxObjClass": TABLE, "pyRuleName": "Stub", "pyClassName": "Demo-Work-Payment", "pyRuleSet": "Demo"}


def table_bad_column() -> dict:
    """Cells but no property: a hard error."""
    return table(pyColumns=[{"pyCondition": ["1", "2"]}])


def tree() -> dict:
    return {
        "pxObjClass": TREE, "pyRuleName": "Segment", "pyClassName": "Demo-Work-Payment", "pyRuleSet": "Demo", "pyRuleSetVersion": "01-01-01",
        "pzInsKey": "RULE-DECLARE-DECISIONTREE DEMO-WORK-PAYMENT SEGMENT #20260101T000000.000 GMT",
        "pyDefaultProperty": ".Status", "pyDefaultAction": "RETURN", "pyDefaultReturn": '"None"',
        "pyLogic": [{"pyAction": "RETURN", "pyExpression": "Gold", "pyResult": '"Premium"'},
                    {"pyAction": "CONTINUE", "pyExpression": "Silver",
                     "pyLogic": [{"pyAction": "RETURN", "pyExpression": "Active", "pyResult": '"Standard"'},
                                 {"pyAction": "OTHERWISE", "pyResult": '"Dormant"'}]}],
    }


def tree_empty() -> dict:
    return {"pxObjClass": TREE, "pyRuleName": "Empty", "pyClassName": "Demo-Work-Payment", "pyRuleSet": "Demo", "pyDefaultProperty": ".Status"}


def tree_bad_action() -> dict:
    t = tree()
    t["pyLogic"] = [{"pyAction": "TELEPORT", "pyExpression": "Gold"}]
    return t


def tree_call() -> dict:
    t = tree()
    t["pyLogic"] = [{"pyAction": "CALL", "pyExpression": "Gold", "pyResult": "OtherTree"}]
    return t


def application_record(rulesets: list[str]) -> str:
    return pega_rule({"pxObjClass": "Rule-Application", "pyRuleSetList": [f"{r}:01-01" for r in rulesets]}, "RULE-APPLICATION DEMO 01.01.01", "")
