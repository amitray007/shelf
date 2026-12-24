# Self-hosting the single-host alpha

Shelf's first runnable reference profile is deliberately small: one Shelf application/API process,
one isolated active-HTML renderer process, one PostgreSQL database, and either one durable
local-content volume or one private Cloudflare R2 bucket. The application process serves the built
dark web client. It proves explicit initialization, generated share URLs, and durable restart
behavior; it is not yet a high-availability or production-hardening guide.

## Known limitations

These are not planned for the current release cycle. Read them before you trust Shelf with
critical data:

- **Cleanup is asynchronous.** The application checks retention hourly. Due artifacts first enter
  Trash, remain recoverable for 30 days, and are then permanently removed. Content deletion is
  queued durably and retried, so storage reclamation may lag metadata purge after a provider error.
- **Recovery drills cover one profile only.** Verified backup and restore exist for host-native
  PostgreSQL with local content. There is no qualified recovery procedure for Docker Compose
  named volumes or for R2-backed content.
- **R2 is experimental.** The adapter is implemented and tested, but a validation run against
  live R2 has not been performed. Local storage is the qualified path.
- **No bulk import or export.** Artifacts enter and leave one at a time through the CLI and API.
- **Revision diffs are structural.** Comparison reports added, removed, changed, and moved
  entries — not line-level or content-aware differences — and has no web UI.
- **No TLS or reverse-proxy qualification.** Terminate TLS in front of Shelf with your own proxy
  configuration.

## Prerequisites

- Docker Engine with Docker Compose
- A host directory where an ignored `.env` file can live, or a deployment platform that supplies
  Compose environment variables
- A reverse proxy that can route to Docker services, such as Dokploy's managed Traefik
- HTTPS at the externally visible `SHELF_AUTH_BASE_URL` unless the installation is loopback-only

Shelf uses one `docker-compose.yaml` for local single-host and managed Compose deployments. Create
local configuration without committing it:

```sh
cp .env.example .env
chmod 600 .env
openssl rand -hex 32
```

For a fresh installation, run `openssl rand -hex 32` four times and put a different result in
`POSTGRES_PASSWORD`, `SHELF_AUTH_SECRET`, `SHELF_SHARE_SIGNING_KEY`, and `SHELF_PRIVACY_KEY`. Set
`SHELF_AUTH_BASE_URL` to the application origin users will open and
`SHELF_RENDERER_PUBLIC_ORIGIN` to a separately reachable renderer origin on a different hostname,
not merely another port on the application hostname. The renderer receives the share-signing key
and persistence settings, but not the authentication secret, privacy key, or Shelf session cookie.
The three application secrets must remain independent; rotating the share-signing key invalidates
existing protected share links. Compose mounts the three application secrets as files inside only
the services that need them. `.env` is ignored by Git.

Shelf refuses to be framed by default. To embed it in a dashboard, set
`SHELF_ALLOWED_FRAME_ORIGINS` to the origins allowed to frame it, separated by spaces or commas.
Each must be an HTTPS origin, or an HTTP loopback origin for local development, with no path. Every
other origin stays refused, so name only origins you control.

Setting it also changes how the session cookie is issued. A framed Shelf is a third-party context,
and browsers withhold a `SameSite=Lax` cookie there, so signing in appears to succeed and the next
request arrives unauthenticated. Shelf therefore issues the session cookie as `SameSite=None;
Secure; Partitioned` whenever a frame origin is configured, and keeps the stricter `Lax` when none
is.

Both attributes are needed, and they solve different halves of the problem. `SameSite=None` lets
the browser send an already-stored cookie from inside the frame. `Partitioned` lets it store one at
all: browsers that block third-party cookies — Safari, and Chromium-based browsers with tracking
protection enabled — otherwise discard the cookie on arrival, which looks the same from the outside
as a successful sign-in that never took effect. A partitioned cookie is kept in a separate jar
keyed by the embedding site, so it cannot follow anyone between sites.

`SameSite=None` gives up the browser's own cross-site request protection. Shelf still rejects any
state-changing request whose `Origin` is not the deployment's own, which does not depend on
`SameSite`, but leave `SHELF_ALLOWED_FRAME_ORIGINS` empty unless you are embedding Shelf.

Because the cookie is partitioned, a session established inside the frame is separate from one
established by visiting Shelf directly. Signing in to one does not sign in to the other.

