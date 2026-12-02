#!/usr/bin/env python3
"""Draft Camunda groups, roles and authorizations from Pega access groups and roles.

Input JSON (file or '-'), built from the RAP inventory plus what a human read
off the Pega rule forms:
{
  "accessGroups": [{"name": "DEMOAPP:USERS", "roles": ["DEMOAPP:USER4"], "workGroups": ["MAKERWORK"]}],
  "roles": [{"name": "DEMOAPP:USER4", "kind": "worker"}]      // kind optional: worker|admin|api|readonly
}
If "kind" is omitted it is guessed from the role name (ADMIN/SYSADM/SECURITY -> admin,
API -> api, READ/VIEW -> readonly, else worker). The guess is reported in "assumptions".

Output (JSON): groups, roles, authorization entries and review warnings. This is a
NEUTRAL draft, not a deployable file: translate it with the authorization service API /
mechanism (names of resource types and permissions follow the
Camunda 7.21 authorization service).

Usage:
  access_to_authorizations.py ACCESS.json

Exit codes: 0 ok | 2 bad arguments or invalid input
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

KIND = {
    "worker": [("PROCESS_DEFINITION", "<process-key>", ["READ", "READ_INSTANCE", "CREATE_INSTANCE"], ""),
               ("TASK", "*", ["READ", "UPDATE", "TASK_WORK"], ""),
               ("APPLICATION", "tasklist", ["ACCESS"], "")],
    "readonly": [("PROCESS_DEFINITION", "<process-key>", ["READ", "READ_INSTANCE"], ""),
                 ("TASK", "*", ["READ"], ""), ("APPLICATION", "tasklist", ["ACCESS"], "")],
    "admin": [("*", "*", ["ALL"], "Use the built-in camunda-admin group.")],
    "api": [("PROCESS_DEFINITION", "<process-key>", ["CREATE_INSTANCE"], "Technical user for the REST API.")],
}


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(2)


def guess_kind(name):
    n = name.upper()
    if re.search(r"ADMIN|SYSADM|SECURITY|MANAGER|AUTHOR", n):
        return "admin"
    if "API" in n:
        return "api"
    if re.search(r"READ|VIEW|AUDIT", n):
        return "readonly"
    return "worker"


def slug(name):
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def build(data):
    if not isinstance(data, dict) or "accessGroups" not in data:
        fail("input must be an object with 'accessGroups' (list). See --help for the shape.")
    table = KIND
    kinds, assumptions, warnings = {}, [], []
    for r in data.get("roles", []):
        if "name" not in r:
            fail("every role needs 'name'")
        k = r.get("kind")
        if k and k not in table:
            fail(f"role '{r['name']}' kind must be one of {sorted(table)}. Received: {k}")
        if not k:
            k = guess_kind(r["name"])
            assumptions.append(f"Role {r['name']}: kind guessed as '{k}' from its name; confirm against its Access Role Obj grants.")
        kinds[r["name"]] = k
    groups, roles, auths = [], {}, []
    for g in data["accessGroups"]:
        if "name" not in g:
            fail("every accessGroup needs 'name'")
        gid = slug(g["name"])
        groups.append({"id": gid, "pega": g["name"], "workGroups_to_candidate_groups": g.get("workGroups", [])})
        if g.get("rolesNote"):
            assumptions.append("Access group %s: %s." % (g["name"], g["rolesNote"]))
        if g.get("managedRole"):
            assumptions.append("Access group %s: role %s is managed from App Studio; check whether it is maintained there "
                               "rather than in the rule." % (g["name"], g["managedRole"]))
        for rn in g.get("roles", []):
            k = kinds.get(rn)
            if k is None:
                k = guess_kind(rn)
                assumptions.append(f"Role {rn} (referenced by {g['name']}) not listed in 'roles': kind guessed as '{k}'.")
                kinds[rn] = k
            rid = slug(rn)
            roles[rid] = {"id": rid, "pega": rn, "kind": k}
            for res, rid_res, perms, note in table[k]:
                auths.append({"owner": {"type": "GROUP", "id": rid},
                              "resourceType": res, "resourceId": rid_res, "permissions": perms,
                              "note": note})
    warnings += [
        "Pega Rule-Access-Deny-Obj and 'stop access checking' must be re-expressed as revoke authorizations or by omitting grants.",
        "Replace <process-id>/<process-key> placeholders with real definition ids; '*' grants are broad: narrow them.",
        "Never migrate Pega passwords. Users come from the identity provider (OIDC) or are created fresh.",
        "Pega class-level access levels (read/open/modify/delete by class and instance) have no direct equivalent: only process, task and component authorizations exist. Row-level rules need worker/UI checks.",
    ]
    warnings.append("Camunda 7: authorizations are off by default (authorizationEnabled=false).")
    return {"target": "c7", "groups": groups, "roles": list(roles.values()), "authorizations": auths,
            "assumptions": assumptions, "warnings": warnings}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="access JSON file, or '-' for stdin")
    args = ap.parse_args(argv)
    try:
        raw = sys.stdin.read() if args.input == "-" else open(args.input, encoding="utf-8").read()
        data = json.loads(raw)
    except (OSError, ValueError) as e:
        fail(f"cannot read input: {e}")
    print(json.dumps(build(data), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
