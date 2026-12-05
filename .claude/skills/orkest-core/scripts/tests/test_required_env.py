import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import project_paths as pp  # noqa: E402
import required_env as re_  # noqa: E402

GOOD = {"variables": [{"name": "GMAIL_APP_PASSWORD", "purpose": "lets the app send e-mail", "neededFor": "confirmation e-mail", "optional": False}]}


def test_a_valid_file_passes():
    assert re_.check(GOOD) == []
    assert re_.check({"variables": []}) == []


def test_a_value_field_makes_it_invalid():
    for key in ("value", "default", "secret"):
        bad = {"variables": [{**GOOD["variables"][0], key: "x"}]}
        assert any(f"'{key}' is not allowed" in p for p in re_.check(bad))


def test_bad_names_duplicates_and_shapes_are_refused():
    var = GOOD["variables"][0]
    assert re_.check({"variables": [{**var, "name": "lower"}]})
    assert re_.check({"variables": [{**var, "name": "AB"}]})
    assert re_.check({"variables": [var, var]})
    assert re_.check({"variables": [{**var, "purpose": " "}]})
    assert re_.check({"variables": [{**var, "optional": "yes"}]})
    assert re_.check({"variables": "x"})
    assert re_.check({"variables": [], "extra": 1})
    assert re_.check([])


def test_cli_exit_codes(tmp_path):
    project = tmp_path / "demo"
    (project / pp.REQUIREMENTS_DIR).mkdir(parents=True)
    assert re_.main(["--project", str(project)]) == 0  # absent
    file = project / pp.REQUIREMENTS_DIR / "demo-required-env.json"
    file.write_text(json.dumps(GOOD), encoding="utf-8")
    assert re_.main(["--project", str(project)]) == 0
    file.write_text(json.dumps({"variables": [{**GOOD["variables"][0], "value": "x"}]}), encoding="utf-8")
    assert re_.main(["--project", str(project)]) == 1
    file.write_text("{", encoding="utf-8")
    assert re_.main(["--project", str(project)]) == 1


def _with_help(how):
    return {"variables": [{**GOOD["variables"][0], "howToGet": how}]}


def test_how_to_get_limits_come_from_the_config_and_are_enforced():
    lim = re_.help_limits()
    ok = {"steps": ["Open the page."] * lim["maxSteps"], "link": "https://example.com/help", "format": "<your-host>"}
    assert re_.check(_with_help(ok)) == []
    assert re_.check(_with_help({"steps": ["x"] * (lim["maxSteps"] + 1)}))
    assert re_.check(_with_help({"steps": []}))
    assert re_.check(_with_help({"steps": ["x" * (lim["maxStepLength"] + 1)]}))
    assert re_.check(_with_help({"steps": ["a"], "format": "y" * (lim["maxFormatLength"] + 1)}))
    assert re_.check(_with_help({"steps": [" "]}))
    assert re_.check(_with_help({"steps": [1]}))
    assert re_.check(_with_help("text"))


def test_how_to_get_allows_no_other_key_and_no_value():
    for key in ("value", "default", "example"):
        assert any(f"'{key}' is not allowed" in p for p in re_.check(_with_help({"steps": ["a"], key: "x"})))


def test_how_to_get_link_is_https_without_credentials():
    for link in ("http://example.com", "javascript:alert(1)", "https://user:pw@example.com/x", "https://user@example.com/x", "ftp://example.com", "https://", "//example.com", " https://example.com", "https://exa mple.com", 5):
        assert re_.check(_with_help({"steps": ["a"], "link": link})), link
    assert re_.check(_with_help({"steps": ["a"], "link": "https://support.example.com/a?b=1#c"})) == []


# ------------------------------------------------------------------ .env.example, .gitignore, the gate, the help table
import re  # noqa: E402
import secrets  # noqa: E402


def _project(tmp_path, variables, *, backend=True, frontend=False, reads=None):
    project = tmp_path / "demo"
    (project / pp.REQUIREMENTS_DIR).mkdir(parents=True)
    (project / pp.REQUIREMENTS_DIR / "demo-required-env.json").write_text(json.dumps({"variables": variables}), encoding="utf-8")
    if backend:
        (project / "api").mkdir()
        (project / "api" / "pom.xml").write_text("<project/>", encoding="utf-8")
        if reads:
            (project / "api" / "src").mkdir()
            (project / "api" / "src" / "App.java").write_text(reads, encoding="utf-8")
    if frontend:
        (project / "ui").mkdir()
        (project / "ui" / "package.json").write_text("{}", encoding="utf-8")
    return project


