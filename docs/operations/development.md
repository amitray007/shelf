# Host-local development

Shelf can run directly on the host without Docker. The development profile uses the same
PostgreSQL, migration, authentication, and local-content adapters as the single-host deployment;
only its process supervision and paths are development-specific.

## Prerequisites

- Node.js 24 and pnpm 10
- PostgreSQL running locally with permission to create the `shelf_dev` database

Install dependencies and prepare the development profile:

```sh
pnpm install --frozen-lockfile
pnpm dev:setup
```

`dev:setup` performs four idempotent steps:

1. Create `.env.dev` with freshly generated, independent authentication and share-signing secrets
   and mode `0600`. For an existing file, setup preserves unrelated values and credentials, appends
   missing generated fields, and atomically migrates the legacy renderer origin from
   `http://127.0.0.1:3001` to `http://localhost:3001`.
2. Create the configured local-content directory beneath the ignored `data/` directory.
3. Create the local PostgreSQL database if it is missing. Existing databases are never dropped,
   emptied, or recreated. Database creation is skipped for non-loopback PostgreSQL hosts.
4. Build the workspace and apply reviewed migrations explicitly.

Both `.env.dev` and `data/` are ignored by Git. Setup never regenerates existing credentials or
overwrites unrelated values, so local changes and credentials survive repeated runs.

## Configuration

The generated `.env.dev` contains:

```dotenv
DATABASE_URL=postgresql:///shelf_dev
SHELF_STORAGE_DRIVER=local
SHELF_STORAGE_LOCAL_ROOT=./data/dev-content
SHELF_INSTALLATION_ID=installation-dev
SHELF_AUTH_BASE_URL=http://127.0.0.1:5173
SHELF_AUTH_SECRET=<generated locally>
SHELF_SHARE_SIGNING_KEY=<generated independently>
SHELF_HOST=127.0.0.1
SHELF_PORT=3000
SHELF_RENDERER_APP_ORIGIN=http://127.0.0.1:5173
SHELF_RENDERER_HOST=127.0.0.1
SHELF_RENDERER_PORT=3001
SHELF_RENDERER_PUBLIC_ORIGIN=http://localhost:3001
```

Edit `DATABASE_URL` before rerunning `pnpm dev:setup` when the local PostgreSQL installation needs
an explicit user, password, host, or port. A non-loopback database must already exist; setup will
still build and migrate it but will not attempt administrative database creation.

## Run Shelf

```sh
pnpm dev
```

The command runs the TypeScript build in watch mode, restarts the compiled API and isolated HTML
renderer, and starts the Vite web client. Stop the process group with `Ctrl-C`. Open the web client
at `http://127.0.0.1:5173`; the API remains at `http://127.0.0.1:3000` and the browser-facing
renderer hostname is `http://localhost:3001`. The distinct hostname keeps Shelf's host-only
session cookie out of renderer requests. Confirm the API is ready:

The authentication base URL is the browser-facing Vite origin in development. Vite proxies
`/api` to the API process, so Better Auth can keep exact-origin checks enabled during sign-in.
After owner bootstrap, open `http://127.0.0.1:5173/signin`. The authenticated utility redirects to
the first authorized workspace and exposes only the Artifacts and Access sections; publishing stays
in the `shelf` CLI.

```sh
curl --fail http://127.0.0.1:3000/health/live
curl --fail http://127.0.0.1:3000/health/ready
```

`pnpm dev:check` performs a non-running preflight when diagnosing an incomplete setup.

## Live slot freshness

Set a slot threshold a little above the expected gap between pushes. For a workflow that
pushes every hour, declare `"staleAfter": 5400` in the slot JSON or use `shelf live slots set`
with `--stale-after 90m`. The threshold can range from 60 to 7,776,000 seconds. Use
`--stale-after never` or send `"staleAfter": null` through HTTP or MCP to clear the threshold.
Leave it out to keep the current setting.

Shelf stamps each version when it stores the push. The slot read response includes
`updatedAt`, `staleAfter`, and `stale`. A working view displays the age and shows a Stale badge
after the threshold passes. The next successful push clears the badge. An idempotent retry
keeps its original version time. A sealed revision keeps the exact version time in
`slots.json` and displays it as an absolute time.

## Browser qualification

Install the browser builds matched to Shelf's pinned Playwright version once, then run the
cross-browser suite:

```sh
pnpm test:browser:install
pnpm test:browser
```

