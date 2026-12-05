"""Analyze Pega application metadata from XML and exported application JSON."""


def analyze_pega_structure(parsed_data: list) -> dict:
    """Return application identity and archive references when available.

    Application.xml in Product Rule exports can have an intentionally blank
    name/description. In that case, use the Rule-Application JSON packaged in
    the rules JAR as the stronger source for application identity.
    """
    result = {}
    application_json = {}

    for item in parsed_data:
        if not isinstance(item, dict):
            continue
        if item.get("file_name") == "Application.xml":
            result["application_name"] = item.get("application_name", "")
            result["description"] = item.get("description", "")
            result["schema_archive"] = item.get("schema_archive", {})
            result["rules_archive"] = item.get("rules_archive", {})

        for name, value in (item.get("text_files") or {}).items():
            if not str(name).lower().endswith(".json") or not isinstance(value, dict):
                continue
            if str(value.get("pxObjClass") or "").lower() == "rule-application":
                application_json = value
                break

    if application_json:
        result["application_name"] = (
            result.get("application_name")
            or application_json.get("pyProductName")
            or application_json.get("pyRuleName")
            or ""
        )
        result["display_name"] = application_json.get("pyLabel", "")
        result["description"] = (
            result.get("description")
            or application_json.get("pyDescription")
            or ""
        )
        result["product_version"] = application_json.get("pyProductVersion", "")
        result["ruleset"] = application_json.get("pyRuleSet", "")
        result["data_class"] = application_json.get("pyDataClassOfApp", "")
        result["integration_class"] = application_json.get("pyIntClassOfApp", "")
        result["link_class"] = application_json.get("pyLinkClassOfApp", "")
        result["work_ui_class"] = application_json.get("pyUIPagesClass", "")
        result["base_locale"] = application_json.get("pyBaseLocale", "")
        result["application_json_source"] = next(
            (
                name
                for item in parsed_data if isinstance(item, dict)
                for name, value in (item.get("text_files") or {}).items()
                if isinstance(value, dict) and value is application_json
            ),
            None,
        )
        refs = application_json.get("pxRuleReferences") or []
        result["application_rule_references"] = [
            {
                "rule_class": ref.get("pxRuleObjClass"),
                "rule_name": ref.get("pyRuleName"),
                "applies_to": ref.get("pxRuleClassName"),
                "rule_family": ref.get("pxRuleFamilyName"),
            }
            for ref in refs if isinstance(ref, dict)
        ]

    return result
