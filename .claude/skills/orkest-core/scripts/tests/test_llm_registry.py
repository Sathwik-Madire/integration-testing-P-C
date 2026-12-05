"""The provider registry and the price table the agentic option reads (engine.js, Studio and the skills)."""
import json
import re
from pathlib import Path
from urllib.parse import urlparse

COMMON = Path(__file__).resolve().parents[1]
PROVIDERS = json.loads((COMMON / "llm-providers.json").read_text(encoding="utf-8"))["providers"]
PRICES = json.loads((COMMON / "model-prices.json").read_text(encoding="utf-8"))
IDS = [p["id"] for p in PROVIDERS]


def test_the_seven_providers_with_their_default_secret_names():
    assert [(p["id"], p["secretName"]) for p in PROVIDERS] == [
        ("openai", "OPENAI_API_KEY"), ("gemini", "GEMINI_API_KEY"), ("groq", "GROQ_API_KEY"), ("openrouter", "OPENROUTER_API_KEY"),
        ("ollama", "OLLAMA_API_KEY"), ("opencode-zen", "OPENCODE_ZEN_API_KEY"), ("anthropic", "ANTHROPIC_API_KEY"),
    ]


def test_every_secret_name_is_an_environment_variable_name_and_no_entry_holds_a_key():
    for p in PROVIDERS:
        assert re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", p["secretName"])
    text = (COMMON / "llm-providers.json").read_text(encoding="utf-8")
    assert not re.search(r"sk-[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}", text)


def test_provider_addresses_are_https_except_the_one_that_runs_on_this_computer():
    for p in PROVIDERS:
        url = urlparse(p["modelsUrl"])
        if p["local"]:
            assert url.hostname in ("localhost", "127.0.0.1", "::1") and p["auth"] == "none"
        else:
            assert url.scheme == "https" and p["auth"] != "none"
    assert [p["id"] for p in PROVIDERS if p["local"]] == ["ollama"]


def test_openai_compatible_providers_have_a_base_url_and_native_ones_do_not():
    for p in PROVIDERS:
        assert (p["camundaProvider"] == "openai-compatible") == bool(p["baseUrl"]), p["id"]


def test_price_rows_are_complete_dated_sourced_and_belong_to_a_provider():
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", PRICES["checkedAt"])
    seen = set()
    for row in PRICES["rows"]:
        assert row["provider"] in IDS and row["provider"] != "openrouter"  # OpenRouter's own list carries prices
        assert (row["provider"], row["model"]) not in seen
        seen.add((row["provider"], row["model"]))
        assert isinstance(row["verified"], bool)
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", row["date"]) and row["date"] <= PRICES["checkedAt"]
        assert row["sourceUrl"].startswith("https://")
        assert 0 <= row["inputPerMillion"] <= row["outputPerMillion"] * 1000 and row["outputPerMillion"] >= 0