def _vars(*names, **extra):
    return [{"name": n, "purpose": f"what {n.lower()} is for", **extra} for n in names]


def test_sync_example_writes_empty_values_in_every_app_root_and_is_idempotent(tmp_path):
    project = _project(tmp_path, _vars("ALPHA_ONE", "BETA_TWO", optional=True), frontend=True)
    changed, problems = re_.sync_example(project)
    assert problems == [] and changed
    for folder in ("api", "ui"):
        text = (project / folder / ".env.example").read_text(encoding="utf-8")
        assert re_.EXAMPLE_BEGIN in text and re_.EXAMPLE_END in text
        assert "\nALPHA_ONE=\n" in text and "\nBETA_TWO=\n" in text
        assert text.index("ALPHA_ONE=") < text.index("BETA_TWO=")
        assert "Optional." in text
        assert not any(line.split("=", 1)[1] for line in text.splitlines() if re.match(r"^[A-Z][A-Z0-9_]+=", line))
    again, problems = re_.sync_example(project)
    assert again == [] and problems == []
    assert re_.main(["sync-example", "--project", str(project)]) == 0


def test_sync_example_keeps_what_a_person_wrote_outside_the_markers(tmp_path):
    project = _project(tmp_path, _vars("ALPHA_ONE"))
    mine = f"# my own note {secrets.token_hex(4)}\nPORT=\n"
    (project / "api" / ".env.example").write_text(mine, encoding="utf-8")
    (project / ".gitignore").write_text("node_modules/\n", encoding="utf-8")
    re_.sync_example(project)
    text = (project / "api" / ".env.example").read_text(encoding="utf-8")
    assert text.startswith(mine) and "ALPHA_ONE=" in text
    (project / pp.REQUIREMENTS_DIR / "demo-required-env.json").write_text(json.dumps({"variables": _vars("GAMMA_THREE")}), encoding="utf-8")
    re_.sync_example(project)
    text = (project / "api" / ".env.example").read_text(encoding="utf-8")
    assert text.startswith(mine) and "GAMMA_THREE=" in text and "ALPHA_ONE" not in text
    assert (project / ".gitignore").read_text(encoding="utf-8").startswith("node_modules/\n")


def test_sync_example_uses_the_project_folder_when_nothing_is_built_yet(tmp_path):
    project = _project(tmp_path, _vars("ALPHA_ONE"), backend=False)
    re_.sync_example(project)
    assert (project / ".env.example").exists()


def test_sync_example_refuses_an_invalid_file_and_writes_nothing(tmp_path):
    project = _project(tmp_path, [{"name": "ALPHA_ONE", "purpose": "x", "value": "nope"}])
    changed, problems = re_.sync_example(project)
    assert changed == [] and problems and not (project / "api" / ".env.example").exists()
    assert re_.main(["sync-example", "--project", str(project)]) == 1


def test_example_comments_carry_the_help_the_agent_wrote_before_the_built_in(tmp_path):
    how = {"steps": ["Open the page.", "Copy it."], "link": "https://example.com/where", "format": "<your-host>"}
    project = _project(tmp_path, [{"name": "GMAIL_APP_PASSWORD", "purpose": "sends e-mail", "howToGet": how}, *_vars("DB_URL")])
    re_.sync_example(project)
    text = (project / "api" / ".env.example").read_text(encoding="utf-8")
    assert "1. Open the page." in text and "https://example.com/where" in text and "jdbc:postgresql://<host>:<port>/<database>" in text
    assert "apppasswords" not in text