The suite builds and serves the production web client on `127.0.0.1:43873`, starts a fixture-backed
instance of Shelf's real isolated renderer at `localhost:43874`, and exercises desktop Chromium,
Firefox, WebKit, a 320 px Chromium viewport, and a 200% layout-equivalent Chromium viewport. API
responses are deterministic in-browser fixtures, so this qualification command neither needs
PostgreSQL nor reads `.env.dev`. It covers dark-only layout, keyboard focus, reduced motion,
capability scrubbing, axe, horizontal overflow, and renderer escape attempts. Unit, API,
PostgreSQL, and runtime suites remain separate gates because browser fixtures do not replace them.

Run a read-only metadata/storage reconciliation from another terminal when needed:

```sh
node --env-file=.env.dev apps/api/dist/operator/cli.js reconcile scan
```

The command reports age-gated candidates as JSON and never deletes local development content.

## Back up local development state

The host-native recovery flow uses `.env.dev` automatically. Stop `pnpm dev`, ensure PostgreSQL
client tools and `tar` are on `PATH`, then create a new ignored backup directory:

```sh
mkdir -p backups
pnpm build
pnpm backup:create:dev \
  --output backups/installation-dev-manual \
  --confirm-offline installation-dev
```

Restore is intentionally limited to a new empty database and a content root that does not exist
under an already-existing parent directory; it never overwrites the active development state. See
[Offline Local File backup and restore](persistence.md#offline-local-file-backup-and-restore) for
the recovery command, manifest, safety checks, and post-restore verification.

## Bootstrap and publish

Shelf never invents a development actor or authentication bypass. Bootstrap the owner once:

```sh
read -s SHELF_OWNER_PASSWORD
printf '%s' "$SHELF_OWNER_PASSWORD" | \
  node --env-file=.env.dev apps/api/dist/operator/cli.js owner bootstrap \
  --email owner@example.test \
  --name "Shelf Owner" \
  --password-file - \
  --grant workspace-main:file.publish \
  --grant workspace-main:revision.read
unset SHELF_OWNER_PASSWORD
```

Issue a development credential:

```sh
node --env-file=.env.dev apps/api/dist/operator/cli.js credential issue \
  --name local-cli \
  --grant workspace-main:file.publish \
  --grant workspace-main:revision.read
```

Copy the one-time token from the JSON response into the shell, then use the portable `shelf` CLI.
Within the repository, `pnpm shelf ...` runs that exact CLI identity without installing a global
package:

```sh
export SHELF_TOKEN='shf_v1...'
pnpm shelf publish \
  --url http://127.0.0.1:3000 \
  --workspace workspace-main \
  --file README.md \
  --idempotency-key local-readme-1 \
  --allow-insecure-loopback
```

The JSON result contains the stable artifact ID. Publish another immutable revision, then inspect
the latest descriptor and history:

```sh
pnpm shelf publish \
  --url http://127.0.0.1:3000 \
  --workspace workspace-main \
  --artifact art_... \
  --file README.md \
  --idempotency-key local-readme-2 \
  --allow-insecure-loopback
pnpm shelf artifacts list \
  --url http://127.0.0.1:3000 \
  --workspace workspace-main \
  --allow-insecure-loopback
pnpm shelf artifacts show \
  --url http://127.0.0.1:3000 \
  --artifact art_... \
  --allow-insecure-loopback
pnpm shelf artifacts history \
  --url http://127.0.0.1:3000 \
  --artifact art_... \
  --allow-insecure-loopback
pnpm shelf artifacts rename \
  --url http://127.0.0.1:3000 \
  --artifact art_... \
  --name "Project notes" \
  --allow-insecure-loopback
pnpm shelf artifacts restore \
  --url http://127.0.0.1:3000 \
  --workspace workspace-main \
  --artifact art_... \
  --revision rev_... \
  --idempotency-key local-readme-restore-1 \
  --allow-insecure-loopback
pnpm shelf folders publish \
  --url http://127.0.0.1:3000 \
  --workspace workspace-main \
  --directory ./my-project \
  --idempotency-key local-project-1 \
  --allow-insecure-loopback
pnpm shelf folders tree \
  --url http://127.0.0.1:3000 \
  --revision rev_... \
  --allow-insecure-loopback
unset SHELF_TOKEN
```

Use a new idempotency key after changing the file, target artifact, semantic metadata, or restore
source. Rename changes only the artifact's display name. Restore creates a new immutable latest
revision whose provenance names the selected source; it does not rewrite or duplicate stored
content bytes.

Folder publication sends one complete snapshot. The CLI includes empty directories, refuses
symlinks and special files before making a request, and emits paths in a portable deterministic
order. Use the returned folder revision ID with `shelf folders tree`; add `--artifact art_...` with
a new idempotency key to publish another complete snapshot to the same folder artifact.
