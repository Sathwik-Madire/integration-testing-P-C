# Central OpenBao for Orkest-AI

One shared OpenBao server holds Orkest-AI's secrets and signs production approvals. People log in with their Keycloak account; OpenBao decides by the role in the token what they may do:

| | Admin (`orkest-admin`) | Developer (`orkest-developer`) |
|---|---|---|
| Read secrets and settings | yes | yes |
| Create, change, delete secrets and settings | yes | no |
| Sign production approvals (data migration, cluster deploy) | yes | no (can only verify) |

The rules live on this server, so they hold even if someone edits their own copy of the desktop app.

**Not covered here:** the Orkest-AI desktop app does not talk to this server yet (a later piece of work). This kit only prepares the server.

**Status of this kit:** it has been reviewed against the OpenBao documentation but **not run**. Do the first start on a test address, and run the checks in step 7, before anyone relies on it.

## What you need
- The server (the DGX) with Docker and Docker Compose v2, and `openssl`.
- Keycloak reachable from the server, with the realm that holds the admin and developer users. **Use HTTPS for Keycloak in production**: `bootstrap.sh` refuses a plain `http` address unless you pass `KEYCLOAK_ALLOW_HTTP=1` on purpose.
- Firewall: allow the OpenBao port (default 9765, set by `BAO_PORT`) only from the networks that need it (for example your Tailscale network).

## Steps (in this order)

### 1. Certificates (TLS is mandatory)
From this folder on the server:
```
CERT_ORG="<your organisation>" ./make-tls.sh <the address people use> [more names]     # e.g.  CERT_ORG="Truviq Systems" ./make-tls.sh 203.0.113.10 vault.example.internal
```
This writes `tls/ca.pem`, `tls/server.pem`, `tls/server.key` and `ca-private/ca.key`.
- Give `tls/ca.pem` (only that file) to every Orkest-AI computer so it trusts the server.
- **`ca-private/ca.key` can mint certificates for your server's name.** It is never mounted into the container. Copy `ca-private/` to an offline place and delete it from the server.
- The container runs as the image's own unprivileged user. Find its numbers and let it read the key (the script prints these too):
  ```
  docker run --rm --entrypoint id ghcr.io/openbao/openbao:2.7.3
  sudo chown <uid>:<gid> tls/server.key && sudo chmod 400 tls/server.key
  sudo chown root:root config/config.hcl && sudo chmod 644 config/config.hcl
  ```
- If your organisation has its own certificate authority, put its server certificate and key in `tls/` named `server.pem` and `server.key`, and its CA in `ca.pem`.

### 2. Settings and start
```
cp .env.example .env        # then edit: BAO_PUBLIC_HOST (a name/address from step 1) and BAO_BIND_IP
docker compose up -d
docker compose logs --tail 30 openbao     # read it: a permission error here means step 1's chown was missed
docker compose ps                         # "unhealthy" is normal until step 4
```

### 3. Initialise (once, ever)
```
docker compose exec openbao bao operator init -key-shares=5 -key-threshold=3
```
It prints **5 unseal keys and one root token, once**. Store each unseal key with a **different** person or password manager (3 are needed to unseal). Do not store them on this server. Losing more than 2 keys means the data cannot be opened again.

### 4. Unseal (after every start or restart of the container)
```
docker compose exec openbao bao operator unseal      # run 3 times, a different key each time
docker compose ps                                    # now "healthy"
```

### 5. Bootstrap, backup token, then retire the root token
Use the root token only for this step. Do not type it on the command line (it would stay in your shell history):
```
read -s BAO_TOKEN && export BAO_TOKEN          # paste the root token, press Enter
docker compose exec -e BAO_TOKEN \
  -e KEYCLOAK_ISSUER=https://<keycloak>/realms/<realm> -e KEYCLOAK_AUDIENCE=orkest-openbao \
  openbao sh /openbao/bootstrap/bootstrap.sh
```
Optional settings for the script: `KEYCLOAK_ROLE_CLAIM` (default `orkest_roles`), `KEYCLOAK_ADMIN_ROLE` (`orkest-admin`), `KEYCLOAK_DEVELOPER_ROLE` (`orkest-developer`), `KEYCLOAK_CA_PEM_FILE` (a file inside the container, for a Keycloak with a private CA: put it in `tls/`, mount it, and give its in-container path), and `KEYCLOAK_ALLOW_HTTP=1` (plain-http Keycloak, short tests on a trusted network only).

Create the token the backup job will use (it can only take snapshots) and store it in the backup job's own secret store:
```
docker compose exec -e BAO_TOKEN openbao bao token create -policy=orkest-backup -orphan -period=768h
```
**Do not revoke the root token, and do not use it again.** Since OpenBao 2.6 the command that makes a new root token (`bao operator generate-root`) itself needs an existing token, so a revoked root token cannot be replaced from the unseal keys alone (checked on 2.7.3: the old unauthenticated endpoint answers `unsupported operation`). Take the root token off the screen and store it offline, in a password manager entry that two people can open, for the rare changes that need it: changing the Keycloak address, policies, or mounts. Everyday work never touches it. If you are sure you will never need it, revoking it (`bao token revoke -self`) is safe, but then the only way to change those settings is to initialise the store again, which deletes everything in it.
```
unset BAO_TOKEN
```

