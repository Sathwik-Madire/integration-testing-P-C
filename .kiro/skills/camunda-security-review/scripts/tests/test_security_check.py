"""The security scorecard: scoring maths, fail-closed behaviour, not-applicable handling and the file-based probes.

The live Studio probes and the audits are not run here (they need Node and the network); the tests prove the rules
that decide what counts as a pass, so a probe that could not run can never be counted as one.
"""
import json
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = _SKILLS / "orkest-core" / "scripts"
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import security_check as sc  # noqa: E402


def item(status, scope="studio", reason="", evidence="e"):
    return sc.Item(id="X", framework="ASVS V1.1", scope=scope, title="t", status=status, evidence=evidence, reason=reason)


# ------------------------------------------------------------------ scoring maths
def test_percentage_is_pass_over_pass_plus_fail():
    assert sc.percentage(3, 1) == 75.0
    assert sc.percentage(1, 2) == 33.3
    assert sc.percentage(0, 4) == 0.0
    assert sc.percentage(5, 0) == 100.0


def test_percentage_is_none_when_nothing_is_applicable():
    assert sc.percentage(0, 0) is None


def test_not_applicable_is_never_counted():
    items = [item("pass"), item("pass"), item("fail"), item("not-applicable", reason="no sessions"), item("not-applicable", reason="no accounts")]
    s = sc.summarise(items)["studio_tooling"]
    assert (s["pass"], s["fail"], s["not_applicable"], s["percent"]) == (2, 1, 2, 66.7)


def test_scopes_are_reported_separately_and_overall():
    items = [item("pass", "studio"), item("fail", "tooling"), item("fail", "generated-app"), item("pass", "generated-app"), item("fail", "generated-app")]
    s = sc.summarise(items)
    assert s["studio_tooling"]["percent"] == 50.0
    assert s["generated_app"]["percent"] == 33.3
    assert s["overall"]["percent"] == 40.0


def test_summary_with_an_empty_scope_has_no_percentage():
    s = sc.summarise([item("pass", "studio")])
    assert s["generated_app"]["percent"] is None
    assert s["generated_app"]["pass"] == 0


# ------------------------------------------------------------------ fail closed
def check(fn, **kw):
    return sc.Check(id=kw.get("id", "T1"), framework=kw.get("framework", "ASVS V1.1"), scope=kw.get("scope", "studio"), title="t", fn=fn)


CTX = None  # the checks below never touch the context


def test_a_check_that_raises_fails_as_could_not_verify():
    def boom(ctx):
        raise RuntimeError("tool missing")

    r = sc.evaluate(check(boom), CTX)
    assert r.status == "fail"
    assert sc.COULD_NOT_VERIFY in r.evidence and "tool missing" in r.evidence


def test_a_pass_without_evidence_is_not_a_pass():
    r = sc.evaluate(check(lambda c: sc.ok("")), CTX)
    assert r.status == "fail" and sc.COULD_NOT_VERIFY in r.evidence


def test_a_pass_with_evidence_stays_a_pass():
    r = sc.evaluate(check(lambda c: sc.ok("HTTP 403 for a foreign Host")), CTX)
    assert (r.status, r.evidence) == ("pass", "HTTP 403 for a foreign Host")


def test_not_applicable_needs_a_written_reason():
    assert sc.evaluate(check(lambda c: sc.na("")), CTX).status == "fail"
    assert sc.evaluate(check(lambda c: sc.na("   ")), CTX).status == "fail"
    r = sc.evaluate(check(lambda c: sc.na("single-user local app")), CTX)
    assert (r.status, r.reason) == ("not-applicable", "single-user local app")


def test_an_unknown_status_or_wrong_return_type_fails():
    assert sc.evaluate(check(lambda c: sc.Outcome("maybe", "x")), CTX).status == "fail"
    assert sc.evaluate(check(lambda c: None), CTX).status == "fail"
    assert sc.evaluate(check(lambda c: "pass"), CTX).status == "fail"


def test_an_unknown_scope_or_missing_framework_fails():
    assert sc.evaluate(check(lambda c: sc.ok("x"), scope="cloud"), CTX).status == "fail"
    assert sc.evaluate(check(lambda c: sc.ok("x"), framework=""), CTX).status == "fail"


# ------------------------------------------------------------------ probe results
class FakeProbes:
    def __init__(self, data=None, error=None):
        self._data, self._error = data, error

    def get(self, key):
        if self._error:
            raise RuntimeError(self._error)
        return self._data.get(key)


def ctx_with(probes, root=None):
    return sc.Context(root=Path(root or "."), probes=probes, audit=False, work_dir=Path("."))


def test_probe_pass_and_fail_follow_the_probe():
    ctx = ctx_with(FakeProbes({"a": {"ok": True, "evidence": "403"}, "b": {"ok": False, "evidence": "200"}}))
    assert sc.probe_check("a")(ctx).status == "pass"
    assert sc.probe_check("b")(ctx).status == "fail"


def test_a_missing_probe_result_is_could_not_verify():
    out = sc.probe_check("zzz")(ctx_with(FakeProbes({})))
    assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


def test_probes_that_could_not_run_fail_every_item_that_needs_them():
    ctx = ctx_with(FakeProbes(error="node not found"))
    r = sc.evaluate(check(sc.probe_check("a")), ctx)
    assert r.status == "fail" and "node not found" in r.evidence


def test_a_pass_probe_without_evidence_is_not_a_pass():
    ctx = ctx_with(FakeProbes({"a": {"ok": True, "evidence": ""}}))
    assert sc.evaluate(check(sc.probe_check("a")), ctx).status == "fail"


