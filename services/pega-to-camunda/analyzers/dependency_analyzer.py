"""
Analyze dependencies between artifacts.
"""


def analyze_dependencies(parsed_data: list) -> dict:
    """
    Extract archive dependencies.
    """

    dependencies = []

    for item in parsed_data:

        if item.get("file_name") != "Application.xml":
            continue

        schema = item.get("schema_archive", {})
        rules = item.get("rules_archive", {})

        if schema:
            dependencies.append(schema)

        if rules:
            dependencies.append(rules)

    return {
        "dependencies": dependencies,
    }