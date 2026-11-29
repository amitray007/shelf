# S1 · Hocuspocus in the Shelf API

## Decision

Keep KTD3 and KTD4 for Yjs. Embed Hocuspocus 4.9.0 using `@fastify/websocket` on Fastify 5.12.5. Both adapters pass the same sync tests. The plugin gives the gateway Fastify routing and pre-upgrade hooks. A test hook returns HTTP 403 on the plugin path, while the raw `ws.handleUpgrade` path accepts the same handshake. Raw also needed its own path dispatch, socket error handling, and listener teardown. Keep a single gateway route and let S2 verify how it selects the board engine.

Use a fresh 60-second, single-use ticket in Hocuspocus's first Auth frame through the provider's asynchronous `token` callback. The WebSocket URL contains no credential. `onAuthenticate` consumes the ticket, binds the socket to the actor, and sets Hocuspocus's read-only flag for viewers. The prototype permits one document per socket. Production should derive ticket claims from Shelf authorization and retain the underlying credential or share identity for KTD4's revocation events and 60-second rechecks. The fixture accepts claims on loopback and holds tickets and revocations in memory. It exercises actor revocation, while share revocation and periodic credential checks remain U5 work.

Use one Kysely/PostgreSQL row per live artifact for the working state. The spike keys `live_state(document_name text primary key, state bytea, updated_at timestamptz)` by document name. The Hocuspocus Database extension loads and upserts a complete binary Yjs update and needs no separate state vector to hydrate the document. Store a vector separately only if another consumer needs it. Keep one writer per artifact. Sealing generates the Yjs update and a JSON export of the same Y.Map. The round-trip test rebuilds a fresh Y.Doc. Snapshot encoding alone leaves growth from Yjs history to be addressed by U4.

## Run

From `prototypes/live-artifacts/s1-hocuspocus`, with Node 24 and pnpm 10:

```sh
heavy docker run -d --name shelf-live-s1-postgres --memory 1.5g -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=live -p 127.0.0.1::5432 postgres:17
docker port shelf-live-s1-postgres 5432/tcp
export DATABASE_URL=postgres://postgres:spike@127.0.0.1:32768/live # substitute the printed port
heavy pnpm install --ignore-workspace --frozen-lockfile
heavy pnpm typecheck
heavy pnpm test
heavy pnpm bench
ATTACH_METHOD=plugin PORT=43031 pnpm start # ATTACH_METHOD=raw selects the comparison
```

## Checks

- `heavy docker run …` as written above started PostgreSQL. `docker exec shelf-live-s1-postgres psql -U postgres -d live -Atc 'show server_version'` reported 17.12. `docker inspect --format '{{.HostConfig.Memory}} {{.Image}}' shelf-live-s1-postgres` confirmed 1,610,612,736 bytes.
- `heavy pnpm install --ignore-workspace` and the frozen install above passed. Initial resolution installed MPL-2.0 Lightning CSS via Vitest's Vite 8 dependency. Vite 7.3.8 is within Vitest 4's supported range and removes it from the isolated graph. `pnpm --ignore-workspace licenses list --json | jq -e 'keys | all(.[]; IN("MIT", "Apache-2.0", "BSD-3-Clause", "ISC", "0BSD"))'` passed against the installed graph. The native esbuild binary worked with its install script skipped by pnpm.
- `heavy pnpm --ignore-workspace dlx @biomejs/biome@2.5.8 check .`, `heavy pnpm typecheck`, and `git diff --cached --check` passed. Early type checks caught upgrade/socket typing and benchmark setup issues that were corrected.
- `heavy pnpm test` passed 20/20, 10 per adapter. Cases cover same-port routing, convergence, server-side view enforcement, expiry boundary, replay, wrong document, revocation of two sockets within 5 seconds, direct edit, restart, and sealing. Initially 18 failed because the provider rejects a retry delay below its default minimum. Setting both to 100 ms fixed the harness.
- `ATTACH_METHOD=plugin PORT=43031 pnpm start` listened. `curl -fsS http://127.0.0.1:43031/health` returned `{"status":"ok"}`. `curl -sS -o /dev/null -w '\n%{http_code}\n' http://127.0.0.1:43031/api/v1/live/connect` returned 426. `heavy pnpm bench` passed three final runs.

## Measurements

Node 24.22.1 on Linux loopback. A separate Fastify process hosted 100 open documents, one editor each, with 51,231–51,232 bytes of encoded state per row. Memory is the median of five samples in each run with normal GC. Direct edit timing runs from the server starting `openDirectConnection` to each client observing the update, with 30 edits and two clients per run.

| Metric | Range over three runs |
| --- | --- |
| Empty vs. loaded RSS | 116.41–120.20 vs. 164.35–183.08 MiB |
| Empty vs. loaded JS heap used | 30.22–33.53 vs. 33.12–36.39 MiB |
| Direct edit latency | 0.35–0.44 ms p50, 0.84–1.15 ms p95 |
| Replacement process startup | 181–191 ms |
| Fresh ticket, resynced after listen | 14–110 ms with 100 ms retry delay |
| Old ticket, denied after listen | 4–13 ms |

A fresh client recovered the payload and final direct edit after graceful process restart. In all three runs, an editor received a sync acknowledgement and a viewer observed a new edit while a PostgreSQL row lock prevented the snapshot from committing. After SIGKILL and restart, a fresh client recovered the prior snapshot. Decide whether Shelf needs a durable acknowledgement or a journal before promising crash recovery of all visible edits. Large histories, fan-out, and sustained write load remain unmeasured.

Upstream references

[Hocuspocus hooks](https://tiptap.dev/docs/hocuspocus/server/hooks), [provider configuration](https://tiptap.dev/docs/hocuspocus/provider/configuration), [database extension](https://tiptap.dev/docs/hocuspocus/server/extensions/database), [Fastify WebSocket](https://github.com/fastify/fastify-websocket), [ws](https://github.com/websockets/ws), [Kysely](https://kysely.dev/docs/intro), [pg Pool](https://node-postgres.com/apis/pool), [Yjs updates](https://docs.yjs.dev/api/document-updates), [Vitest](https://vitest.dev/guide/).