@pytest.mark.parametrize("item,probe", [("S05", "session_cookie"), ("S53", "person_proof")])
def test_the_cookie_and_person_proof_items_follow_their_probe(item, probe):
    found = next(c for c in sc.all_checks() if c.id == item)
    assert sc.evaluate(found, ctx_with(FakeProbes({probe: {"ok": True, "evidence": "refused"}}))).status == "pass"
    assert sc.evaluate(found, ctx_with(FakeProbes({probe: {"ok": False, "evidence": "allowed"}}))).status == "fail"
    assert sc.evaluate(found, ctx_with(FakeProbes({}))).status == "fail"


def test_load_probes_reports_a_crashed_runner(tmp_path):
    p = sc.ProbeResults(lambda: (_ for _ in ()).throw(RuntimeError("no node")))
    with pytest.raises(RuntimeError, match="no node"):
        p.get("x")
    with pytest.raises(RuntimeError, match="no node"):
        p.get("y")  # the failure is remembered, not retried per item


def test_parse_probe_output_rejects_garbage_and_accepts_the_shape():
    assert sc.parse_probe_output(json.dumps({"a": {"ok": True, "evidence": "x"}})) == {"a": {"ok": True, "evidence": "x"}}
    for bad in ["", "not json", "[]", json.dumps({"a": {"ok": "yes", "evidence": "x"}}), json.dumps({"a": {"ok": True}})]:
        with pytest.raises(ValueError):
            sc.parse_probe_output(bad)
    with pytest.raises(ValueError, match="aborted"):
        sc.parse_probe_output(json.dumps({"__fatal": {"ok": False, "evidence": "could not verify: probe aborted (x)"}}))


# ------------------------------------------------------------------ audits
def test_audits_that_are_skipped_fail_instead_of_passing(tmp_path):
    ctx = sc.Context(root=tmp_path, probes=FakeProbes({}), audit=False, work_dir=tmp_path)
    for fn in (sc.npm_audit_prod_check, sc.npm_audit_dev_check, sc.pip_audit_check):
        out = sc.evaluate(check(fn), ctx)
        assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


def test_npm_audit_counts_are_read_from_the_json():
    counts = sc.npm_audit_counts(json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 1, "moderate": 2, "high": 0, "critical": 0, "total": 3}}}))
    assert counts["total"] == 3 and counts["moderate"] == 2
    with pytest.raises(ValueError):
        sc.npm_audit_counts(json.dumps({"error": {"code": "ENOTFOUND"}}))


def test_pip_audit_counts_are_read_from_the_json():
    data = json.dumps({"dependencies": [{"name": "a", "version": "1", "vulns": []}, {"name": "b", "version": "2", "vulns": [{"id": "PYSEC-1"}, {"id": "PYSEC-2"}]}]})
    assert sc.pip_audit_counts(data) == (2, 2)
    with pytest.raises(ValueError):
        sc.pip_audit_counts("nope")


# ------------------------------------------------------------------ file based checks
def write(root, rel, text):
    p = Path(root) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


def ctx_for(root):
    return sc.Context(root=Path(root), probes=FakeProbes({}), audit=False, work_dir=Path(root))


def test_requirements_must_be_pinned_with_double_equals(tmp_path):
    write(tmp_path, ".claude/skills/orkest-core/scripts/requirements.txt", "# c\npymupdf==1.24.0\nnumpy>=1.26.0\n")
    out = sc.requirements_pinned_check(ctx_for(tmp_path))
    assert out.status == "fail" and "numpy>=1.26.0" in out.evidence
    write(tmp_path, ".claude/skills/orkest-core/scripts/requirements.txt", "# c\npymupdf==1.24.0\nnumpy==1.26.4\n")
    assert sc.requirements_pinned_check(ctx_for(tmp_path)).status == "pass"


def test_requirements_missing_file_is_could_not_verify(tmp_path):
    out = sc.evaluate(check(sc.requirements_pinned_check), ctx_for(tmp_path))
    assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


def test_cors_wildcard_header_fails_and_explicit_headers_pass(tmp_path):
    cors = '.claude/skills/new-api/references/templates-core.md'
    write(tmp_path, cors, 'registry.addMapping("/api/**").allowedOriginPatterns("http://localhost:*").allowedHeaders("*")')
    assert sc.cors_headers_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, cors, 'registry.addMapping("/api/**").allowedOriginPatterns("http://localhost:*").allowedHeaders("Content-Type", "Accept")')
    assert sc.cors_headers_check(ctx_for(tmp_path)).status == "pass"
    write(tmp_path, cors, 'registry.addMapping("/api/**").allowedOrigins("*").allowedHeaders("Accept")')
    assert sc.cors_headers_check(ctx_for(tmp_path)).status == "fail"


def test_cors_check_without_any_cors_template_is_could_not_verify(tmp_path):
    out = sc.evaluate(check(sc.cors_headers_check), ctx_for(tmp_path))
    assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


def test_request_bodies_need_valid(tmp_path):
    f = ".claude/skills/new-api/references/templates-controllers.md"
    write(tmp_path, f, "public Mono<String> a(@RequestBody Start req) {}\npublic Mono<String> b(@Valid @RequestBody Start req) {}")
    assert sc.validation_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, f, "public Mono<String> b(@Valid @RequestBody Start req) {}")
    assert sc.validation_check(ctx_for(tmp_path)).status == "pass"


def test_error_handler_that_returns_exception_messages_fails(tmp_path):
    f = ".claude/skills/new-api/references/templates-controllers.md"
    write(tmp_path, f, "@RestControllerAdvice\nclass G { @ExceptionHandler(RuntimeException.class) x(RuntimeException ex){ return Map.of(\"error\", ex.getMessage()); } }")
    assert sc.error_leak_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, f, "@RestControllerAdvice\nclass G { @ExceptionHandler(RuntimeException.class) x(RuntimeException ex){ return ProblemDetail.forStatus(502); } }")
    assert sc.error_leak_check(ctx_for(tmp_path)).status == "pass"


