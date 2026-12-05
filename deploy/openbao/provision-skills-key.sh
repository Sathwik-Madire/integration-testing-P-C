#!/bin/sh
# Creates or rotates the desktop skills key in the central OpenBao (docs/desktop-skills-key-release.md, sections 4 and 12).
#
#   ./provision-skills-key.sh init     first time only: a DEVELOPER (or an admin) creates orkest-ai/data/desktop-skills with key id 1.
#                                      Refuses if the secret already exists. The policy lets a developer create it once and never change it.
#   ./provision-skills-key.sh rotate   ADMIN only: adds key-<n+1> and moves `current` to it. Old keys stay, so already shipped installers keep working
#                                      until you retire them (README, "Rotating the desktop skills key").
#   ./provision-skills-key.sh status   prints the current key id and the ids present. Never a key.
#
# Needs the bao command line, BAO_ADDR, BAO_CACERT, and a client token of the person doing it in BAO_TOKEN (log in with their Keycloak token first:
#   bao login -method=jwt role=orkest-admin jwt="$(cat token-file)"  and export BAO_TOKEN from the login result; never type it into the command line).
# The key is 32 random bytes from openssl, base64. It goes into the store through standard input: it is never an argument, never printed, never a file.
# To build a release with the key, the release job reads it with `bao kv get -field=key-<id> orkest-ai/desktop-skills` into a temporary file and deletes it.
set -eu

SECRET="orkest-ai/desktop-skills"      # the mount is orkest-ai, the secret name is skills-key.ts SKILLS_KEY_SECRET (desktop-skills)
KV_PATH="desktop-skills"
MOUNT="orkest-ai"

need() { command -v "$1" >/dev/null 2>&1 || { echo "$1 is needed." >&2; exit 1; }; }
need bao
need openssl
[ -n "${BAO_TOKEN:-}" ] || { echo "Set BAO_TOKEN to your own client token first (see the top of this script)." >&2; exit 1; }

new_key() { openssl rand -base64 32 | tr -d '\n'; }

exists() { bao kv metadata get -mount="$MOUNT" "$KV_PATH" >/dev/null 2>&1; }

current_id() { bao kv get -mount="$MOUNT" -field=current "$KV_PATH"; }

case "${1:-}" in
  init)
    if exists; then echo "$SECRET already exists. Only an admin can change it: use rotate." >&2; exit 1; fi
    # `create` succeeds only while the secret does not exist (cas=0), which is all a developer's policy allows.
    printf '{"options":{"cas":0},"data":{"current":"1","key-1":"%s"}}' "$(new_key)" | bao write "$MOUNT/data/$KV_PATH" - >/dev/null
    echo "Created $SECRET with key id 1. Nobody except an admin can change it now."
    ;;
  rotate)
    exists || { echo "$SECRET does not exist: run init first." >&2; exit 1; }
    now="$(current_id)"
    case "$now" in *[!0-9]*|"") echo "The current key id ($now) is not a number: rotate by hand (README)." >&2; exit 1 ;; esac
    next=$((now + 1))
    # patch adds the new key and moves `current` in one write and keeps the old keys. It needs the admin policy (patch capability).
    printf '{"data":{"current":"%s","key-%s":"%s"}}' "$next" "$next" "$(new_key)" | bao kv patch -mount="$MOUNT" "$KV_PATH" - >/dev/null
    echo "Rotated: current key id is now $next (key-$now is kept for installers that still use it)."
    echo "Next: build the release with key id $next, ship it, and retire key-$now when no installer uses it (README)."
    ;;
  status)
    exists || { echo "$SECRET does not exist yet."; exit 0; }
    echo "current key id: $(current_id)"
    echo "fields present: $(bao kv get -mount="$MOUNT" -format=json "$KV_PATH" | tr ',' '\n' | grep -o '"key-[0-9a-z-]*"' | tr -d '"' | tr '\n' ' ')"
    ;;
  *)
    echo "Usage: $0 init | rotate | status" >&2; exit 2 ;;
esac
