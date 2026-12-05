"""connector_map_generic.py - map a Pega connector to ANY connector chosen by connector_match.py.

Used when connector_match finds a connector (official or Marketplace) that has no hand-written mapper (map_rest, map_soap,
map_sql ...), and for the custom-connector case (nothing matches). It follows the decision the matcher recorded:

  covered input   the Pega field's value is copied if the rule (or a record it links to) holds one, else reported
  secret input    written as {{secrets.<KIND>_<NAME>_<INPUT>}}; the value is never read
  runtime input   left for the process to supply (a process variable)
  missing input   no Pega field supplies it: reported

A Marketplace connector has no element template here, so its task is a placeholder job type that must be replaced by the
job type in the listing's template; nothing is guessed. Standard library only.
"""
from connector_map_common import ident, secret, secret_name, short_name


def _decision(it, d):
    it["match_decision"] = {k: d[k] for k in ("verdict", "identity", "fields", "reasons", "other_candidates", "pega_doc",
                                              "pega_note") if k in d}


def map_generic(ctx, c, d, kind, match, supplied):
    cand = d["_cand"]
    market = cand["source"] == "marketplace"
    it, t = ctx.new_item(ctx.pega_ref(c), None if market else cand["key"], match, short_name(c), short_name(c))
    if market or not it["camunda"]:
        it["camunda"] = {"connector": cand["key"], "name": cand["name"], "template_id": cand["template_id"],
                         "template_version": None, "job_type": None, "source": cand["url"], "marketplace": cand["source"] == "marketplace"}
        t.job_type = "TODO.set-job-type-from-the-template-of-" + ident(cand["name"])
        ctx.unresolved(it, t, "download the connector's element template from %s and use its job type and inputs (it is not in "
                              "the camunda/connectors repository)" % cand["url"])
    f = d["fields"]
    for x in f["covered"]:
        got = supplied.get(x["pega_field"])
        if got and not market:
            t.inp(x["binding"], got["value"])
            ctx.field(it, got["where"], got["value"], x["binding"], got["value"], "copied")
        elif got:
            ctx.field(it, got["where"], got["value"], x["input"], got["value"], "copy into the connector's '%s' input" % x["input"])
        else:
            ctx.unresolved(it, t, "'%s' (Pega field '%s'): the exported rule holds no value for it; read it from the Pega rule form%s"
                           % (x["input"], x["pega_field"], " or its linked record" if d.get("pega_note") else ""))
    for x in f["secret"]:
        name = secret_name(kind, short_name(c), x["input"])
        if not market:
            t.inp(x["binding"], secret(kind, short_name(c), x["input"]))
        it["secrets"].append(name)
    for x in f["missing"]:
        ctx.unresolved(it, t, "required input '%s' has no Pega counterpart: decide its value" % x["input"])
    if f["runtime"]:
        it["notes"].append("Set from process variables at run time: " + ", ".join(x["input"] for x in f["runtime"]))
    for r in d["reasons"]:
        if r.startswith(("difference", "the connector's inputs", "Marketplace")):
            it["notes"].append(r)
    _decision(it, d)
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
    return it


def map_custom(ctx, c, d, kind):
    """No connector matches: a job-worker task plus the specification of the custom connector to build."""
    it, t = ctx.new_item(ctx.pega_ref(c), None, "no_ootb", short_name(c), short_name(c))
    t.job_type = "pega.%s.%s" % (kind.lower(), ident(short_name(c)))
    spec = d["custom_connector"]
    it["job_worker_type"] = t.job_type
    it["custom_connector_recommended"] = spec
    it["alternatives"] = d["alternatives"]
    it["notes"].append("No one-to-one Camunda connector for Connect-%s. %s Build a custom connector (%s) or a job worker "
                       "for job type %s." % (kind, spec["why"] + ".", spec["build_with"], t.job_type))
    if spec["pega_note"]:
        it["notes"].append(spec["pega_note"])
    t.comments.append("No Camunda connector matches Connect-%s: implement job type %s (custom connector or job worker)."
                      % (kind, t.job_type))
    it["complete"] = False
    it["unresolved"].append("build a custom connector or job worker for %r" % t.job_type)
    if c["summary"].get("url"):
        ctx.field(it, "endpoint", c["summary"]["url"], "(worker configuration)", None, "move to worker configuration")
    _decision(it, d)
    it["invoked_by"] = ctx.invoked_by(c)
    ctx.finish(it, t)
    return it