def test_authentication_is_found_only_when_a_template_configures_it(tmp_path):
    write(tmp_path, ".claude/skills/new-springboot-app/SKILL.md", "no security here")
    assert sc.authentication_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, ".claude/skills/new-springboot-app/SKILL.md", "<artifactId>spring-boot-starter-security</artifactId>")
    assert sc.authentication_check(ctx_for(tmp_path)).status == "pass"


def test_literal_secrets_in_template_config_fail_but_placeholders_pass(tmp_path):
    f = ".claude/skills/new-database/SKILL.md"
    write(tmp_path, f, "spring:\n  datasource:\n    password: hunter2\n")
    assert sc.template_secrets_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, f, "spring:\n  datasource:\n    password: ${DB_PASSWORD}\n    username: <your user>\n")
    assert sc.template_secrets_check(ctx_for(tmp_path)).status == "pass"


def test_every_check_has_a_unique_id_a_framework_and_a_valid_scope():
    checks = sc.all_checks()
    assert len(checks) >= 40
    ids = [c.id for c in checks]
    assert len(ids) == len(set(ids))
    assert all(c.framework and c.scope in sc.SCOPES and c.title for c in checks)
    frameworks = " ".join(c.framework for c in checks)
    for needed in ["V1.", "V2.", "V3.", "V4.", "V5.", "V7.", "V8.", "V10.", "V12.", "V13.", "V14.", "LLM01", "LLM02", "LLM03", "LLM05", "LLM06", "LLM07", "LLM10"]:
        assert needed in frameworks, needed


def test_a_full_run_without_probes_or_audits_fails_closed(tmp_path):
    ctx = sc.Context(root=tmp_path, probes=FakeProbes(error="node not found"), audit=False, work_dir=tmp_path)
    items = [sc.evaluate(c, ctx) for c in sc.all_checks()]
    assert all(i.status in sc.STATUSES for i in items)
    assert not any(i.status == "pass" and not i.evidence for i in items)
    s = sc.summarise(items)["overall"]
    assert s["percent"] == 0.0 or s["percent"] is None or s["pass"] <= s["pass"] + s["fail"]
    # an empty repository proves nothing, so nothing may pass
    assert s["pass"] == 0


def test_cli_prints_json(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(sc, "run_studio_probes", lambda root: (_ for _ in ()).throw(RuntimeError("no node")))
    code = sc.main(["--root", str(tmp_path), "--json", "--no-audit"])
    out = json.loads(capsys.readouterr().out)
    assert set(out) >= {"items", "summary", "formula"}
    assert out["summary"]["overall"]["pass"] == 0
    assert code == 0


# ------------------------------------------------------------------ accepted by owner decision (no authentication)
DECISION = "developer-only local baseline; no login by owner decision (2026-10-23)"


def test_accepted_items_are_not_applicable_with_the_decision_reason_but_keep_their_real_result(tmp_path):
    c = sc.Check(id="G01", framework="ASVS V2.1.1", scope="generated-app", title="t", fn=lambda ctx: sc.bad("no login"), accepted=DECISION)
    r = sc.evaluate(c, CTX)
    assert (r.status, r.reason, r.underlying) == ("not-applicable", DECISION, "fail")
    assert "no login" in r.evidence


def test_an_accepted_item_that_could_not_be_verified_is_still_accepted_but_underlying_fails():
    def boom(ctx):
        raise RuntimeError("x")

    r = sc.evaluate(sc.Check(id="G01", framework="ASVS V2.1.1", scope="generated-app", title="t", fn=boom, accepted=DECISION), CTX)
    assert r.status == "not-applicable" and r.underlying == "fail"


def test_summary_reports_the_score_with_and_without_the_accepted_items():
    items = [item("pass", "generated-app"), item("fail", "generated-app"),
             sc.Item(id="G01", framework="f", scope="generated-app", title="t", status="not-applicable", evidence="e", reason=DECISION, underlying="fail"),
             sc.Item(id="G02", framework="f", scope="generated-app", title="t", status="not-applicable", evidence="e", reason=DECISION, underlying="fail")]
    s = sc.summarise(items)["generated_app"]
    assert s["percent"] == 50.0 and s["accepted"] == 2
    assert s["percent_if_counted"] == 25.0  # 1 pass of 4 when the accepted items are counted by their real result


def test_accepted_items_are_exactly_the_no_authentication_ones():
    accepted = {c.id for c in sc.all_checks() if c.accepted}
    assert accepted == {"G01", "G02", "G13"}
    assert all(c.accepted == DECISION for c in sc.all_checks() if c.accepted)


def test_no_other_check_is_weakened_a_failing_ordinary_check_stays_a_fail():
    r = sc.evaluate(check(lambda c: sc.bad("x")), CTX)
    assert r.status == "fail" and r.underlying == "fail"


def test_security_headers_need_nosniff_referrer_and_framing(tmp_path):
    f = ".claude/skills/new-api/references/templates-core.md"
    write(tmp_path, f, 'response.setHeader("X-Content-Type-Options", "nosniff");')
    assert sc.security_headers_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, f, 'h("X-Content-Type-Options", "nosniff"); h("Referrer-Policy", "no-referrer"); h("X-Frame-Options", "DENY");')
    assert sc.security_headers_check(ctx_for(tmp_path)).status == "pass"


def test_error_handler_check_also_rejects_an_engine_body_in_the_exception(tmp_path):
    f = ".claude/skills/new-api/references/templates-core.md"
    write(tmp_path, ".claude/skills/new-api/references/templates-controllers.md", "@RestControllerAdvice\nclass G { x(){ return ProblemDetail.forStatus(502); } }")
    write(tmp_path, f, 'class ApiErrorHandler { Mono<Throwable> m(ClientResponse r){ return r.bodyToMono(String.class).map(body -> new ApiException("failed: " + body)); } }')
    assert sc.error_leak_check(ctx_for(tmp_path)).status == "fail"
    write(tmp_path, f, 'class ApiErrorHandler { Mono<Throwable> m(ClientResponse r){ return r.bodyToMono(String.class).doOnNext(body -> log.warn("upstream {}", body)).then(Mono.error(new UpstreamException(r.statusCode().value()))); } }')
    assert sc.error_leak_check(ctx_for(tmp_path)).status == "pass"


