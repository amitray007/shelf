#!/usr/bin/env bash
set -euo pipefail

database="shelf_u8_data_$(date +%s)_$$"
fixture_root="$(mktemp -d)"
server_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  docker exec shelf-pg psql -U shelf -d postgres -c "drop database if exists $database with (force)" >/dev/null
  rm -rf "$fixture_root"
}
trap cleanup EXIT

docker exec shelf-pg psql -U shelf -d postgres -c "create database $database"
export DATABASE_URL="postgres://shelf:shelf@127.0.0.1:5432/$database"
export SHELF_TEST_POSTGRES_URL="$DATABASE_URL"
export SHELF_AUTH_BASE_URL=http://127.0.0.1:43982 SHELF_PORT=43982
unset SHELF_RENDERER_PUBLIC_ORIGIN
export SHELF_STORAGE_DRIVER=local SHELF_STORAGE_LOCAL_ROOT="$fixture_root/content"
export SHELF_INSTALLATION_ID=installation-main SHELF_WEB_ROOT="$fixture_root/web"
export SHELF_AUTH_SECRET=data-browser-auth-secret-at-least-32-characters
export SHELF_SHARE_SIGNING_KEY=data-browser-share-signing-key-at-least-32-characters
export SHELF_PRIVACY_KEY=data-browser-privacy-key-at-least-32-characters

if [[ "${1:-}" != --browser-only ]]; then
  pnpm install --frozen-lockfile
  pnpm build
  env -u SHELF_WEB_ROOT pnpm exec vitest run apps/api/src/live/data/operations.test.ts apps/api/test/live-artifacts.integration.test.ts apps/api/test/live-runtime.integration.test.ts
fi
mkdir "$SHELF_WEB_ROOT"
cp -R apps/web/dist/. "$SHELF_WEB_ROOT"

admin=(node apps/api/dist/operator/cli.js)
"${admin[@]}" migrate
(umask 077; printf '%s' data-browser-fixture-password >"$fixture_root/password")
"${admin[@]}" owner bootstrap --email owner@example.test --name Owner --password-file "$fixture_root/password" \
  --grant workspace-main:file.publish --grant workspace-main:live.edit --grant workspace-main:revision.read
SHELF_TOKEN=$("${admin[@]}" credential issue --name LiveDataFixture --grant workspace-main:live.edit \
  --grant workspace-main:revision.read --grant workspace-main:file.publish | jq -er '.token')
export SHELF_TOKEN
export SHELF_CONFIG_DIR="$fixture_root/cli-config" SHELF_DATA_DIR="$fixture_root/cli-data"
node apps/cli/dist/index.js profiles set default --url "$SHELF_AUTH_BASE_URL" \
  --workspace workspace-main --credential-env SHELF_TOKEN --allow-insecure-loopback >/dev/null

node --input-type=module - >"$fixture_root/server.log" 2>&1 <<'JS' &
import { createShelfServer } from './apps/api/dist/server.js';
import { loadShelfServerConfig } from './apps/api/dist/server-config.js';

const server = await createShelfServer(await loadShelfServerConfig());
await server.start();
process.once('SIGTERM', () => void server.close());
JS
server_pid=$!
for attempt in $(seq 1 40); do
  if curl -fsS "$SHELF_AUTH_BASE_URL/health/ready" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$server_pid" 2>/dev/null; then cat "$fixture_root/server.log"; exit 1; fi
  sleep 0.25
done
if ! curl -fsS "$SHELF_AUTH_BASE_URL/health/ready" >/dev/null 2>&1; then
  cat "$fixture_root/server.log"
  exit 1
fi

pnpm --filter @shelf/web exec playwright test --config src/live/editors/data/testing/playwright.config.ts
