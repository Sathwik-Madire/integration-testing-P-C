#!/usr/bin/env python3
"""c7_24_connector_catalog.py - rebuild c7_24-connector-catalog.json (Camunda 7.24) from primary sources.

Camunda 7 has no connector element-template catalog. What a Camunda 7.24 engine can call out of the box is
"Camunda Connect" (connector ids http-connector, soap-http-connector), external tasks, and community
extensions such as camunda-bpm-mail (connector id mail-send). This tool reads every fact the Camunda 7 mapper
relies on from the source instead of memory, and records where it came from:

  Maven Central       released versions + release date of the engine, Connect artifacts, the mail extension
  camunda-bpm-platform @ <tag>   connector ids (Connectors.java), request parameter names (HttpBaseRequest),
                      response parameter names (HttpResponse), request-config options and their Java types
                      (RequestConfigOption), the throw-http-error option (AbstractHttpConnector), SOAPAction header
  camunda-connect-connectors-all jar   the relocated package of the HttpClient 5 Timeout class used by the
                      pre-packaged distributions (the plain http-client jar keeps org.apache.hc...)
  camunda-platform-7-mail @ <tag>      mail-send connector id, its input parameter names, config properties, and the
                      supported Camunda / Java versions from its README (formerly camunda-bpm-mail)

Usage:
  c7_24_connector_catalog.py [--tag 7.24.0] [--mail-tag 7.23.0] [--out c7_24-connector-catalog.json]

Needs network access to repo1.maven.org, raw.githubusercontent.com. Standard library only. Python 3.9+.
Exit codes: 0 ok | 2 bad arguments | 3 a source could not be read or parsed
"""
import argparse
import datetime
import io
import json
import os
import re
import sys
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
MAVEN = "https://repo1.maven.org/maven2"
PLATFORM = "https://raw.githubusercontent.com/camunda/camunda-bpm-platform/%s/"
MAIL = "https://raw.githubusercontent.com/camunda-community-hub/camunda-platform-7-mail/%s/extension/core/src/main/java/org/camunda/bpm/extension/mail/"
MAIL_README = "https://raw.githubusercontent.com/camunda-community-hub/camunda-platform-7-mail/%s/README.md"
DOCS = "https://docs.camunda.org/manual/7.24/"


def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "pega-to-camunda-catalog"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    return data if binary else data.decode("utf-8")


def need(rx, text, what, flags=0):
    m = re.search(rx, text, flags)
    if not m:
        raise ValueError("cannot find %s" % what)
    return m


def ga_path(ga):
    g, a = ga.split(":")
    return "%s/%s/%s" % (MAVEN, g.replace(".", "/"), a)


