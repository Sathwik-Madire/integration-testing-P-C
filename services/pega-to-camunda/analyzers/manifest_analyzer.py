"""
Analyze MANIFEST.MF metadata.
"""


def analyze_manifest(parsed_data: list) -> dict:
    """
    Extract manifest information.
    """

    manifest_information = {}

    for item in parsed_data:

        manifest = item.get("manifest")

        if manifest:
            manifest_information = manifest
            break

    return manifest_information