def test_run_ceiling_needs_a_wall_clock_limit_wired_from_config_and_a_turn_flag(tmp_path):
    write(tmp_path, "apps/studio/server/src/agents/claude/index.ts", "const a = 1;")
    write(tmp_path, "apps/studio/server/src/runner.ts", "setTimeout(kill, this.cfg.agentMaxRunMs)")
    write(tmp_path, "apps/studio/server/src/config.ts", "agentMaxRunMs: intFromEnv(env, 'STUDIO_MAX_RUN_MINUTES', 120)")
    assert sc.turn_ceiling_check(ctx_for(tmp_path)).status == "fail"  # no turn flag
    write(tmp_path, "apps/studio/server/src/agents/claude/index.ts", "['--max-turns', String(n)]")
    assert sc.turn_ceiling_check(ctx_for(tmp_path)).status == "pass"
    write(tmp_path, "apps/studio/server/src/runner.ts", "nothing")
    assert sc.turn_ceiling_check(ctx_for(tmp_path)).status == "fail"  # no wall-clock limit


# ------------------------------------------------------------------ the model-list lookup (the agentic option's one outbound call)
GOOD_MODELS_TS = "export const listModels = async () => { const r = await fetch(url, { headers, redirect: 'error', signal }); return r; };"
GOOD_PROVIDERS = json.dumps({"providers": [
    {"id": "openai", "modelsUrl": "https://api.openai.com/v1/models", "local": False},
    {"id": "ollama", "modelsUrl": "http://localhost:11434/api/tags", "local": True},
]})


def models_project(tmp_path, models_ts=GOOD_MODELS_TS, providers=GOOD_PROVIDERS):
    write(tmp_path, "apps/studio/server/src/models.ts", models_ts)
    write(tmp_path, ".claude/skills/orkest-core/scripts/llm-providers.json", providers)
    return ctx_for(tmp_path)


def test_model_lookup_passes_for_one_fetch_that_refuses_redirects_and_fixed_https_hosts(tmp_path):
    assert sc.model_lookup_check(models_project(tmp_path)).status == "pass"


@pytest.mark.parametrize("models_ts,why", [
    ("const r = await fetch(url, { headers });", "redirect"),
    (GOOD_MODELS_TS + "\nawait fetch(other, { redirect: 'error' });", "one fetch"),
    (GOOD_MODELS_TS + "\nfs.writeFileSync('k', key);", "write"),
    (GOOD_MODELS_TS + "\nconsole.log(key);", "log"),
])
def test_model_lookup_fails_on_followed_redirects_a_second_call_a_write_or_a_log(tmp_path, models_ts, why):
    assert sc.model_lookup_check(models_project(tmp_path, models_ts)).status == "fail", why


def test_model_lookup_fails_when_a_provider_host_is_plain_http_or_a_local_one_is_not_loopback(tmp_path):
    http = json.dumps({"providers": [{"id": "x", "modelsUrl": "http://api.x.example/models", "local": False}]})
    assert sc.model_lookup_check(models_project(tmp_path, providers=http)).status == "fail"
    remote_local = json.dumps({"providers": [{"id": "x", "modelsUrl": "http://192.168.1.5:11434/api/tags", "local": True}]})
    assert sc.model_lookup_check(models_project(tmp_path, providers=remote_local)).status == "fail"


def test_model_lookup_without_its_files_is_could_not_verify(tmp_path):
    out = sc.evaluate(check(sc.model_lookup_check), ctx_for(tmp_path))
    assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


GOOD_TYPES = """export type AgenticChoice = { enabled: boolean };
export interface AgenticProvider {
  provider: string;
  model: string;
  secretName: string;
  baseUrl?: string;
}
"""
GOOD_AGENTIC = """const PROVIDER_FIELDS = new Set(['provider', 'model', 'secretName', 'baseUrl']);
export function isKeyLike(name: string) { return true; }
export function lenientProviders(v: unknown) { return []; }
"""
GOOD_ENGINE = """if (args['agentic-api-key'] !== undefined) fail('never stored');
const looksLikeKey = (name) => false;
"""


def keys_project(tmp_path, engine_js=GOOD_ENGINE, extra=None):
    write(tmp_path, ".claude/skills/orkest-core/scripts/generation-state/engine.js", engine_js)
    write(tmp_path, "apps/studio/shared/types.ts", GOOD_TYPES)
    write(tmp_path, "apps/studio/server/src/agentic.ts", GOOD_AGENTIC)
    write(tmp_path, "apps/studio/server/src/settings.ts", "import { lenientProviders } from './agentic.js';")
    write(tmp_path, "apps/studio/server/src/models.ts", "const key = request.apiKey;")
    write(tmp_path, "apps/studio/server/src/app.ts", "const apiKey = req.body?.apiKey;\nres.json(await listModels({ provider, apiKey }));")
    for rel, text in (extra or {}).items():
        write(tmp_path, rel, text)
    return ctx_for(tmp_path)


def test_key_persistence_passes_when_the_key_exists_only_in_the_lookup_and_its_route(tmp_path):
    assert sc.key_not_persisted_check(keys_project(tmp_path)).status == "pass"


