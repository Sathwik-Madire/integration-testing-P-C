#!/usr/bin/env python3
"""gen_springboot_email.py - generate the Spring Boot (4.0) + Camunda 8.9 project for a Pega Service-Email rule and its listener (deterministic).

Input: service-email-spec.json (service_email_spec.py). One project per Service-Email rule (one mailbox each; with several rules each
goes to its own sub-folder of --out-dir). The project is:
  ImapPoller          the Email Listener: every latency period reads the unread mail of the folder (max messages), runs it with the
                      configured threads, at most the maximum processing time per message, then deletes it (keep messages on server =
                      false) or marks it read; a failed message is marked read and logged, never retried forever
  EmailParser         header fields, one body chosen by "Handle HTML content" (prefer text / prefer HTML), attachments saved to disk
  EmailMapping        generated: Request-tab header and body rows -> process variables, activity parameters, response conditions in order
  EmailService        starts the Camunda process of the service activity, waits for it, picks the first response condition that holds
  ReplySender         sends the Response-tab reply through SMTP to the sender (never to automatic messages or its own address)
  <Name>Workers       a @JobWorker stub for the service activity: THE PART TO WRITE (also the booleans of the Pega when rules)
  ImapPollerTest      JUnit tests against a real IMAP and SMTP server (GreenMail)
Credentials are never generated: PEGA_EMAIL_PASSWORD, PEGA_SMTP_PASSWORD. Reply text per response condition goes to application.yml
(the Pega HTML Stream rules are not in a RAP) or comes from the worker as replySubject / replyBody.

Usage: gen_springboot_email.py SPEC.json --out-dir DIR [--java-package com.example.pega] [--group-id ..] [--artifact-id ..] [--service NAME]
         [--boot-version 4.0.9] [--camunda-version 8.9.29] [--java-version 17] [--greenmail-version 2.1.16]
         [--httpclient5-version 5.6.5 --httpcore5-version 5.4.4]
Exit codes: 0 ok | 2 bad input | 3 nothing to generate
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATES = os.path.normpath(os.path.join(HERE, "..", "assets", "templates"))
STATIC = ("InboundEmail", "EmailParser", "ReplySender", "EmailService", "ImapPoller", "EmailListenerProperties")


def activity_provider(extract, pkg, used):
    """Converted activity logic (tools/activity_java.py) from an integration-extract.json with activity_logic; None when not asked for."""
    if not extract:
        return None
    here = [HERE, os.environ.get("PEGA_TOOLS"), os.path.join(HERE, "..", "..", "..", "..", "tools"), os.path.join(HERE, "..", "tools")]
    tools = next((os.path.normpath(t) for t in here if t and os.path.exists(os.path.join(t, "activity_java.py"))), None)
    if not tools:
        raise SystemExit("error: --activities needs tools/activity_java.py (set PEGA_TOOLS to the tools folder)")
    sys.path.insert(0, tools)
    import activity_java
    return activity_java.Provider(extract, pkg, used)


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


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


def process_id(svc):
    return "PegaEmail_%s_%s_%s" % (ident(svc["package"]), ident(svc["class"]), ident(svc["method"]))


def reply_rules(svc):
    """Response conditions that can send a reply, in order, with the key of their text in application.yml."""
    return [(r, r["condition_key"] if r["kind"] == "when" else "default") for r in svc["responses"]
            if r["kind"] in ("when", "default") and r["message_type"] != "none"]


def mapping_java(svc, pkg):
    hdr = "".join('        HEADERS.add(new String[] {%s, %s});\n' % (jstr(h["source"]), jstr(h["variable"])) for h in svc["request"]["headers"])
    params = "".join("        ACTIVITY_PARAMS.put(%s, %s);\n" % (jstr(k), jstr(v)) for k, v in svc["activity_params"].items())
    rules = []
    fetch = ["replySubject", "replyBody"]
    for r in svc["responses"]:
        if r["kind"] in ("when", "default"):
            key = r["condition_key"] if r["kind"] == "when" else "default"
            rules.append("new ResponseRule(%s, %s, %s, %s)" % (jstr(r["kind"]), jstr(key), jstr(r["variable"]) if r["variable"] else "null",
                                                                "true" if r["message_type"] != "none" else "false"))
            if r["variable"]:
                fetch.insert(0, r["variable"])
    err = next((r for r in svc["responses"] if r["kind"] == "service_error"), None)
    err_src = ("new ResponseRule(\"service_error\", \"service_error\", null, %s)" % ("true" if err["message_type"] != "none" else "false")) if err else "null"
    body_var = (svc["request"]["body"] or {}).get("variable") or "body"
    return '''package %s.mail;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Generated from the Service-Email rule %s: do not edit, regenerate from the spec. */
final class EmailMapping {
    private EmailMapping() { }

    static final String PROCESS_ID = %s;
    /** Request tab, message header rows: {field of the received mail, process variable}. */
    static final List<String[]> HEADERS = new ArrayList<>();
    /** Request tab, message data row: the variable that receives the body. */
    static final String BODY_VARIABLE = %s;
    /** Constant parameters of the service activity (Service tab). */
    static final Map<String, Object> ACTIVITY_PARAMS = new LinkedHashMap<>();
    /** The result variables that are read after the process: the when-rule booleans and the reply text. */
    static final List<String> FETCH = List.of(%s);
    /** Response tab conditions in their stored order; the first that holds decides the reply. */
    static final List<ResponseRule> RESPONSES = List.of(%s);

    static {
%s%s    }

    record ResponseRule(String kind, String key, String variable, boolean sendsMessage) { }

    /** The service-error response condition (sent when the process could not run), or null when the rule has none. */
    static ResponseRule errorResponse() {
        return %s;
    }
}
''' % (pkg, svc["name"], jstr(process_id(svc)), jstr(body_var), ", ".join(jstr(f) for f in dict.fromkeys(fetch)), ", ".join(rules),
       hdr, params, err_src)


def workers_java(svc, pkg, cls):
    reads = sorted({h["variable"] for h in svc["request"]["headers"]} | {(svc["request"]["body"] or {}).get("variable") or "body"}
                   | set(svc["activity_params"]))
    gives = sorted({r["variable"] for r in svc["responses"] if r["kind"] == "when" and r["variable"]} | {"replySubject", "replyBody"})
    return '''package %s.worker;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.annotation.VariablesAsType;
import java.util.Map;
import org.springframework.stereotype.Component;

/** The Pega service activity of %s as a Camunda job worker: the part of the migration that is written by hand. */
@Component
public class %s {
    /**
     * Pega activity %s (class %s). Input variables: %s, attachments.
     * Return: %s (the when rules of the Response tab are decided here), and the text of the reply
     * if it is not configured in application.yml. An exception fails the job.
     */
    @JobWorker(type = "pega.activity.%s")
    public Map<String, Object> run(@VariablesAsType Map<String, Object> variables) {
        throw new UnsupportedOperationException("Pega activity %s is not migrated yet: implement it in %s");
    }
}
''' % (pkg, svc["name"], cls, svc["activity"], svc["activity_class"], ", ".join(reads), ", ".join(gives), ident(svc["activity"]),
       svc["activity"], cls)


def yml(svc):
    L, A = svc["listener"] or {}, svc["account"] or {}
    rec, snd = A.get("receive") or {}, A.get("send") or {}
    resp = []
    for r, key in reply_rules(svc):
        resp.append('      %s:\n        subject: ""   # Pega HTML Stream rule %s\n        body: ""      # Pega HTML Stream rule %s\n        html: false' % (
            key, (r["subject_source"] or {}).get("key") or "-", (r["body_source"] or {}).get("key") or "-"))
    return render("application.yml.tmpl", PROCESS_TIMEOUT=L.get("max_processing_seconds") or 300, LISTENER_NAME=L.get("name") or "(none in the archive)",
                  ACCOUNT_NAME=A.get("name") or "(none in the archive)", ENABLED="false" if L.get("blocked") else "true",
                  HOST=rec.get("host") or "localhost", PORT=rec.get("port") or "993",
                  SSL="false" if str(rec.get("ssl")).lower() == "false" else "true",
                  SSL_PROTOCOLS=("    ssl-protocols: %s\n" % L["ssl_protocol"]) if L.get("ssl_protocol") else "",
                  USERNAME=rec.get("user") or A.get("address") or "", FOLDER=L.get("folder") or "INBOX", LATENCY=L.get("latency_seconds") or 60,
                  MAX_MESSAGES=L.get("max_messages") or 100, MAX_PROCESSING=L.get("max_processing_seconds") or 300, THREADS=L.get("threads") or 1,
                  POST_PROCESS="SEEN" if L.get("keep_messages") else "DELETE", ADDRESS=A.get("address") or "",
                  RESPONSES="\n".join(resp) if resp else "      {}", SMTP_HOST=snd.get("host") or "localhost", SMTP_PORT=snd.get("port") or "587",
                  SMTP_USER=snd.get("user") or A.get("address") or "")


def test_java(svc, pkg):
    rules = reply_rules(svc)
    first_when = next(((r, k) for r, k in rules if r["kind"] == "when"), None)
    rj = '"%s", new EmailListenerProperties.Response("Re: received", "Thank you, we received your message.", false)' % first_when[1] if first_when else ""
    success = '"%s", true' % first_when[0]["variable"] if first_when else ""
    va = []
    expect = {"to": '"inbox@example.test"', "from": '"customer@example.test"', "subject": '"Payment question"'}
    for h in svc["request"]["headers"]:
        if h["source"] in expect:
            va.append("        assertThat(vars.getValue().get(%s)).isEqualTo(%s);" % (jstr(h["variable"]), expect[h["source"]]))
        elif h["source"] == "date":
            va.append("        assertThat(vars.getValue()).containsKey(%s);" % jstr(h["variable"]))
    body_var = (svc["request"]["body"] or {}).get("variable") or "body"
    va.append("        assertThat((String) vars.getValue().get(%s)).contains(\"Please check payment 42\");" % jstr(body_var))
    for k, v in svc["activity_params"].items():
        va.append("        assertThat(vars.getValue()).containsEntry(%s, %s);" % (jstr(k), jstr(v)))
    if first_when:
        ra = ('        MimeMessage reply = Arrays.stream(greenMail.getReceivedMessages()).filter(x -> "Re: received".equals(subject(x))).findFirst().orElseThrow();\n'
              '        assertThat(reply.getAllRecipients()[0].toString()).isEqualTo("customer@example.test");\n'
              '        assertThat(GreenMailUtil.getBody(reply)).contains("Thank you");\n'
              '        assertThat(reply.getHeader("In-Reply-To", null)).isNotNull();\n'
              '        assertThat(reply.getHeader("Auto-Submitted", null)).isNotNull();')
    else:
        ra = "        assertThat(greenMail.getReceivedMessages()).isEmpty();  // the rule has no response condition that replies"
    t = render("ImapPollerTest.java.tmpl", PKG=pkg, RESPONSES_JAVA=rj, SUCCESS_RESULT=success, VARIABLE_ASSERTIONS="\n".join(va), REPLY_ASSERTIONS=ra)
    return t.replace("    static List<String> subjects(", '''    static String subject(MimeMessage m) {
        try {
            return m.getSubject();
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static List<String> subjects(''', 1)


def real_worker(svc, pkg, prov):
    """Worker that runs the converted activity: the mapped header / body values are on the clipboard, the when rules are decided by hooks."""
    req = svc["request"]
    in_b = sorted({(h["variable"], h["map_to_key"]) for h in req["headers"] if h.get("variable") and h.get("map_to_key")} |
                  ({((req["body"] or {}).get("variable") or "body", req["body"]["map_to_key"])} if req["body"] and req["body"].get("map_to_key") else set()))
    whens = sorted({(r["variable"], r["condition_key"]) for r in svc["responses"] if r["kind"] == "when" and r.get("variable") and r.get("condition_key")})
    consts = {k: v for k, v in svc["activity_params"].items() if isinstance(v, str)}
    m = prov.method(svc["activity"], svc["activity_class"], in_b, [], consts, whens, "run",
                    "Pega activity %s (class %s), converted: see activity-conversion.json for the steps that need a hook or are not converted. "
                    "Returns the boolean of each When rule that has a registered when hook; the reply text comes from application.yml "
                    "(pega.email.responses) or is returned as replySubject / replyBody." % (svc["activity"], svc["activity_class"]))
    return prov.worker_class("EmailWorkers", "The Pega service activity of %s as a Camunda job worker (converted activity logic)." % svc["name"], [m])


def generate(svc, root, a):
    pkg = a.java_package
    prov = activity_provider(a.activities, pkg, [(svc["activity"], svc["activity_class"])])
    base = "src/main/java/" + pkg.replace(".", "/")
    cls = "EmailWorkers"
    write(root, "pom.xml", render("pom.xml.tmpl", BOOT_VERSION=a.boot_version, GROUP_ID=a.group_id, ARTIFACT_ID=os.path.basename(root) if a.multi else a.artifact_id,
                                  JAVA_VERSION=a.java_version, CAMUNDA_VERSION=a.camunda_version, GREENMAIL_VERSION=a.greenmail_version,
                                  HTTPCLIENT5_VERSION=a.httpclient5_version, HTTPCORE5_VERSION=a.httpcore5_version))
    write(root, "src/main/resources/application.yml", yml(svc))
    write(root, base + "/Application.java", render("Application.java.tmpl", PKG=pkg))
    for n in ("ProcessInvoker", "CamundaProcessInvoker", "ProcessInvocationException"):
        write(root, "%s/camunda/%s.java" % (base, n), render(n + ".java.tmpl", PKG=pkg))
    for n in STATIC:
        write(root, "%s/mail/%s.java" % (base, n), render(n + ".java.tmpl", PKG=pkg))
    write(root, base + "/mail/EmailMapping.java", mapping_java(svc, pkg))
    use_real = bool(prov and prov.has(svc["activity"], svc["activity_class"]))
    write(root, "%s/worker/%s.java" % (base, cls), real_worker(svc, pkg, prov) if use_real else workers_java(svc, pkg, cls))
    if use_real:
        prov.write(write, root, base)
    write(root, "src/main/resources/bpmn/%s.bpmn" % process_id(svc), render(
        "process.bpmn.tmpl", PROCESS_ID=process_id(svc), NAME="Email service " + svc["name"], ACTIVITY=svc["activity"] or "activity",
        ACTIVITY_CLASS=svc["activity_class"] or "", ACTIVITY_IDENT=ident(svc["activity"] or "activity"), METHOD="mail",
        ENDPOINT="mailbox " + ((svc["listener"] or {}).get("folder") or "INBOX")))
    write(root, "src/test/java/%s/mail/ImapPollerTest.java" % pkg.replace(".", "/"), test_java(svc, pkg))
    todo = list(svc["unresolved"]) + (prov.readme_lines() if prov else [])
    readme = ("# %s\n\nGenerated by pega-service-email-to-springboot from `%s`. Spring Boot %s, Camunda %s, Java %s.\n\n"
              "Mailbox: %s (IMAP), folder %s, every %s s, replies through SMTP %s. Process `%s`, job type `pega.activity.%s`.\n\n"
              "## To do (not in the archive)\n\n%s\n\n## Notes\n\n%s\n\n## Run\n\n1. Camunda 8.9 at `CAMUNDA_REST_ADDRESS` (default http://localhost:8080).\n"
              "2. Set `PEGA_EMAIL_PASSWORD` and `PEGA_SMTP_PASSWORD` (never put them in application.yml); other settings: `PEGA_EMAIL_*`, `PEGA_SMTP_*`.\n"
              "3. Implement the `@JobWorker` in `worker/` and the reply text in `application.yml` (`pega.email.responses`).\n4. `mvn verify`, `mvn spring-boot:run`.\n" % (
                  a.artifact_id, os.path.basename(a.spec), a.boot_version, a.camunda_version, a.java_version,
                  ((svc["account"] or {}).get("receive") or {}).get("host") or "(not in the archive)", (svc["listener"] or {}).get("folder") or "INBOX",
                  (svc["listener"] or {}).get("latency_seconds") or 60, ((svc["account"] or {}).get("send") or {}).get("host") or "(not in the archive)",
                  process_id(svc), ident(svc["activity"] or "activity"), "\n".join("- " + u for u in todo) or "- nothing",
                  "\n".join("- " + n for n in svc["notes"]) or "- none"))
    write(root, "README.md", readme)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--java-package", default="com.example.pega")
    ap.add_argument("--group-id", default="com.example.pega")
    ap.add_argument("--artifact-id", default="pega-service-email")
    ap.add_argument("--boot-version", default="4.0.9")
    ap.add_argument("--camunda-version", default="8.9.29")
    ap.add_argument("--java-version", default="17")
    ap.add_argument("--greenmail-version", default="2.1.16")
    ap.add_argument("--httpclient5-version", default="5.6.5")
    ap.add_argument("--httpcore5-version", default="5.4.4")
    ap.add_argument("--service")
    ap.add_argument("--activities", help="integration-extract.json with activity_logic: the Pega activity becomes the job worker")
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
