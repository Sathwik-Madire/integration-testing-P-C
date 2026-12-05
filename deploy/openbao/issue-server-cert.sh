#!/bin/sh
# Issues a server certificate for ANOTHER service (for example Keycloak) from the private certificate authority that make-tls.sh made.
# Usage:  CERT_ORG="<your organisation>" ./issue-server-cert.sh <service-name> <output-folder> <address-or-name> [more addresses or names ...]
# Example: CERT_ORG="Truviq Systems" ./issue-server-cert.sh keycloak ./keycloak-tls 203.0.113.10
# CERT_ORG must be the same organisation name given to make-tls.sh. Writes <output-folder>/server.pem, server.key and ca.pem.
# Needs ca-private/ca.key and tls/ca.pem next to this script. It never overwrites an existing key.
# The authority only vouches for the names it was created with: a name outside that list makes this script stop, and a new authority is needed.
# Run it on the machine that holds ca-private/. Afterwards copy ca-private/ to an offline place and delete it from the server.
set -eu

if [ "$#" -lt 3 ]; then
  echo "Usage: CERT_ORG=\"<your organisation>\" $0 <service-name> <output-folder> <address-or-name> [more ...]" >&2
  exit 2
fi

org="${CERT_ORG:-}"
if [ -z "$org" ]; then
  echo "Set CERT_ORG to your organisation name first (the same one given to make-tls.sh)." >&2
  exit 2
fi
case "$org" in
  *[!A-Za-z0-9\ .,\&\'-]*) echo "CERT_ORG may only hold letters, digits, spaces and . , & ' -" >&2; exit 2 ;;
esac

name="$1"; out="$2"; shift 2
case "$name" in
  *[!A-Za-z0-9._-]*|"") echo "The service name may only hold letters, digits, dot, dash and underscore." >&2; exit 2 ;;
esac

cd "$(dirname "$0")"
if [ ! -f ca-private/ca.key ] || [ ! -f tls/ca.pem ]; then
  echo "ca-private/ca.key or tls/ca.pem is missing here. Run this on the machine that made the certificate authority." >&2
  exit 1
fi
if [ -e "$out/server.key" ]; then
  echo "$out/server.key already exists. Move it away first: this script never overwrites a key." >&2
  exit 1
fi

# subjectAltName: every address and name the service is reached by. A client connecting by a name that is not listed refuses the connection.
san="DNS:localhost,IP:127.0.0.1"
for host in "$@"; do
  case "$host" in
    *:*) echo "IPv6 addresses are not supported by this script. Use a name or an IPv4 address." >&2; exit 2 ;;
    *[!0-9.]*) san="$san,DNS:$host" ;;
    *)         san="$san,IP:$host" ;;
  esac
done

umask 077
mkdir -p "$out"
openssl genrsa -out "$out/server.key" 4096
openssl req -new -key "$out/server.key" -subj "/O=$org/CN=$name" -out "$out/server.csr"
printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=critical,CA:FALSE\n' "$san" > "$out/server.ext"
openssl x509 -req -in "$out/server.csr" -CA tls/ca.pem -CAkey ca-private/ca.key -CAcreateserial -sha256 -days 397 -extfile "$out/server.ext" -out "$out/server.pem"
rm -f "$out/server.csr" "$out/server.ext" tls/ca.srl

# The authority's name constraint is checked here: a certificate for a name it does not vouch for is thrown away.
if ! openssl verify -CAfile tls/ca.pem "$out/server.pem" >/dev/null 2>&1; then
  rm -f "$out/server.pem" "$out/server.key"
  echo "The authority does not vouch for one of those names, so no certificate was kept. Make a new authority with make-tls.sh that lists every name." >&2
  exit 1
fi

cp tls/ca.pem "$out/ca.pem"
chmod 644 "$out/server.pem" "$out/ca.pem"
chmod 600 "$out/server.key"

echo
echo "Done: $out/server.pem, $out/server.key and $out/ca.pem. The certificate is valid for 397 days (calendar a renewal)."
echo "The service's own user must be able to read the key. For the official Keycloak image (user 1000):"
echo "    sudo chown 1000:0 $out/server.key && sudo chmod 400 $out/server.key"
