#!/usr/bin/env python3
"""c7_24_gen_springboot_email.py - generate the Spring Boot 3.5 mailbox poller + Camunda 7.24 process for a Pega Service-Email rule and its listener.

Input: service-email-spec.json (c7_24_service_email_spec.py). One project per Service-Email rule (one mailbox each; with several rules each
goes to its own sub-folder of --out-dir). The project is:
  MailPoller          the Email Listener: every latency period reads the unread mail of the folder (max messages), runs it with the
                      configured threads, at most the maximum processing time per message; ONLY after the Camunda 7 engine accepted the
                      start (or knows the mail already) it deletes the mail (keep messages on server = false) or marks it read. A mail the
                      engine did not take stays unread and is retried with a growing wait; a malformed mail goes to the error folder.
                      blocked listener -> pega.email.enabled=false: nothing is read, nothing is started.
  EmailParser         header fields, one body chosen by "Handle HTML content" (prefer text / prefer HTML), attachments saved to disk
  EmailMapping        generated: Request-tab header and body rows -> process variables, activity parameters
  EmailService        business key = hash of the Message-ID; runtime + history duplicate check; start through the engine REST API
  RestEngineClient    POST /engine-rest/message (message start event) or POST /process-definition/key/{key}/start
  EmailWorkers        external task handler (worker) on topic pega.activity.<Activity>, @ExternalTaskSubscription of the official Spring Boot starter: the converted activity (--activities) or a stub that fails closed
  MailPollerTest      JUnit tests against a real IMAP server (GreenMail) and a fake engine
  <process>.bpmn      message start event -> external service task -> end event, camunda:historyTimeToLive
Credentials are never generated: PEGA_EMAIL_PASSWORD, ENGINE_REST_USER, ENGINE_REST_PASSWORD.

Usage: c7_24_gen_springboot_email.py SPEC.json --out-dir DIR [--java-package com.example.pega] [--group-id ..] [--artifact-id ..] [--service NAME]
         [--boot-version 3.5.5] [--camunda-version 7.24.0] [--java-version 17] [--greenmail-version 2.1.16] [--history-ttl P30D]
         [--activities integration-extract.json]
Exit codes: 0 ok | 2 bad input | 3 nothing to generate
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys
from xml.sax.saxutils import escape, quoteattr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TEMPLATES = os.path.join(HERE, "templates")
STATIC_MAIL = ("InboundEmail", "EmailParser", "EmailService", "MailPoller", "EmailListenerProperties", "MalformedMailException")
STATIC_ENGINE = ("EngineProperties", "EngineClient", "RestEngineClient", "EngineAuthConfig")

import c7_24_service_email_spec as spec_mod  # noqa: E402
from c7_24_service_email_spec import ident  # noqa: E402


def jstr(s):
    return '"%s"' % str(s).replace("\\", "\\\\").replace('"', '\\"')


def render(name, **kv):
    t = open(os.path.join(TEMPLATES, name), encoding="utf-8").read()
    for k, v in kv.items():
        t = t.replace("@@%s@@" % k, str(v))
    left = re.findall(r"@@[A-Z_]+@@", t)
    assert not left, "%s: placeholders left %s" % (name, left)
    return t


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def names(svc):
    return svc.get("camunda") or spec_mod.camunda_names(svc["package"], svc["class"], svc["method"], svc["activity"])


def mapping_java(svc, pkg):
    n = names(svc)
    hdr = "".join('        HEADERS.add(new String[] {%s, %s});\n' % (jstr(h["source"]), jstr(h["variable"])) for h in svc["request"]["headers"])
    params = "".join("        ACTIVITY_PARAMS.put(%s, %s);\n" % (jstr(k), jstr(v)) for k, v in svc["activity_params"].items())
    body_var = (svc["request"]["body"] or {}).get("variable") or "body"
    return '''package %s.mail;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Generated from the Service-Email rule %s: do not edit, regenerate from the spec. */
final class EmailMapping {
    private EmailMapping() { }

    static final String PROCESS_KEY = %s;
    /** Name of the message start event: unique across the deployed definitions (POST /message). */
    static final String MESSAGE_NAME = %s;
    /** Request tab, message header rows: {field of the received mail, process variable}. */
    static final List<String[]> HEADERS = new ArrayList<>();
    /** Request tab, message data row: the variable that receives the body. */
    static final String BODY_VARIABLE = %s;
    /** Constant parameters of the service activity (Service tab). */
    static final Map<String, Object> ACTIVITY_PARAMS = new LinkedHashMap<>();

    static {
%s%s    }
}
''' % (pkg, svc["name"], jstr(n["process_key"]), jstr(n["message_name"]), jstr(body_var), hdr, params)


def skip_roots(svc):
    """First page / property of every mapped clipboard key: the input of the mapping, not an output of the activity."""
    roots = set()
    req = svc["request"]
    keys = [h.get("map_to_key") for h in req["headers"]] + [(req["body"] or {}).get("map_to_key")]
    for k in keys:
        if k:
            roots.add(re.sub(r"\(\d+\)", "", str(k).lstrip(".").split(".")[0]))
    return roots


def worker_java(svc, pkg, prov):
    """EmailWorkers: the converted activity when the archive holds it, else a stub that fails closed."""
    req = svc["request"]
    n = names(svc)
    reads = sorted({h["variable"] for h in req["headers"]} | {(req["body"] or {}).get("variable") or "body"} | set(svc["activity_params"]))
    kv = dict(PKG=pkg, CLASS="EmailWorkers", TOPIC=n["topic"], RETRIES=3, ACTIVITY=svc["activity"], ACTIVITY_CLASS=svc["activity_class"],
              READS=", ".join(reads) + ", attachments")
    if prov and prov.has(svc["activity"], svc["activity_class"]):
        in_b = sorted({(h["variable"], h["map_to_key"]) for h in req["headers"] if h.get("variable") and h.get("map_to_key")} |
                      ({((req["body"] or {}).get("variable") or "body", req["body"]["map_to_key"])} if req["body"] and req["body"].get("map_to_key") else set()))
        consts = {k: v for k, v in svc["activity_params"].items() if isinstance(v, str)}
        whens = sorted({(r["variable"], r["condition_key"]) for r in svc["responses"] if r["kind"] == "when" and r.get("variable") and r.get("condition_key")})
        body, roots = prov.run_method(svc["activity"], svc["activity_class"], in_b, consts, whens, skip_roots(svc))
        kv.update(DOC="The Pega service activity of %s as a Camunda 7 external task handler (worker) (converted activity logic; see activity-conversion.json)." % svc["name"],
                  ACT_IMPORTS=("import %(p)s.activity.Activities;\nimport %(p)s.activity.NotConverted;\nimport %(p)s.activity.Pega;\n"
                               "import %(p)s.activity.PegaClipboard;\nimport %(p)s.activity.PegaHooks;\nimport %(p)s.activity.PegaStore;\n") % {"p": pkg},
                  ACT_FIELDS="    private final PegaStore store;\n    private final PegaHooks hooks;\n",
                  ACT_CTOR_PARAMS="PegaStore store, PegaHooks hooks", ACT_CTOR_BODY="        this.store = store;\n        this.hooks = hooks;\n",
                  SKIP_SET=", ".join(jstr(r) for r in roots), FAIL_CLOSED="e instanceof UnsupportedOperationException || e instanceof NotConverted", RUN_BODY=body)
    else:
        kv.update(DOC="The Pega service activity of %s as a Camunda 7 external task handler (worker): THE PART TO WRITE (the archive does not hold the activity)." % svc["name"],
                  ACT_IMPORTS="", ACT_FIELDS="", ACT_CTOR_PARAMS="", ACT_CTOR_BODY="", SKIP_SET="", FAIL_CLOSED="e instanceof UnsupportedOperationException",
                  RUN_BODY='        throw new UnsupportedOperationException("Pega activity %s is not migrated yet: implement it in EmailWorkers.run");' % svc["activity"])
    return render("EmailWorkers.java.tmpl", **kv)


def yml(svc):
    L, A = svc["listener"] or {}, svc["account"] or {}
    rec = A.get("receive") or {}
    n = names(svc)
    ssl = str(rec.get("ssl")).lower() != "false"
    backoff = spec_mod.DATA["retry_backoff_seconds"]["values"]
    return render("application.yml.tmpl", MESSAGE_NAME=n["message_name"], PROCESS_KEY=n["process_key"],
                  LISTENER_NAME=L.get("name") or "(none in the archive)", ACCOUNT_NAME=A.get("name") or "(none in the archive)",
                  ENABLED="false" if L.get("blocked") else "true", HOST=rec.get("host") or "localhost", PORT=rec.get("port") or spec_mod.default_port(A, ssl),
                  SSL="true" if ssl else "false", SAVE_ATTACHMENTS="false" if L.get("save_attachments") is False else "true",
                  MAX_SIZE_KB=L.get("max_size_kb") or spec_mod.DEF["max_size_unlimited"], RETRY_BACKOFF=",".join("PT%dS" % s for s in backoff),
                  SSL_PROTOCOLS=("    ssl-protocols: %s\n" % L["ssl_protocol"]) if L.get("ssl_protocol") else "",
                  USERNAME=rec.get("user") or A.get("address") or "", FOLDER=L.get("folder") or "INBOX", LATENCY=L.get("latency_seconds") or 60,
                  MAX_MESSAGES=L.get("max_messages") or 100, MAX_PROCESSING=L.get("max_processing_seconds") or 300, THREADS=L.get("threads") or 1,
                  POST_PROCESS="SEEN" if L.get("keep_messages") else "DELETE")


def test_java(svc, pkg):
    va = []
    expect = {"to": '"inbox@example.test"', "from": '"customer@example.test"', "subject": '"Payment question"'}
    for h in svc["request"]["headers"]:
        if h["source"] in expect:
            va.append('        assertThat(vars.get(%s).get("value")).isEqualTo(%s);' % (jstr(h["variable"]), expect[h["source"]]))
        elif h["source"] == "date":
            va.append("        assertThat(vars).containsKey(%s);" % jstr(h["variable"]))
    body_var = (svc["request"]["body"] or {}).get("variable") or "body"
    va.append('        assertThat((String) vars.get(%s).get("value")).contains("Please check payment 42");' % jstr(body_var))
    for k, v in svc["activity_params"].items():
        va.append('        assertThat(vars.get(%s).get("value")).isEqualTo(%s);' % (jstr(k), jstr(v)))
    return render("MailPollerTest.java.tmpl", PKG=pkg, VARIABLE_ASSERTIONS="\n".join(va))


def bpmn(svc, a):
    n = names(svc)
    t = render("process.bpmn.tmpl", PROCESS_ID=n["process_key"], MESSAGE_NAME=escape(n["message_name"], {'"': "&quot;"}),
               NAME=escape("Email service " + svc["name"], {'"': "&quot;"}), HISTORY_TTL=a.history_ttl, ACTIVITY=escape(svc["activity"] or "activity", {'"': "&quot;"}),
               ACTIVITY_CLASS=escape(svc["activity_class"] or "", {'"': "&quot;"}), TOPIC=n["topic"],
               ENDPOINT=escape("mailbox folder " + ((svc["listener"] or {}).get("folder") or "INBOX"), {'"': "&quot;"}))
    return t


def generate(svc, root, a):
    pkg = a.java_package
    prov = None
    if a.activities:
        import c7_24_activity_java
        prov = c7_24_activity_java.Provider(a.activities, pkg, [(svc["activity"], svc["activity_class"])])
    n = names(svc)
    base = "src/main/java/" + pkg.replace(".", "/")
    write(root, "pom.xml", render("pom.xml.tmpl", BOOT_VERSION=a.boot_version, GROUP_ID=a.group_id, ARTIFACT_ID=os.path.basename(root) if a.multi else a.artifact_id,
                                  JAVA_VERSION=a.java_version, CAMUNDA_VERSION=a.camunda_version, GREENMAIL_VERSION=a.greenmail_version))
    write(root, "src/main/resources/application.yml", yml(svc))
    write(root, base + "/Application.java", render("Application.java.tmpl", PKG=pkg))
    for m in STATIC_ENGINE:
        write(root, "%s/engine/%s.java" % (base, m), render(m + ".java.tmpl", PKG=pkg))
    for m in STATIC_MAIL:
        write(root, "%s/mail/%s.java" % (base, m), render(m + ".java.tmpl", PKG=pkg))
    write(root, base + "/mail/EmailMapping.java", mapping_java(svc, pkg))
    write(root, base + "/worker/EmailWorkers.java", worker_java(svc, pkg, prov))
    use_real = bool(prov and prov.has(svc["activity"], svc["activity_class"]))
    if use_real:
        prov.write(write, root, base)
    write(root, "bpmn/%s.bpmn" % n["process_key"], bpmn(svc, a))
    write(root, "src/test/java/%s/mail/MailPollerTest.java" % pkg.replace(".", "/"), test_java(svc, pkg))
    L, A = svc["listener"] or {}, svc["account"] or {}
    todo = list(svc["unresolved"]) + (prov.readme_lines() if prov else [])
    readme = ("# %s\n\nGenerated by pega-service-email-to-springboot-c7-24 from `%s`. Spring Boot %s, Camunda %s (REST API + camunda-bpm-spring-boot-starter-external-task-client), Java %s.\n\n"
              "Mailbox: %s (IMAP), folder %s, every %s s%s. Process `%s` (message start event `%s`), external task topic `%s`.\n\n"
              "## To do (not in the archive)\n\n%s\n\n## Notes\n\n%s\n\n## Run\n\n"
              "1. Deploy `bpmn/%s.bpmn` to the engine (Camunda Run: copy it to `configuration/resources`, or `POST /engine-rest/deployment/create`).\n"
              "2. Camunda 7.24 REST API at `ENGINE_REST_URL` (default http://localhost:8080/engine-rest; `ENGINE_REST_USER` and `ENGINE_REST_PASSWORD` when secured: HTTP Basic for the start client and the external task client; unset = no Authorization header).\n"
              "3. Set `PEGA_EMAIL_PASSWORD` (never put it in application.yml); other settings: `PEGA_EMAIL_*`.\n"
              "4. `mvn verify` (runs the GreenMail tests), `java -jar target/*.jar`.\n" % (
                  a.artifact_id, os.path.basename(a.spec), a.boot_version, a.camunda_version, a.java_version,
                  (A.get("receive") or {}).get("host") or "(not in the archive)", L.get("folder") or "INBOX", L.get("latency_seconds") or 60,
                  " (BLOCKED in Pega: disabled)" if L.get("blocked") else "", n["process_key"], n["message_name"], n["topic"],
                  "\n".join("- " + u for u in todo) or "- nothing", "\n".join("- " + x for x in svc["notes"]) or "- none", n["process_key"]))
    write(root, "README.md", readme)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--java-package", default="com.example.pega")
    ap.add_argument("--group-id", default="com.example.pega")
    ap.add_argument("--artifact-id", default="pega-service-email-c7")
    ap.add_argument("--boot-version", default="3.5.5")
    ap.add_argument("--camunda-version", default="7.24.0")
    ap.add_argument("--java-version", default="17")
    ap.add_argument("--greenmail-version", default="2.1.16")
    ap.add_argument("--history-ttl", default="P30D")
    ap.add_argument("--service")
    ap.add_argument("--activities", help="integration-extract.json with activity_logic: the Pega activity becomes the external task handler (worker)")
    a = ap.parse_args(argv)
    try:
        spec = json.load(open(a.spec, encoding="utf-8"))
        svcs = [s for s in spec["services"] if s["activity"] and (not a.service or s["name"].lower() == a.service.lower())]
    except (OSError, ValueError, KeyError) as e:
        print("error: cannot read %s: %s" % (a.spec, e), file=sys.stderr)
        return 2
    if not svcs:
        print("nothing to generate: no Service-Email with a service activity%s" % (" named " + a.service if a.service else ""), file=sys.stderr)
        return 3
    if not re.fullmatch(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*", a.java_package):
        print("error: --java-package must be lower-case dotted identifiers", file=sys.stderr)
        return 2
    if a.activities and not os.path.isfile(a.activities):
        print("error: --activities %s not found" % a.activities, file=sys.stderr)
        return 2
    a.multi = len(svcs) > 1
    for s in svcs:
        root = os.path.join(a.out_dir, ident(s["method"]).lower() + "-" + ident(s["class"]).lower()[:40]) if a.multi else a.out_dir
        generate(s, root, a)
        print("generated %s in %s" % (s["name"], root), file=sys.stderr)
        for u in s["unresolved"]:
            print("to do: " + u, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
