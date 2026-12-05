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
NEUTRAL draft, not a deployable file: translate it with the Identity API / Identity-as-code
mechanism of your target version (names of resource types and permissions follow the
Camunda 8.8 authorization documentation and Camunda 7.21 authorization service).

Usage:
  access_to_authorizations.py ACCESS.json [--target c8|c7]

Exit codes: 0 ok | 2 bad arguments or invalid input
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

C8_KIND = {
    "worker": [("COMPONENT", "*", ["ACCESS"], "operate/tasklist access: confirm resource ids (operate, tasklist) in your version"),
               ("PROCESS_DEFINITION", "<process-id>", ["READ_PROCESS_DEFINITION", "READ_PROCESS_INSTANCE", "CREATE_PROCESS_INSTANCE"], ""),
               ("USER_TASK", "*", ["READ", "UPDATE", "COMPLETE"], "")],
    "readonly": [("COMPONENT", "*", ["ACCESS"], ""),
                 ("PROCESS_DEFINITION", "<process-id>", ["READ_PROCESS_DEFINITION", "READ_PROCESS_INSTANCE"], ""),
                 ("USER_TASK", "*", ["READ"], "")],
    "admin": [("*", "*", ["*"], "Pega admin roles map to the built-in admin role. Prefer assigning the built-in role over cloning broad grants.")],
    "api": [("PROCESS_DEFINITION", "<process-id>", ["CREATE_PROCESS_INSTANCE"], "Technical client: client-credentials, no UI access."),
            ("MESSAGE", "*", ["CREATE"], "Only if the caller publishes messages.")],
}
C7_KIND = {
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


def build(data, target):
    if not isinstance(data, dict) or "accessGroups" not in data:
        fail("input must be an object with 'accessGroups' (list). See --help for the shape.")
    table = C8_KIND if target == "c8" else C7_KIND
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
                auths.append({"owner": {"type": "ROLE" if target == "c8" else "GROUP", "id": rid},
                              "resourceType": res, "resourceId": rid_res, "permissions": perms,
                              "note": note})
        if target == "c8" and g.get("roles"):
            auths.append({"owner": {"type": "GROUP", "id": gid}, "note": "Assign these roles to the group (group-role membership), not per user."})
    warnings += [
        "Camunda has no deny rules (C8). Pega Rule-Access-Deny-Obj and 'stop access checking' must be re-expressed by omitting grants.",
        "Replace <process-id>/<process-key> placeholders with real definition ids; '*' grants are broad: narrow them.",
        "Never migrate Pega passwords. Users come from the identity provider (OIDC) or are created fresh.",
        "Pega class-level access levels (read/open/modify/delete by class and instance) have no direct equivalent: only process, task and component authorizations exist. Row-level rules need worker/UI checks.",
    ]
    if target == "c8":
        warnings.append("Self-Managed: authorizations only apply when enabled (camunda.security.authorizations.enabled=true). "
                        "With OIDC, prefer mapping rules from IdP claims to groups/roles.")
    else:
        warnings.append("Camunda 7: authorizations are off by default (authorizationEnabled=false).")
    return {"target": target, "groups": groups, "roles": list(roles.values()), "authorizations": auths,
            "assumptions": assumptions, "warnings": warnings}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="access JSON file, or '-' for stdin")
    ap.add_argument("--target", choices=["c8", "c7"], default="c8")
    args = ap.parse_args(argv)
    try:
        raw = sys.stdin.read() if args.input == "-" else open(args.input, encoding="utf-8").read()
        data = json.loads(raw)
    except (OSError, ValueError) as e:
        fail(f"cannot read input: {e}")
    print(json.dumps(build(data, args.target), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
