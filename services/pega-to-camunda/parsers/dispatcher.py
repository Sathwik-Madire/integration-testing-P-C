"""
Parser dispatching utilities.
"""

from parsers.jar_parser import parse_jar
from parsers.manifest_parser import parse_manifest
from parsers.properties_parser import parse_properties
from parsers.xml_parser import parse_xml


PARSER_MAPPING = {
    "xml_file": parse_xml,
    "properties_file": parse_properties,
    "manifest_file": parse_manifest,
    "java_archive": parse_jar,
    "python_archive": parse_jar,
}


def parse_file(
    file_metadata: dict,
) -> dict:
    """
    Select the appropriate parser.
    """

    file_type = file_metadata.get(
        "type"
    )

    file_path = file_metadata.get(
        "path"
    )

    parser = PARSER_MAPPING.get(
        file_type
    )

    if parser is None:

        return {
            "file_name": file_metadata.get(
                "name"
            ),
            "error": (
                f"Unsupported file type: "
                f"{file_type}"
            ),
        }

    if not file_path:

        return {
            "file_name": file_metadata.get(
                "name"
            ),
            "error": (
                "File path is missing."
            ),
        }

    return parser(
        file_path
    )