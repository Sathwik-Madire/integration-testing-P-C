def test_tools_import():
    import c7c8.common  # noqa: F401
    import c7c8.inventory  # noqa: F401


def test_workspace_fixture_builds_project(workspace):
    assert (workspace / "migration").is_dir()
    assert (workspace / "c7-source").is_dir()