### 6. Keycloak side (in the realm's admin console)
OpenBao trusts a token only if Keycloak puts two things in it:
1. **Roles as a flat list.** Client scopes, create a scope `orkest-openbao`. Add the mapper type **User Realm Role** with *Token Claim Name* `orkest_roles`, *Claim JSON type* String, *Multivalued* on, *Add to access token* on. Add this scope to the Orkest-AI Studio client as a default scope. The realm roles are named `orkest-admin` and `orkest-developer`.
2. **Audience.** In the same scope add a mapper of type **Audience** with *Included Custom Audience* `orkest-openbao` (the value of `KEYCLOAK_AUDIENCE`), *Add to access token* on.

(The wording follows the current admin console from memory: check the labels in your version.)

### 7. Test before you rely on it
Get an access token for a real admin and for a real developer (the desktop app will do this; until then use the Keycloak test tools), then from the server. Each of these must behave as stated:
```
# admin token, admin role: must SUCCEED and return a client token
curl --cacert tls/ca.pem -s https://<BAO_PUBLIC_HOST>:9765/v1/auth/jwt/login -d '{"role":"orkest-admin","jwt":"<admin token>"}'
# developer token, admin role: must be REFUSED
curl --cacert tls/ca.pem -s https://<BAO_PUBLIC_HOST>:9765/v1/auth/jwt/login -d '{"role":"orkest-admin","jwt":"<developer token>"}'
# developer token, developer role: must SUCCEED
curl --cacert tls/ca.pem -s https://<BAO_PUBLIC_HOST>:9765/v1/auth/jwt/login -d '{"role":"orkest-developer","jwt":"<developer token>"}'
```
Then, with the token the developer login returned, writing anything to `orkest-ai/data/test` must be **refused**, and reading a secret the admin created must work. Also try an expired token and a token for a different audience: both must be refused.

## Day-to-day
- **Health:** `https://<host>:9765/v1/sys/health` (200 when unsealed and active, 503 when sealed).
- **Audit log:** it is in the `openbao-logs` volume (`docker compose exec openbao tail -f /openbao/logs/audit.log`). It records who read or wrote what. **If the file cannot be written, OpenBao stops answering**, so watch the disk. Rotate it (for example `logrotate` on the volume's folder, then `docker kill -s HUP orkest-openbao` so the file is reopened) and keep the old files.
- **Backups:** with the backup token from step 5:
  ```
  docker compose exec -e BAO_TOKEN openbao bao operator raft snapshot save /openbao/backups/orkest.snap
  ```
  Copy it off the server (`docker compose cp openbao:/openbao/backups/orkest.snap .`), together with the audit log. A snapshot is encrypted but needs the unseal keys to open. **Restoring** needs the stored root token (`bao operator raft snapshot restore -force <file>`). Test a restore on a spare machine before you need one.
- **Upgrading:** read the OpenBao release notes, change `OPENBAO_IMAGE` in `.env` to the new pinned version, `docker compose pull && docker compose up -d`, then unseal.
- **Renewing a server certificate** (they last 397 days; calendar it): bring the authority key back from offline storage into `ca-private/` next to `tls/ca.pem`, move the old server key aside, and run `CERT_ORG="<your organisation>" ./issue-server-cert.sh <service-name> <output-folder> <address>` (the same organisation name as before; use `openbao` as the service name and the vault's own folder). Replace the service's certificate files, restart it (OpenBao then needs unsealing), and delete `ca-private/` from the server again. The authority file itself does not change, so computers need nothing.
- **Replacing the authority** (its key leaked, or a name must be added: the authority only vouches for the names it was created with): move `tls/`, `ca-private/` and any other service's certificate folder aside, run `make-tls.sh` and `issue-server-cert.sh` again, restart each service, run `bootstrap.sh` again with the root token so OpenBao learns the new authority for the sign-in service (`KEYCLOAK_CA_PEM_FILE`), and have every computer remove the old authority and trust the new one (the installer does this).
- **Restart policy:** the container restarts by itself but starts **sealed**: someone must unseal it. That is deliberate. Auto-unseal through a key service or hardware module is the later, better answer.

## Hardening the host
- Keep the server free of swap or use encrypted swap: the container cannot lock memory, so this is what keeps secrets out of the disk.
- Restrict who can read Docker's volumes (`/var/lib/docker`): they hold the encrypted data and the audit log.
- If you put a reverse proxy in front, set the listener's `x_forwarded_for_authorized_addrs` (and the related keys), otherwise audit entries show the proxy's address.
- Only the stored root token can change policies, tune mounts or change the login settings (for example when Keycloak's address changes). Keep it offline and use it only for those rare changes; the audit log records every use.

## Known limits (be honest about them)
- **Project access is enforced by Studio, not by OpenBao.** Studio records who created each project and who it was shared with (audits DEPL-01, STUDIO-03) and answers "no such project" to everyone else on every project route, so a developer using Studio cannot open, run or read the secrets of a project they do not belong to. OpenBao itself still lets a developer token read every path under `orkest-ai/data/` (the policy below): someone who signs in to OpenBao directly with the `bao` command can read other projects' secrets, and Studio runs with one token for all its users. Separating people inside OpenBao needs a policy per project and a Keycloak group per project; that is not done. Projects made before the creator was recorded stay open to every signed-in developer until an administrator claims them (`PUT /api/projects/<slug>/members`).
- A single node is a single point of failure: back it up, or add Raft nodes later.
- If Keycloak is plain `http`, tokens and login keys can be read or replaced on the network: use HTTPS before production.
- The server cannot protect a developer's own computer: a developer can still see the secrets their project needs while it runs.