def test_gitignore_rules_ignore_env_but_not_the_example(tmp_path):
    project = _project(tmp_path, _vars("ALPHA_ONE"))
    re_.sync_example(project)
    lines = (project / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert re_._ignores(lines, ".env") and re_._ignores(lines, ".env.local") and not re_._ignores(lines, ".env.example")
    assert not re_._ignores(["*", "!.env.example"], ".env.example")


def test_the_gate_passes_after_sync_and_fails_on_each_broken_rule(tmp_path):
    project = _project(tmp_path, _vars("ALPHA_ONE", "BETA_TWO"))
    re_.sync_example(project)
    assert re_.gate_check(project) == ([], [])
    example = project / "api" / ".env.example"
    good = example.read_text(encoding="utf-8")

    example.write_text(good.replace("BETA_TWO=\n", ""), encoding="utf-8")
    assert any("missing: BETA_TWO" in f for f in re_.gate_check(project)[0])

    sentinel = "synthetic-" + secrets.token_hex(6)
    example.write_text(good.replace("ALPHA_ONE=\n", f"ALPHA_ONE={sentinel}\n"), encoding="utf-8")
    failures = re_.gate_check(project)[0]
    assert any("ALPHA_ONE" in f for f in failures) and sentinel not in " ".join(failures)

    example.write_text(good, encoding="utf-8")
    (project / "api" / ".env").write_text("X=1\n", encoding="utf-8")
    assert any("api/.env" in f for f in re_.gate_check(project)[0])
    (project / "api" / ".env").unlink()
    (project / ".env.local").write_text("X=1\n", encoding="utf-8")
    assert any(".env.local" in f for f in re_.gate_check(project)[0])
    (project / ".env.local").unlink()

    (project / ".gitignore").write_text("target/\n", encoding="utf-8")
    assert any(".gitignore" in f for f in re_.gate_check(project)[0])
    (project / ".gitignore").write_text(".env\n.env.*\n", encoding="utf-8")  # also ignores the example: not allowed
    assert any(".gitignore" in f for f in re_.gate_check(project)[0])

    re_.sync_example(project)
    example.unlink()
    assert any("does not exist" in f for f in re_.gate_check(project)[0])


def test_the_gate_warns_about_undeclared_reads_by_name_only(tmp_path):
    other = "OTHER_" + secrets.token_hex(3).upper()
    source = 'class A { String a = System.getenv("ALPHA_ONE"); String b = System.getenv("' + other + '"); String c = "${HOME}"; }'
    project = _project(tmp_path, _vars("ALPHA_ONE"), reads=source)
    re_.sync_example(project)
    failures, warnings = re_.gate_check(project)
    assert failures == [] and len(warnings) == 1 and other in warnings[0] and "ALPHA_ONE" not in warnings[0] and "HOME" not in warnings[0]


def test_the_security_gate_decision_carries_the_settings_rules(tmp_path):
    import security_gate  # noqa: PLC0415
    broken = security_gate.decide(tmp_path, False, None, ["a rule is broken"], ["a note"])
    assert broken["passed"] is False and any(r.startswith("Settings:") for r in broken["reasons"]) and any(r.startswith("Note:") for r in broken["reasons"])


def test_built_in_help_table_matches_its_data_file_and_never_trips_the_chat_guard():
    cfg = re_.help_config()
    lim = cfg["limits"]
    assert cfg["entries"]
    secret_like = [re.compile(r"(password|passwd|app password|secret|api[_ -]?key|token)\s*[:=]\s*\S{6,}", re.I), re.compile(r"\b[a-z]{4}([ -]?)[a-z]{4}\1[a-z]{4}\1[a-z]{4}\b")]
    for e in cfg["entries"]:
        assert e["id"] and re.compile(e["match"])
        assert 1 <= len(e["steps"]) <= lim["maxSteps"] and all(0 < len(s) <= lim["maxStepLength"] for s in e["steps"])
        assert e.get("source") or e.get("unverified") is True, e["id"]
        if e.get("source"):
            assert re_.check_link(e["source"]), e["id"]
        if "format" in e:
            assert 0 < len(e["format"]) <= lim["maxFormatLength"]
        for text in [*e["steps"], e.get("format", "")]:
            assert not any(rx.search(text) for rx in secret_like), (e["id"], text)
    assert re_.builtin_help("GMAIL_APP_PASSWORD")["id"] == "gmail-app-password"
    assert re_.builtin_help("MAIL_HOST")["id"] == "mail-host"
    assert re_.builtin_help("DB_URL")["id"] == "postgres-url"
    assert re_.builtin_help("DB_PASSWORD")["id"] == "postgres-password"
    assert re_.builtin_help("SOMETHING_ELSE_ONE") is None