The example selects Local File storage. To use R2, set `SHELF_STORAGE_DRIVER=r2` and provide
`SHELF_R2_ACCOUNT_ID`, `SHELF_R2_BUCKET`, `SHELF_R2_ACCESS_KEY_ID`, and
`SHELF_R2_SECRET_ACCESS_KEY`. `SHELF_STORAGE_PREFIX` defaults to `shelf`, and
`SHELF_R2_SESSION_TOKEN` is optional. See [persistence.md](persistence.md) for the
`SHELF_STORAGE_CACHE_BYTES` memory budget. Compose passes the same storage selection to Shelf and the
renderer. The local named volume remains attached for profile compatibility but is unused while R2
is selected.

Do not switch an existing Local File installation to R2 without migrating its content first. Shelf
does not yet provide that migration command. A migration must preserve every content ID, copy and
verify every referenced object, and keep the local volume until important revisions have been read
successfully from R2.

In Dokploy, select `./docker-compose.yaml`, put the same variables in the Environment tab, enable
isolated deployments, and configure two domains: the Shelf hostname routes to service `shelf` on
port `3000`, while the renderer hostname routes to service `renderer` on port `3001`. The Compose
file intentionally publishes no host ports because the reverse proxy reaches both services over
their Docker network. Shelf's session cookie is host-only. If a custom authentication or proxy
configuration adds a parent-domain `Domain` attribute, place the renderer on an unrelated
registrable domain rather than a sibling subdomain; otherwise renderer requests fail closed.

Set `SHELF_TRUST_PROXY` on the Shelf service behind a reverse proxy so that sign-in and live
visitor rate limits use the real client address. Supply the proxy CIDRs as a comma-separated
list, or use a hop count such as `1` for exactly one proxy. A hop count requires every request to
take that path and the proxy to set or append the actual client IP in `X-Forwarded-For`. The
default is `false`, which uses the connection's peer IP. With the default behind a reverse proxy,
all live visitors through that proxy share one rate-limit bucket, and sign-in limits use the
`X-Forwarded-For` header without checking who sent it. Never expose the Shelf port directly.
Live connection caps per visitor also need this setting behind a reverse proxy.

Route WebSocket upgrades on `/api/v1/live/connect` to the Shelf API. Preserve the browser's
`Origin` header. It must match the origin in `SHELF_AUTH_BASE_URL`. Use `wss:` on HTTPS
deployments. Keep query strings out of access logs for this route because they can carry live tickets.

Set `SHELF_TLDRAW_LICENSE_KEY` on the Shelf service to enable board editing. Leave it empty to
disable the board editor. Each board can store 100 MiB of uploaded assets by default. Set
`SHELF_LIVE_BOARD_ASSET_MAX_BYTES` to change that per-board lifetime limit in bytes. Uploaded
assets count toward it even after their shapes are removed. Reuploading the same bytes reuses the
existing asset without charging the quota again.
Set `SHELF_LIVE_SHEETS=true` to enable live sheets. Sheets are off by
default.

Live revocation events reach sockets in the API process that handled the change. Other API
processes recheck each socket's authority within 60 seconds. That recheck also reads the
Protected share's session budget. Reaching the budget blocks new visitor sessions. An existing
Protected session can stay connected until its own expiry, the share's expiry, or revocation.

The renderer builds each folder preview's Content Security Policy from the request `Host` header.
The reverse proxy must forward the browser's original `Host` to the renderer. Traefik, which
Dokploy uses, and Caddy do this by default; nginx needs `proxy_set_header Host $host;`. Folder
previews load sibling files from `/f/<session>/...` URLs on the renderer hostname. The session
segment is a read-only grant for one revision that lasts at most one hour, and every request it
sends checks the share again. The frame may reuse a script, style, font, or image it already loaded
in that session without asking again, until the session ends. Keep renderer access logs private, or
remove that path segment from them.

### Delivery to visitors

Shelf compresses share JSON, documents, and text content itself, with Brotli or gzip as the
browser asks, so a proxy does not need to. A proxy that also compresses leaves these responses
alone because they already carry `Content-Encoding`. Ranged responses and files over 64 MiB are
never compressed, which keeps resumable media and large downloads byte-exact.

Shared file bytes are sent as `Cache-Control: private, no-cache` with a SHA-256 `ETag`. A browser
keeps them but asks again before each reuse, so revoked or expired links stop working at once and
an unchanged file costs a `304` rather than a new download. `private` keeps shared caches such as a
CDN from storing them, so no purge is needed when a link is revoked. The viewer also keeps
immutable revision bytes in the browser's Cache Storage for 14 days, used only after the server
confirms the link again on each open.