@pytest.mark.parametrize("extra", [
    {"apps/studio/server/src/projects.ts": "meta.apiKey = key;"},
    {"apps/studio/server/src/settings.ts": "export interface S { apiKey: string }"},
    {"apps/studio/shared/types.ts": "export type AgenticChoice = { apiKey: string };"},
    {"apps/studio/server/src/app.ts": "const apiKey = req.body.apiKey;\nstore.update(slug, { apiKey });"},
])
def test_key_persistence_fails_when_a_key_field_reaches_state_settings_types_or_the_store(tmp_path, extra):
    assert sc.key_not_persisted_check(keys_project(tmp_path, extra=extra)).status == "fail"


@pytest.mark.parametrize("extra,why", [
    ({"apps/studio/shared/types.ts": GOOD_TYPES.replace("secretName: string;", "secretName: string; token: string;")}, "a token field in a provider"),
    ({"apps/studio/shared/types.ts": GOOD_TYPES.replace("baseUrl?: string;", "baseUrl?: string; secret: string;")}, "a secret value field in a provider"),
    ({"apps/studio/shared/types.ts": "export type AgenticChoice = { enabled: boolean };"}, "the provider type is gone"),
    ({"apps/studio/server/src/agentic.ts": GOOD_AGENTIC.replace("'baseUrl']", "'baseUrl', 'apiKey']")}, "the provider whitelist allows a key"),
    ({"apps/studio/server/src/agentic.ts": GOOD_AGENTIC.replace("export function isKeyLike", "export function other")}, "the key-like refusal is gone"),
    ({"apps/studio/server/src/settings.ts": "export const x = 1;"}, "the saved list is not cut down to names"),
])
def test_key_persistence_fails_when_a_model_provider_list_could_hold_more_than_names(tmp_path, extra, why):
    assert sc.key_not_persisted_check(keys_project(tmp_path, extra=extra)).status == "fail", why


def test_key_persistence_fails_when_engine_js_does_not_refuse_a_key_as_a_secret_name(tmp_path):
    assert sc.key_not_persisted_check(keys_project(tmp_path, engine_js="if (args['agentic-api-key'] !== undefined) fail('never stored');")).status == "fail"


def test_key_persistence_fails_when_the_state_engine_no_longer_refuses_a_key_argument(tmp_path):
    assert sc.key_not_persisted_check(keys_project(tmp_path, engine_js="const nothing = 1;")).status == "fail"


GOOD_LIVE = """const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname) ? url : null;
const req = http.request(url, { method: 'GET', agent: false }, done);
"""


def outbound(tmp_path, files):
    for rel, text in {"live.ts": GOOD_LIVE, "models.ts": "response = await fetch(url, { headers, redirect: 'error' });", **files}.items():
        write(tmp_path, f"apps/studio/server/src/{rel}", text)
    return sc.no_network_client_check(sc.Context(root=tmp_path, probes=FakeProbes({"outbound_loopback_only": {"ok": True, "evidence": "p"}}), audit=False, work_dir=tmp_path))


def test_outbound_check_allows_the_model_lookup_next_to_the_health_get(tmp_path):
    assert outbound(tmp_path, {}).status == "pass"
    assert outbound(tmp_path, {"other.ts": "await fetch(x);"}).status == "fail"


@pytest.mark.parametrize("files", [
    {"other.ts": "const send = deps.fetchImpl ?? fetch;"},
    {"other.ts": "await upload(url, { fetchImpl: fetch });"},
    {"other.ts": "const res = await fetchImpl(url);"},
    {"other.ts": "https.get(url, done);"},
    {"other.ts": "net.connect({ host, port });"},
    {"other.ts": "import axios from 'axios';"},
    # a second call in a listed file, written exactly like the listed one
    {"live.ts": GOOD_LIVE + "http.request(url, { method: 'GET' });\n"},
    # a listed file whose call is no longer the listed one
    {"live.ts": GOOD_LIVE.replace("method: 'GET'", "method: 'POST'")},
    {"models.ts": "response = await fetch(url, { headers });"},
    # a listed file that lost what holds its destination
    {"live.ts": GOOD_LIVE.replace("LOCAL_HOSTS.has(url.hostname)", "true")},
    {"live.ts": GOOD_LIVE.replace("'[::1]'", "'[::1]', 'evil.example'")},
])
def test_outbound_check_still_catches_a_new_call_or_a_lost_destination_rule(tmp_path, files):
    assert outbound(tmp_path, files).status == "fail"


def repository_copy(tmp_path, *relative):
    """A copy of real files, for a test that breaks one thing in them."""
    for rel in relative:
        write(tmp_path, rel, (sc.REPO / rel).read_text(encoding="utf-8"))


@pytest.mark.parametrize("rel,old,new", [
    ("openbao/client.ts", "!hosts.includes(url.hostname)", "false"),
    ("openbao/client.ts", "redirect: 'error'", "redirect: 'follow'"),
    ("camunda-hub.ts", "if (!isAllowed(method, url)) throw", "if (false) throw"),
    ("marketplace.ts", "if (!allowed) throw", "if (false) throw"),
    ("community-marketplace.ts", "&& !TEMPLATE_FILE.test(url)", "&& false"),
    ("routes-pega.ts", "redirect: 'error', ", ""),
    ("routes-pega.ts", "async function relay", "const other = () => f('https://evil.example');\n  async function relay"),
    ("custom-model.ts", "await call(fetchImpl, `${input.baseUrl}/models`", "await call(fetchImpl, `https://evil.example/models`"),
    ("camunda-restart.ts", "http://${LOOPBACK_HOST}:", "http://${host}:"),
    ("doctor.ts", "defaultStudioAnswers)(cfg.port, cfg.host)", "defaultStudioAnswers)(cfg.port, query.host)"),
])
def test_outbound_check_passes_on_the_repository_and_fails_when_a_real_destination_rule_is_removed(tmp_path, rel, old, new):
    sources = [f.relative_to(sc.REPO).as_posix() for f in (sc.REPO / "apps/studio/server/src").rglob("*.ts")]
    repository_copy(tmp_path, *sources)
    ctx = sc.Context(root=tmp_path, probes=FakeProbes({"outbound_loopback_only": {"ok": True, "evidence": "p"}}), audit=False, work_dir=tmp_path)
    before = sc.no_network_client_check(ctx)
    assert before.status == "pass", before.evidence
    path = tmp_path / "apps/studio/server/src" / rel
    text = path.read_text(encoding="utf-8")
    assert old in text
    path.write_text(text.replace(old, new, 1), encoding="utf-8")
    assert sc.no_network_client_check(ctx).status == "fail"