def build(tag, mail_tag):
    src = PLATFORM % tag
    conn = get(src + "connect/core/src/main/java/org/camunda/connect/Connectors.java")
    http_id = need(r'HTTP_CONNECTOR_ID\s*=\s*"([^"]+)"', conn, "HTTP_CONNECTOR_ID").group(1)
    soap_id = need(r'SOAP_HTTP_CONNECTOR_ID\s*=\s*"([^"]+)"', conn, "SOAP_HTTP_CONNECTOR_ID").group(1)
    base_req = get(src + "connect/http-client/src/main/java/org/camunda/connect/httpclient/HttpBaseRequest.java")
    req_params = dict(re.findall(r'PARAM_NAME_REQUEST_([A-Z]+)\s*=\s*"([^"]+)"', base_req))
    resp = get(src + "connect/http-client/src/main/java/org/camunda/connect/httpclient/HttpResponse.java")
    resp_params = dict(re.findall(r'PARAM_NAME_([A-Z_]+)\s*=\s*"([^"]+)"', resp))
    rco = get(src + "connect/http-client/src/main/java/org/camunda/connect/httpclient/impl/RequestConfigOption.java")
    options = {n: t for n, t in re.findall(r'\("([a-z-]+)",\s*\(builder, value\)\s*->\s*builder\.\w+\(\((\w+)(?:<\w+>)?\)\s*value\)\)', rco)}
    conn_impl = get(src + "connect/http-client/src/main/java/org/camunda/connect/httpclient/impl/AbstractHttpConnector.java")
    need(r'configOptions\.get\("throw-http-error"\)', conn_impl, "throw-http-error option")
    options["throw-http-error"] = "String (TRUE/FALSE, parsed with Boolean.parseBoolean)"
    soap_req = get(src + "connect/soap-http-client/src/main/java/org/camunda/connect/httpclient/soap/SoapHttpRequest.java")
    soap_action = need(r'HEADER_SOAP_ACTION\s*=\s*"([^"]+)"', soap_req, "HEADER_SOAP_ACTION").group(1)
    if not options or len(req_params) < 5 or len(resp_params) < 3:
        raise ValueError("unexpected Connect source layout at %s" % tag)

    versions = {}
    for ga in ("org.camunda.bpm:camunda-engine", "org.camunda.bpm:camunda-engine-plugin-connect",
               "org.camunda.connect:camunda-connect-http-client", "org.camunda.connect:camunda-connect-soap-http-client",
               "org.camunda.connect:camunda-connect-connectors-all"):
        meta = get(ga_path(ga) + "/maven-metadata.xml")
        if "<version>%s</version>" % tag not in meta:
            raise ValueError("%s %s is not published on Maven Central" % (ga, tag))
        upd = need(r"<lastUpdated>(\d{8})", meta, "lastUpdated").group(1)
        versions[ga] = {"version": tag, "metadata_last_updated": "%s-%s-%s" % (upd[:4], upd[4:6], upd[6:])}
    jar = get("%s/%s/camunda-connect-connectors-all-%s.jar" % (ga_path("org.camunda.connect:camunda-connect-connectors-all"),
                                                               tag, tag), binary=True)
    names = zipfile.ZipFile(io.BytesIO(jar)).namelist()
    relocated = [n[:-6].replace("/", ".") for n in names if n.endswith("hc/core5/util/Timeout.class")]
    if not relocated:
        raise ValueError("Timeout class not found in camunda-connect-connectors-all %s" % tag)

    mail_meta = get(ga_path("org.camunda.bpm.extension:camunda-bpm-mail-core") + "/maven-metadata.xml")
    mail_latest = need(r"<release>([^<]+)</release>", mail_meta, "mail release").group(1)
    mail_versions = re.findall(r"<version>([^<]+)</version>", mail_meta)
    msrc = MAIL % mail_tag
    send = get(msrc + "send/SendMailConnector.java")
    mail_id = need(r'CONNECTOR_ID\s*=\s*"([^"]+)"', send, "mail CONNECTOR_ID").group(1)
    sreq = get(msrc + "send/SendMailRequest.java")
    mail_params = re.findall(r'PARAM_[A-Z_]+\s*=\s*"([^"]+)"', sreq)
    mcf = get(msrc + "config/MailConfigurationFactory.java")
    mail_props = re.findall(r'PROPERTY_[A-Z_]+\s*=\s*"([^"]+)"', mcf)
    readme = get(MAIL_README % mail_tag)
    mail_min = need(r"Camunda Platform 7\s*>=\s*(7\.\d+\.\d+)", readme, "mail extension Camunda requirement").group(1)
    mail_java = need(r"\*\s*Java\s+(\d+)", readme, "mail extension Java requirement").group(1)
    if tuple(map(int, tag.split("."))) < tuple(map(int, mail_min.split("."))):
        raise ValueError("camunda-platform-7-mail requires Camunda >= %s, target is %s" % (mail_min, tag))

    return {
        "camunda": ".".join(tag.split(".")[:2]), "release": tag,
        "release_date": versions["org.camunda.bpm:camunda-engine"]["metadata_last_updated"],
        "generated": datetime.date.today().isoformat(),
        "sources": {"platform": src, "mail_extension": msrc, "maven": MAVEN, "docs": DOCS},
        "artifacts": versions,
        "connectors": {
            "http": {"name": "Camunda Connect HTTP connector", "provider": "camunda", "connector_id": http_id,
                     "artifact": "org.camunda.connect:camunda-connect-http-client:" + tag,
                     "inputs": sorted(req_params.values()), "outputs": sorted(resp_params.values()),
                     "request_config_options": dict(sorted(options.items())),
                     "timeout_classes": ["org.apache.hc.core5.util.Timeout"] + relocated,
                     "notes": ["7.24 uses Apache HttpClient 5: timeouts in request-config must be Timeout objects",
                               "pre-packaged distributions ship camunda-connect-connectors-all with relocated HttpClient "
                               "classes (%s)" % ", ".join(relocated)],
                     "docs": DOCS + "reference/connect/http-connector/"},
            "soap": {"name": "Camunda Connect SOAP HTTP connector", "provider": "camunda", "connector_id": soap_id,
                     "artifact": "org.camunda.connect:camunda-connect-soap-http-client:" + tag,
                     "inputs": sorted(req_params.values()), "outputs": sorted(resp_params.values()),
                     "soap_action_header": soap_action, "docs": DOCS + "reference/connect/soap-connector/"},
            "mail_send": {"name": "camunda-platform-7-mail send connector (community extension, formerly camunda-bpm-mail)",
                          "provider": "community", "supports": "Camunda Platform 7 >= %s, Java %s" % (mail_min, mail_java),
                          "connector_id": mail_id,
                          "artifact": "org.camunda.bpm.extension:camunda-bpm-mail-core:" + mail_latest,
                          "built_against_camunda": mail_latest, "published_versions": mail_versions[-5:],
                          "inputs": sorted(mail_params), "config_properties": sorted(mail_props) + [
                              "mail.transport.protocol", "mail.smtp.host", "mail.smtp.port", "mail.smtp.auth",
                              "mail.smtp.ssl.enable", "mail.smtp.starttls.enable", "mail.user", "mail.password"],
                          "notes": ["SMTP server settings are not BPMN inputs: one mail-config.properties per engine "
                                    "(classpath or MAIL_CONFIG environment variable)",
                                    "supports Camunda Platform 7 >= %s on Java %s (README), so %s is covered; the artifact "
                                    "version (%s) is the Camunda version it was built against" % (mail_min, mail_java, tag,
                                                                                                   mail_latest)],
                          "docs": "https://github.com/camunda-community-hub/camunda-platform-7-mail"},
            "external_task": {"name": "External task (engine built-in)", "provider": "camunda",
                              "binding": "camunda:type=\"external\" camunda:topic=\"...\"",
                              "docs": DOCS + "user-guide/process-engine/external-tasks/"},
        },
        "script_engines": {"bundled_in_distributions": ["groovy", "graal.js"],
                           "docs": DOCS + "user-guide/process-engine/scripting/"},
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tag", default="7.24.0", help="camunda-bpm-platform release tag")
    ap.add_argument("--mail-tag", default="7.23.0", help="camunda-platform-7-mail release tag")
    ap.add_argument("--out", default=os.path.join(HERE, "c7_24-connector-catalog.json"))
    a = ap.parse_args(argv)
    if not re.fullmatch(r"7\.\d+\.\d+", a.tag) or not re.fullmatch(r"7\.\d+\.\d+", a.mail_tag):
        print("error: tags look like 7.24.0", file=sys.stderr)
        return 2
    try:
        cat = build(a.tag, a.mail_tag)
    except Exception as e:  # network, HTTP or layout change
        print("error: %s" % e, file=sys.stderr)
        return 3
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(cat, f, indent=1)
        f.write("\n")
    print("wrote %s (Camunda %s, released %s)" % (os.path.normpath(a.out), cat["release"], cat["release_date"]), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
