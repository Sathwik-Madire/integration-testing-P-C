"""
Parser package initialization.
"""

from parsers.dispatcher import parse_file
from parsers.jar_parser import parse_jar
from parsers.manifest_parser import parse_manifest
from parsers.properties_parser import parse_properties
from parsers.xml_parser import parse_xml
from parsers.pipeline import parse_project

__all__ = [
    "parse_file",
    "parse_jar",
    "parse_manifest",
    "parse_project",
    "parse_properties",
    "parse_xml",
]