NETWORK_TOOLS = [".claude/skills/orkest-core/scripts/local_llm_check.py", ".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py", ".claude/skills/orkest-core/scripts/secrets_run.py"]


def test_the_tools_network_check_passes_on_the_repository_tools(tmp_path):
    repository_copy(tmp_path, *NETWORK_TOOLS)
    out = sc.tools_no_network_check(ctx_for(tmp_path))
    assert out.status == "pass", out.evidence


@pytest.mark.parametrize("rel,old,new", [
    (".claude/skills/orkest-core/scripts/local_llm_check.py", "if allow_remote or parts.hostname.lower() in LOOPBACK:", "if True:"),
    (".claude/skills/orkest-core/scripts/local_llm_check.py", "import urllib.request\n", "import urllib.request\nimport requests\n"),
    (".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py", "        assert_local(base)\n", ""),
    (".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py", "_OPENER.open(req, timeout=self.timeout)", "urllib.request.urlopen(req, timeout=self.timeout)"),
    (".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py", 'origin = f"http://127.0.0.1:{port}"', 'origin = f"http://{host}:{port}"'),
    (".claude/skills/orkest-core/scripts/secrets_run.py", "parts.hostname not in LOCAL_HOSTS", "False"),
    (".claude/skills/orkest-core/scripts/secrets_run.py", "urllib.request.ProxyHandler({}), ", ""),
])
def test_the_tools_network_check_fails_when_a_local_tool_loses_its_limit(tmp_path, rel, old, new):
    repository_copy(tmp_path, *NETWORK_TOOLS)
    text = (tmp_path / rel).read_text(encoding="utf-8")
    assert old in text
    (tmp_path / rel).write_text(text.replace(old, new, 1), encoding="utf-8")
    assert sc.tools_no_network_check(ctx_for(tmp_path)).status == "fail"


@pytest.mark.parametrize("rel,text", [
    (".claude/skills/orkest-core/scripts/doc_extra.py", "import urllib.request\n"),
    (".claude/skills/camunda-e2e-pipeline/scripts/doc_extra.py", "from anthropic import Anthropic\n"),
    (".claude/skills/camunda-e2e-pipeline/scripts/doc_extra.py", "import secrets_run\n"),
    (".claude/skills/orkest-core/scripts/doc_extra.py", "def f():\n    from scenario_run import Http\n"),
])
def test_the_tools_network_check_still_fails_for_any_other_tool(tmp_path, rel, text):
    repository_copy(tmp_path, *NETWORK_TOOLS)
    write(tmp_path, rel, text)
    assert sc.tools_no_network_check(ctx_for(tmp_path)).status == "fail"


OPENCODE_LINE = "  if (model.keyEnvName) options.apiKey = `{env:${model.keyEnvName}}`;"
APP_LOOKUP = "const apiKey = req.body?.apiKey;\nres.json(await listModels({ provider, apiKey }));\n"


def test_key_persistence_allows_the_one_line_that_holds_no_typed_key(tmp_path):
    extra = {"apps/studio/server/src/custom-model-run.ts": OPENCODE_LINE, "apps/studio/server/src/app.ts": APP_LOOKUP}
    out = sc.key_not_persisted_check(keys_project(tmp_path, extra=extra))
    assert out.status == "pass", out.evidence


@pytest.mark.parametrize("extra", [
    {"apps/studio/server/src/custom-model-run.ts": "  options.apiKey = storedKey(model.keyEnvName);"},
    {"apps/studio/server/src/custom-model-run.ts": OPENCODE_LINE + "\n" + OPENCODE_LINE},
    {"apps/studio/server/src/custom-model-run.ts": OPENCODE_LINE + " log(options.apiKey);"},
    # the Pega service takes no key: any key in its route file is refused
    {"apps/studio/server/src/routes-pega.ts": "  apiKey?: string;\n", "apps/studio/server/src/app.ts": APP_LOOKUP},
    {"apps/studio/server/src/routes-pega.ts": "  store.save({ apiKey: req.body.apiKey });", "apps/studio/server/src/app.ts": APP_LOOKUP},
    {"apps/studio/server/src/other.ts": OPENCODE_LINE},
])
def test_key_persistence_still_fails_for_any_other_use_of_a_key(tmp_path, extra):
    assert sc.key_not_persisted_check(keys_project(tmp_path, extra=extra)).status == "fail"


APP_GRAPH = """const GRAPH_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'";
api.get("/projects/:slug/graph", async (req, res) => {
  res.setHeader("Content-Security-Policy", GRAPH_CSP);
});
api.get("/other", () => {});
"""


def graph(tmp_path, text):
    write(tmp_path, "apps/studio/server/src/app.ts", text)
    return sc.graph_sandbox_check(ctx_for(tmp_path)).status


