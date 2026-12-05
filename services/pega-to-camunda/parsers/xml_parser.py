"""
XML parsing utilities.
"""

from pathlib import Path
import xml.etree.ElementTree as ET


def parse_xml(file_path: str) -> dict:
    """
    Parse an XML file.
    """

    path = Path(file_path)

    try:
        tree = ET.parse(path)
        root = tree.getroot()

        result = {
            "file_name": path.name,
            "application_name": root.attrib.get(
                "name",
                "",
            ).strip(),
            "description": root.attrib.get(
                "description",
                "",
            ).strip(),
        }

        schema_archive = root.find("sarfile")

        if schema_archive is not None:
            result["schema_archive"] = {
                "name": schema_archive.attrib.get(
                    "name",
                    "",
                ),
                "order": schema_archive.attrib.get(
                    "order",
                    "",
                ),
            }

        rules_archive = root.find("parfile")

        if rules_archive is not None:
            result["rules_archive"] = {
                "name": rules_archive.attrib.get(
                    "name",
                    "",
                ),
                "order": rules_archive.attrib.get(
                    "order",
                    "",
                ),
            }

        return result

    except Exception as exc:
        return {
            "file_name": path.name,
            "error": str(exc),
        }