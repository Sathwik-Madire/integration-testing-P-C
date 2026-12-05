#!/bin/sh
# Makes a private certificate authority and a server certificate for the central OpenBao, for a server that has no public certificate.
# Usage:  CERT_ORG="<your organisation>" ./make-tls.sh <address-or-name> [more addresses or names ...]
# Example: CERT_ORG="Truviq Systems" ./make-tls.sh 203.0.113.10 vault.example.internal
# CERT_ORG is the organisation name written into every certificate (the certificate's "Organization" field). It is required: there is no default.
# Writes tls/ca.pem (give this one to every Orkest-AI computer so it trusts the server), tls/server.pem and tls/server.key (stay on the server)
# and ca-private/ca.key. The CA key can mint certificates for the names below: it is NOT mounted into the container.
# The authority is restricted by a name constraint: it can only vouch for the addresses and names given here (plus localhost), so a stolen
# CA key cannot be used to impersonate anything else. To add a new name later, make a new authority.
# Copy ca-private/ to an offline place and delete it from this server once you have the certificates (README, step 1).
# If your organisation already has a certificate authority, use ITS certificate instead and skip this script.
set -eu

if [ "$#" -lt 1 ]; then
  echo "Usage: CERT_ORG=\"<your organisation>\" $0 <address-or-name> [more ...]" >&2
  exit 2
fi

org="${CERT_ORG:-}"
if [ -z "$org" ]; then
  echo "Set CERT_ORG to your organisation name first, for example:  CERT_ORG=\"Truviq Systems\" $0 $1" >&2
  exit 2
fi
case "$org" in
  *[!A-Za-z0-9\ .,\&\'-]*) echo "CERT_ORG may only hold letters, digits, spaces and . , & ' -" >&2; exit 2 ;;
esac
if [ "${#org}" -gt 60 ]; then
  echo "CERT_ORG is too long (60 characters at most)." >&2
  exit 2
fi

cd "$(dirname "$0")"
mkdir -p tls ca-private
umask 077

if [ -e ca-private/ca.key ] || [ -e tls/server.key ]; then
  echo "ca-private/ or tls/ already holds keys. Move them away first: this script never overwrites a key." >&2
  exit 1
fi

# subjectAltName for the server certificate, and the name constraint for the authority: the same list, so the authority vouches for exactly these.
san="DNS:localhost,IP:127.0.0.1"
constraints="permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255"
for host in "$@"; do
  case "$host" in
    *:*) echo "IPv6 addresses are not supported by this script. Use a name or an IPv4 address." >&2; exit 2 ;;
    *[!0-9.]*) san="$san,DNS:$host"; constraints="$constraints,permitted;DNS:$host" ;;
    *)         san="$san,IP:$host";  constraints="$constraints,permitted;IP:$host/255.255.255.255" ;;
  esac
done

openssl genrsa -out ca-private/ca.key 4096
openssl req -x509 -new -key ca-private/ca.key -sha256 -days 1825 -subj "/O=$org/CN=$org Orkest-AI Certificate Authority" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "nameConstraints=critical,$constraints" -out tls/ca.pem

openssl genrsa -out tls/server.key 4096
openssl req -new -key tls/server.key -subj "/O=$org/CN=orkest-openbao" -out tls/server.csr
printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=critical,CA:FALSE\n' "$san" > tls/server.ext
openssl x509 -req -in tls/server.csr -CA tls/ca.pem -CAkey ca-private/ca.key -CAcreateserial -sha256 -days 397 -extfile tls/server.ext -out tls/server.pem
rm -f tls/server.csr tls/server.ext tls/ca.srl

# Prove the certificate really chains to the authority and obeys its name constraint before anyone relies on it.
openssl verify -CAfile tls/ca.pem tls/server.pem >/dev/null || { echo "The new server certificate does not verify against the new authority." >&2; exit 1; }

chmod 644 tls/ca.pem tls/server.pem
chmod 600 tls/server.key ca-private/ca.key

echo
echo "Done. Organisation: $org. Server certificate valid for 397 days (renew before it ends: README, 'Renewing the certificate')."
echo
echo "ONE MORE STEP, as the server's administrator: the container runs as the image's own unprivileged user, which must be able to read the key."
echo "Find its numbers and give it the key (the key stays unreadable to everyone else):"
echo "    docker run --rm --entrypoint id ghcr.io/openbao/openbao:2.7.3"
echo "    sudo chown <uid>:<gid> tls/server.key && sudo chmod 400 tls/server.key"
echo "    sudo chown root:root config/config.hcl && sudo chmod 644 config/config.hcl"