def test_the_graph_sandbox_check_takes_either_quote_and_still_fails_without_the_sandbox(tmp_path):
    assert graph(tmp_path, APP_GRAPH) == "pass"
    assert graph(tmp_path, APP_GRAPH.replace('setHeader("Content-Security-Policy"', "setHeader('Content-Security-Policy'").replace('"/projects/:slug/graph"', "'/projects/:slug/graph'")) == "pass"
    for broken in [APP_GRAPH.replace('  res.setHeader("Content-Security-Policy", GRAPH_CSP);\n', ""),
                   APP_GRAPH.replace('  res.setHeader("Content-Security-Policy", GRAPH_CSP);\n', "").replace("() => {});", '(q, res) => res.setHeader("Content-Security-Policy", GRAPH_CSP));'),
                   APP_GRAPH.replace('"Content-Security-Policy", GRAPH_CSP', "\"Content-Security-Policy', GRAPH_CSP"),
                   APP_GRAPH.replace("sandbox allow-scripts; ", ""),
                   APP_GRAPH.replace("allow-scripts", "allow-scripts allow-same-origin"),
                   APP_GRAPH.replace("default-src 'none'", "default-src 'self'")]:
        assert graph(tmp_path, broken) == "fail", broken


# ------------------------------------------------------------------ the two checks that follow the code, not its comments or file names
def studio_tree(tmp_path, files):
    for rel, text in files.items():
        path = tmp_path / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return ctx_for(tmp_path)


def test_no_shell_check_ignores_comments_that_name_the_forbidden_option(tmp_path):
    ctx = studio_tree(tmp_path, {"apps/studio/server/src/exec.ts": "/**\n * Never `shell: true` with user text.\n */\n// exec( is not used either\nspawn(file, args);\n"})
    assert sc.no_shell_check(ctx).status == "pass"


def test_no_shell_check_still_fails_on_real_use(tmp_path):
    for code in ("spawn(file, args, { shell: true });", "execSync(command);", "import { exec } from 'node:child_process';"):
        ctx = studio_tree(tmp_path, {"apps/studio/server/src/exec.ts": code + "\n"})
        assert sc.no_shell_check(ctx).status == "fail", code


def test_the_bind_check_follows_listen_to_whichever_server_file_calls_it(tmp_path):
    probes = FakeProbes({"bind_loopback": {"ok": True, "evidence": "127.0.0.1"}})
    config = "export const x = { host: '127.0.0.1' };\n"

    def run(folder, files):
        for rel, text in files.items():
            (folder / rel).parent.mkdir(parents=True, exist_ok=True)
            (folder / rel).write_text(text, encoding="utf-8")
        return sc.bind_check(sc.Context(root=folder, probes=probes, audit=False, work_dir=folder))

    for where in ("server.ts", "main.ts"):
        folder = tmp_path / where
        listen = "createApp().listen(cfg.port, cfg.host, () => {});\n"
        assert run(folder, {f"apps/studio/server/src/{where}": listen, "apps/studio/server/src/config.ts": config}).status == "pass", where
    wrong = "createApp().listen(4100);\n"
    assert run(tmp_path / "none", {"apps/studio/server/src/main.ts": wrong, "apps/studio/server/src/config.ts": config}).status == "fail"


def test_the_bind_check_takes_the_loopback_constant_and_nothing_else(tmp_path):
    listen = "createApp().listen(cfg.port, cfg.host, () => {});\n"
    probes = FakeProbes({"bind_loopback": {"ok": True, "evidence": "127.0.0.1"}})
    good = "export const LOOPBACK_HOST = '127.0.0.1';\ninterface C {\n  host: string;\n}\nconst c = {\n    host: LOOPBACK_HOST,\n};\n"
    cases = [(good, "pass"),
             (good.replace("'127.0.0.1'", "'0.0.0.0'"), "fail"),
             (good.replace("export const LOOPBACK_HOST = '127.0.0.1';", "export const LOOPBACK_HOST = process.env.HOST ?? '127.0.0.1';"), "fail"),
             (good.replace("host: LOOPBACK_HOST,", "host: env.STUDIO_HOST ?? LOOPBACK_HOST,"), "fail"),
             (good.replace("host: LOOPBACK_HOST,", "host: '0.0.0.0',"), "fail"),
             (good + "const other = { host: '0.0.0.0' };\n", "fail"),
             (good.replace("    host: LOOPBACK_HOST,\n", ""), "fail")]
    for i, (config, expected) in enumerate(cases):
        write(tmp_path / str(i), "apps/studio/server/src/main.ts", listen)
        write(tmp_path / str(i), "apps/studio/server/src/config.ts", config)
        out = sc.bind_check(sc.Context(root=tmp_path / str(i), probes=probes, audit=False, work_dir=tmp_path))
        assert out.status == expected, config


def test_the_security_stage_check_passes_on_this_repository_and_fails_when_the_gate_is_missing(tmp_path):
    here = Path(__file__).resolve().parents[5]
    assert sc.security_stage_check(ctx_for(here)).status == "pass"
    files = {".claude/skills/orkest-core/scripts/generation-state/engine.js": "const SECURITY_STAGE = 1; // nothing else\n", ".claude/skills/camunda-security-review/scripts/security_gate.py": "x = 1\n",
             ".claude/skills/camunda-security-review/scripts/run_all.py": "NETWORK_TOOLS = {}\n"}
    assert sc.security_stage_check(studio_tree(tmp_path, files)).status == "fail"


def test_the_security_stage_check_fails_on_a_network_import_in_the_scanner(tmp_path):
    engine = "const SECURITY_STAGE = 1; security_gate.py; completionGates: BUILD_GATES\n"
    files = {".claude/skills/orkest-core/scripts/generation-state/engine.js": engine, ".claude/skills/camunda-security-review/scripts/security_gate.py": "x = 1\n",
             ".claude/skills/camunda-security-review/scripts/run_all.py": "NETWORK_TOOLS = {}\n",
             ".claude/skills/camunda-security-review/scripts/scan.py": "import urllib.request\n"}
    assert sc.security_stage_check(studio_tree(tmp_path, files)).status == "fail"