The installation owner can configure trusted CDN libraries in **Settings > HTML previews** in
the dashboard. Add exact HTTPS origins such as `https://cdn.shopify.com` to load Shopify Polaris
scripts and assets. The setting applies to standalone HTML previews in every workspace. Save an
empty list to block external assets. Changes apply to newly opened or reloaded previews without
a process restart; scripts in already open previews keep running.

Before the first dashboard save, `SHELF_RENDERER_TRUSTED_RESOURCE_ORIGINS` supplies defaults.
Compose passes it to both API and renderer processes. For a custom deployment, set the same value
on both processes. Separate origins with spaces or commas. A saved list overrides these defaults,
including an empty list. The application hostname is rejected, and the renderer excludes its own
hostname so other folder sessions remain isolated. The new `0017_html_preview_settings` migration
must be applied through the normal migration step before either process starts.

This trust covers standalone HTML previews, including Protected shares. Folder previews still
require bundled assets. External scripts can read the artifact they run inside, and permitted
resource requests can send data to those origins. The dashboard remains isolated; external fetch/XHR, frames, workers, and forms stay blocked. For limits
and configuration syntax, see [Trusted CDN resources](../../apps/renderer/README.md#trusted-cdn-resources).

When upgrading from the older `compose.yaml`, do not generate replacement values for existing
credentials. Keep the current `POSTGRES_PASSWORD`, copy the contents of the existing auth,
share-signing, and privacy key files into `SHELF_AUTH_SECRET`, `SHELF_SHARE_SIGNING_KEY`, and
`SHELF_PRIVACY_KEY`, then remove the corresponding `_FILE` entries from `.env`. Generate a new
privacy key only if the old installation never had one. Changing the database password does not
update an existing PostgreSQL volume, changing the auth secret invalidates sessions, and changing
the share-signing key invalidates protected links.

Before starting the upgraded stack, remove any leftover `compose.yaml` because Compose prefers it
over `docker-compose.yaml`. The new Compose file creates container secret files from the inline
values, so the old local `secrets/` directory is no longer used after its values have been migrated.

## Start and inspect

```sh
docker compose up --build -d
docker compose ps
docker compose exec shelf node -e "fetch('http://127.0.0.1:3000/health/ready').then(r=>{if(!r.ok)process.exit(1)})"
docker compose exec renderer node -e "fetch('http://127.0.0.1:3001/').then(r=>{if(!r.ok)process.exit(1)})"
curl --fail https://shelf.example.com/health/live
curl --fail https://shelf.example.com/health/ready
curl --fail https://renderer.example.com/
```

The two `docker compose exec` checks verify the containers before proxy domains exist. The HTTPS
checks verify the external routing after the two domains are configured.

Compose waits for PostgreSQL health, runs `shelf-admin migrate` as a successful one-shot
prerequisite, starts the isolated renderer, and then starts Shelf. API and renderer startup never
mutate the schema. `/health/live` reports only that the application process is serving;
`/health/ready` checks current migrations, PostgreSQL, and adapter readiness without returning
dependency details. Local storage performs its write-and-fsync probe once per process at startup
rather than on every health poll.

## Set up or reset the owner

Public registration is closed. Open an interactive terminal for the `shelf` service in Dokploy and run:

```sh
shelf
```

The same prompt is available from a Compose host:

```sh
docker compose exec shelf shelf
```

Choose owner setup for a new installation or owner reset to change the existing email, name, and password. Reset keeps the owner actor ID, grants, workspaces, artifacts, and agent credentials, while signing out existing browser sessions. The password is hidden while entered and never passed as a command argument.

For non-interactive automation, bootstrap the owner through the underlying admin command:

```sh
read -s SHELF_OWNER_PASSWORD
printf '%s' "$SHELF_OWNER_PASSWORD" | docker compose run -T --rm --no-deps shelf \
  node dist/operator/cli.js owner bootstrap \
  --email owner@example.com \
  --name "Shelf Owner" \
  --password-file - \
  --grant workspace-main:file.publish \
  --grant workspace-main:revision.read
unset SHELF_OWNER_PASSWORD
```

Every bootstrap grant is explicit. Valid actions are `file.publish`, `revision.read`, `live.edit`, and `live.push`. A non-interactive reset uses `node dist/operator/cli.js owner reset` with the same `--email`, `--name`, and `--password-file` options but no grants.

## Manage agent credentials

To change an active token, open **Access**, choose **Edit permissions** in its row menu, and
review the additions and removals before saving. Shelf applies the new permissions to the same
token and shows when they changed.

Issue a credential for an agent:

```sh
docker compose run --rm --no-deps shelf node dist/operator/cli.js \
  credential issue --name release-agent \
  --grant workspace-main:file.publish \
  --grant workspace-main:revision.read
```

The JSON response is the only time the bearer token is returned. Store it in an appropriate secret manager. It is not shown by later commands.

```sh
docker compose run --rm --no-deps shelf node dist/operator/cli.js credential list
docker compose run --rm --no-deps shelf node dist/operator/cli.js \
  credential rotate --credential-id crd_example
docker compose run --rm --no-deps shelf node dist/operator/cli.js \
  credential revoke --credential-id crd_example
```

Rotation intentionally leaves the previous credential active so an operator can verify the replacement before revoking the old one. Revoke is idempotent for credentials belonging to this installation.

## Restart and data ownership

```sh
docker compose stop shelf
docker compose start shelf
curl --fail https://shelf.example.com/health/ready
```

PostgreSQL metadata lives in `postgres-data`; sealed and staged content lives in `shelf-content`. `docker compose down` preserves them. `docker compose down --volumes` deletes both and is destructive.

## Artifact retention and cleanup

New artifacts default to automatic retention. Prepared Protected and Public links are discovery
defaults only and do not keep an artifact alive. A non-default custom share pauses the cleanup
deadline while it is active. When the last custom share is revoked, expires, or exhausts its
session budget, Shelf grants 30 days before moving the artifact to Trash. Set the artifact to
`keep` from the CLI or dashboard when it must remain available without a custom share.

Trash is visible in the dashboard and reports both deletion and permanent-purge timestamps. An
artifact can be recovered for 30 days. Manual recovery creates a Protected seven-day recovery
lease and returns its URL once; creating a normal custom share for a trashed artifact recovers it
as part of that operation. Both recovery paths reset the artifact to automatic retention.

The application scheduler runs a bounded cleanup pass at startup and once per hour. It moves due
artifacts to Trash, permanently removes expired Trash metadata, and drains a durable content-purge
queue. A sealed object is removed only after no remaining revision references its content ID.
Provider deletion failures remain queued with the error and are retried by a later pass.

Before relying on cleanup in production, monitor application logs for retention-pass or storage
deletion failures and keep verified backups. The 30-day Trash window is a recovery convenience,
not a backup policy.

Run a read-only storage reconciliation scan while PostgreSQL is available:

```sh
docker compose run --rm --no-deps shelf node dist/operator/cli.js reconcile scan
```

The JSON report uses a 24-hour candidate age by default and never deletes content. See the
[persistence operation](persistence.md#read-only-reconciliation) for classifications and the
explicit `--minimum-age-seconds` override.

## Offline backup with live artifacts

For host-native PostgreSQL and Local File storage, use the
[offline backup prerequisites](persistence.md#offline-local-file-backup-and-restore).
When upgrading an existing installation, update any backup job that runs `backup create`.
Backup creation refuses to proceed while a live edit group is open, including groups in Trash.

1. Stop every Shelf API process and other writer. Wait for the API processes to exit so they
   can drain in-flight edits.
2. Load the installation's normal Shelf environment in the operator shell. Build the checkout
   with `pnpm build` if you run the operator from source.
3. Seal open edit groups and take the backup in one command. Use a new output directory and
   the exact value of `SHELF_INSTALLATION_ID`.

   ```sh
   mkdir -p backups
   pnpm backup:create --seal-all \
     --output backups/installation-main-2026-11-29 \
     --confirm-offline "$SHELF_INSTALLATION_ID"
   ```

4. Wait for the command to report `status: created`. Store the complete backup directory, then
   restart Shelf.

The combined command holds the exclusive PostgreSQL admission lease from the start of sealing
through the database dump, content archive, and backup verification. An attempted API start fails
while the lease is held. For maintenance that only seals edit groups, use
`node apps/api/dist/operator/cli.js live seal-all --confirm-offline "$SHELF_INSTALLATION_ID"`.
That command releases the lease as soon as it finishes.

## Current limits

This reference runs exactly one writing Shelf application process when local storage is selected,
plus one separately configured renderer process that resolves shared content. Shelf now has a
verified host-native PostgreSQL/Local File recovery workflow, but the current runtime image does
not include PostgreSQL client tools and the command does not yet orchestrate Compose named volumes.
Compose-volume recovery, R2 recovery, destructive orphan cleanup outside the retention queue, TLS/reverse-proxy
qualification, rolling upgrades, and a live R2 conformance run remain
roadmap work. Least-privilege read-only database/storage credentials for the renderer are also
still open. Do not scale the local-storage writer horizontally or represent this Compose profile as
backup-qualified yet.
