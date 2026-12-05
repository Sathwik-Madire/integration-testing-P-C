"""The requirements-graph viewer must render every node type and never let source text break out of the page."""
import json
import re
import shutil
import subprocess

import pytest

from tfixtures import TEMPORAL, RENEWAL_BRD, load, renewal_extraction

SERVE = TEMPORAL / "req-graph-viewer" / "serve.js"
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is required to render the viewer")


def render(graph_path):
    res = subprocess.run(["node", str(SERVE), str(graph_path), "--no-open"], capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    return graph_path.with_suffix(".html").read_text(encoding="utf-8")


def script_of(html):
    return re.findall(r"<script>(.*?)</script>", html, re.S)[-1]


def test_viewer_embeds_every_node_and_compiles(build, tmp_path):
    slug, _ = build("Subscription Renewal", RENEWAL_BRD, renewal_extraction())
    graph_path = tmp_path / "projects" / slug / "requirements" / f"{slug}-req-graph.json"
    html = render(graph_path)
    graph, _ = load(tmp_path, slug)
    script = tmp_path / "viewer.js"
    script.write_text(script_of(html), encoding="utf-8")
    assert subprocess.run(["node", "--check", str(script)], capture_output=True, text=True).returncode == 0
    for node_type in {n["type"] for n in graph["nodes"]}:
        assert f'"type":"{node_type}"' in html


def test_hostile_requirement_text_cannot_break_out_of_the_script(build, tmp_path):
    ext = renewal_extraction()
    ext["openQuestions"][0]["text"] = '</script><img src=x onerror="alert(1)">'
    slug, _ = build("Subscription Renewal", RENEWAL_BRD, ext)
    graph_path = tmp_path / "projects" / slug / "requirements" / f"{slug}-req-graph.json"
    data = json.loads(graph_path.read_text(encoding="utf-8"))
    assert any("</script>" in n.get("text", "") for n in data["nodes"])
    html = render(graph_path)
    assert "</script><img" not in html
    assert html.count("</script>") == 1