# ------------------------------------------------------------------ S51: a zip of a BRD folder
def test_zip_upload_check_passes_on_the_repository_guard():
    outcome = sc.zip_upload_check(sc.Context(root=sc.REPO, probes=None))
    assert outcome.status == "pass", outcome.evidence
    assert "zip-path" in outcome.evidence


def test_zip_upload_check_fails_as_could_not_verify_without_the_guard(tmp_path):
    outcome = sc.zip_upload_check(ctx_for(tmp_path))
    assert outcome.status == "fail" and sc.COULD_NOT_VERIFY in outcome.evidence


def test_zip_upload_check_fails_when_an_archive_is_accepted_for_another_kind(tmp_path):
    # A guard that lets a zip through on the organization path, and a bundle that writes outside its folder, must both be seen.
    tools = tmp_path / ".claude" / "skills" / "orkest-core" / "scripts"
    tools.mkdir(parents=True)
    (tools / "document_guard.py").write_text(
        "import json, sys\n"
        "print(json.dumps({'verdict': 'ok', 'findings': [], 'bundle': {'entries': []}}))\n", encoding="utf-8")
    outcome = sc.zip_upload_check(ctx_for(tmp_path))
    assert outcome.status == "fail"


# ------------------------------------------------------------------ S52: the key saver is the only writer of an environment variable
GOOD_SAVER = """import { secretStore } from './store.js';
export const storeKeyWriter = { save: (names, value) => secretStore().saveShared(Object.fromEntries(names.map((n) => [n, value]))) };
export function isSavableKeyName(name) { return SECRET_NAME.test(name); }
export function registerKeySaveRoutes(api) { const knownName = (v) => v; api.post('/x', (req, res) => res.json({ name: 1 })); }
"""
KEY_SAVE = "apps/studio/server/src/openbao/keys.ts"
PROBE_OK = {"key_saver": {"ok": True, "evidence": "probe held"}}


def saver_project(tmp_path, saver=GOOD_SAVER, other="export const x = 1;\n", probes=PROBE_OK):
    write(tmp_path, KEY_SAVE, saver)
    write(tmp_path, "apps/studio/server/src/app.ts", other)
    return sc.Context(root=Path(tmp_path), probes=FakeProbes(probes), audit=False, work_dir=Path(tmp_path))


def test_key_saver_check_passes_for_the_safe_saver_and_a_held_probe(tmp_path):
    out = sc.key_saver_check(saver_project(tmp_path))
    assert out.status == "pass" and "probe held" in out.evidence


@pytest.mark.parametrize("other", [
    "process.env.PATH = x;",
    "process.env['OPENAI_API_KEY'] = key;",
    "execFile('powershell', ['-c', '[Environment]::SetEnvironmentVariable(\"A\",\"b\",\"User\")']);",
    "spawn('setx', ['A', 'b']);",
    "execFile('reg', ['add', 'HKCU\\Environment']);",
])
def test_key_saver_check_fails_when_any_code_writes_an_environment_variable(tmp_path, other):
    out = sc.key_saver_check(saver_project(tmp_path, other=other))
    assert out.status == "fail" and "environment variable is written" in out.evidence


def test_key_saver_check_ignores_a_comment_and_reading_the_environment(tmp_path):
    other = "// process.env.PATH = x would be bad\nconst home = process.env.HOME;\nif (process.env.X === 'a') {}\n"
    assert sc.key_saver_check(saver_project(tmp_path, other=other)).status == "pass"


def test_key_saver_check_allows_only_a_removal_in_the_one_time_move_tool(tmp_path):
    ctx = saver_project(tmp_path)
    move = "apps/studio/server/src/openbao/move.ts"
    write(tmp_path, move, "run(`[Environment]::SetEnvironmentVariable('${name}', $null, 'User')`);\n")
    assert sc.key_saver_check(ctx).status == "pass"
    write(tmp_path, move, "run(`[Environment]::SetEnvironmentVariable('${name}', 'a-value', 'User')`);\n")
    out = sc.key_saver_check(ctx)
    assert out.status == "fail" and "environment variable is written" in out.evidence


@pytest.mark.parametrize("saver, why", [
    (GOOD_SAVER.replace("isSavableKeyName", "somethingElse"), "allow-list"),
    (GOOD_SAVER.replace("saveShared(", "keepSomewhere("), "secret store"),
    (GOOD_SAVER + "fs.writeFileSync(file, value);\n", "writes a file"),
    (GOOD_SAVER + "console.log('saving');\n", "logs"),
    (GOOD_SAVER + "process.env.GEMINI_API_KEY = value;\n", "environment variable is written"),
    (GOOD_SAVER.replace("res.json({ name: 1 })", "res.json({ value })"), "response"),
])
def test_key_saver_check_fails_for_each_unsafe_saver(tmp_path, saver, why):
    out = sc.key_saver_check(saver_project(tmp_path, saver=saver))
    assert out.status == "fail" and why in out.evidence


def test_key_saver_check_fails_when_the_probe_failed_or_did_not_run(tmp_path):
    held = {"key_saver": {"ok": False, "evidence": "PATH was accepted"}}
    out = sc.key_saver_check(saver_project(tmp_path, probes=held))
    assert out.status == "fail" and "PATH was accepted" in out.evidence
    out = sc.key_saver_check(saver_project(tmp_path, probes={}))
    assert out.status == "fail" and sc.COULD_NOT_VERIFY in out.evidence


def test_key_saver_check_without_the_saver_file_is_could_not_verify(tmp_path):
    out = sc.evaluate(next(c for c in sc.all_checks() if c.id == "S52"), ctx_for(tmp_path))
    assert out.status == "fail"


def test_the_scorecard_lists_the_key_saver_item_and_s50_names_it_as_the_one_exception():
    items = {c.id: c for c in sc.all_checks()}
    assert "key saver" in items["S52"].title and items["S52"].scope == "studio"
    assert "S52" in items["S50"].title
