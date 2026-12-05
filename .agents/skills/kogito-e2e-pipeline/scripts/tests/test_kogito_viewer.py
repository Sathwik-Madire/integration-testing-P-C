"""The requirements-graph viewer must render every node type and never let source text break out of the page."""
import json
import re
import shutil
import subprocess

import pytest

from kfixtures import CLAIMS_BRD, KOGITO, load, needs_standard

SERVE = KOGITO / "viewer" / "serve.js"
pytestmark = [needs_standard, pytest.mark.skipif(shutil.which("node") is None, reason="node is required to render the viewer")]


def render(graph_path):
    res = subprocess.run(["node", str(SERVE), str(graph_path), "--no-open"], capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    out = graph_path.with_name(graph_path.name.replace("-req-graph.json", "-requirements-graph.html"))
    return out.read_text(encoding="utf-8")


def test_viewer_embeds_every_node_and_compiles(claims, tmp_path):
    slug, _ = claims
    html = render(tmp_path / "projects" / slug / "requirements" / f"{slug}-req-graph.json")
    graph, _ = load(tmp_path, slug)
    script = tmp_path / "viewer.js"
    script.write_text(re.findall(r"<script>(.*?)</script>", html, re.S)[-1], encoding="utf-8")
    assert subprocess.run(["node", "--check", str(script)], capture_output=True, text=True).returncode == 0
    for node_type in {n["type"] for n in graph["nodes"]}:
        assert f'"type":"{node_type}"' in html
    assert "Kogito" in html and "emporal" not in html


def test_hostile_requirement_text_cannot_break_out_of_the_script(build, tmp_path):
    from kfixtures import claims_extraction
    ext = claims_extraction()
    ext["openQuestions"][0]["text"] = '</script><img src=x onerror="alert(1)">'
    slug, _ = build("Expense Claims", CLAIMS_BRD, ext)
    graph_path = tmp_path / "projects" / slug / "requirements" / f"{slug}-req-graph.json"
    assert any("</script>" in n.get("text", "") for n in json.loads(graph_path.read_text(encoding="utf-8"))["nodes"])
    html = render(graph_path)
    assert "</script><img" not in html and html.count("</script>") == 1
