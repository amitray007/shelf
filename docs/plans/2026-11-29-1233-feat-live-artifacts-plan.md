---
title: Live Artifacts - Plan
type: feat
date: 2026-11-29
topic: live-artifacts
artifact_contract: ce-unified-plan/v1
artifact_readiness: ready-for-build
product_contract_source: session
execution: code
---

# Live Artifacts - Plan

## Goal Capsule

- **Objective:** Shelf hosts live artifacts that people and agents edit together in real time and that update from data that automations push in. V1 ships documents, data dashboards, whiteboards, slides, and sheets. Sheets ship last.
- **Means:** Add a `live` artifact kind. Live artifacts have mutable working state that syncs over WebSockets. Shelf seals that state into ordinary immutable revisions at grouped edit boundaries.
- **Product authority:** This plan proposes changes to the [Product Contract](2026-08-17-0030-feat-shelf-product-plan.md). The Product Contract still owns behavior until it is updated. See [Contract changes](#contract-changes).
- **Execution profile:** A cross-cutting feature across contracts, core, persistence, API, CLI, web, and self-host operations. Build the document flow end to end first.
- **Stop conditions:**
  - Stop if a live revision cannot be sealed as immutable bytes that the backup, reconciliation, and purge paths can account for.
  - Stop if a WebSocket connection can outlive the revocation deadline in AE3.
  - Stop if a whiteboard renders without an operator-supplied tldraw license key on a production origin.
- **Readiness:** Ready for build. U1 updates the contract records.

---

## Product Contract

### Summary

A live artifact is an artifact whose content people and agents edit in place, instead of publishing files.
Everyone who has the artifact open sees the edits as they happen. Agents show their name and status while they work, with a cursor where the editor supports it.
Shelf groups the edits into revisions, so history shows a few meaningful steps instead of every keystroke.
Data dashboards and charts bound to data update when an automation pushes new data.

### Problem Frame

Shelf publishes files and folders. Some agent output has two other needs:

- It is a recurring view of changing data, such as a metrics dashboard, a status sheet, or a weekly report.
- It is a working surface that a person and an agent shape together, such as a plan, a slide deck, or a whiteboard.

Each refresh today needs a full publish, and nobody can see an agent's work until it finishes.

The Product Contract states that "the missing workflow is not collaborative editing."
This plan changes that statement on purpose, and only for the `live` kind.
Files and folders keep their current behavior.

### Key Decisions

- **Live is a new artifact kind next to file and folder** (session-settled: user-directed). File and folder behavior does not change. Governs LR1-LR3.
- **Revisions stay immutable, and live edits are grouped into them** (session-settled: user-directed). Consecutive edits by one actor form one revision. Shelf keeps the steps inside a revision so a reader can expand them. Governs LR6-LR9.
- **Agents are visible collaborators** (session-settled: user-directed). Viewers see the agent’s name and status, and its cursor and selection where the editor supports them. Governs LR10-LR12.
- **Data comes in by push, not pull** (session-settled: user-directed, Outpost as the feeder). Outpost or another automation calls APIs and MCP tools and pushes the results into named data slots. Shelf never stores third-party API or MCP credentials. Governs LR13-LR16.
- **Whiteboards use tldraw only, and only with an operator key** (session-settled: user-directed). Shelf uses the `tldraw` editor and UI with tldraw sync, and has no fallback whiteboard. Without a configured key, the whiteboard type is unavailable. Shelf never ships a key and never interferes with tldraw's key check. Governs LR19-LR20.
- **Shelf builds the editor interfaces on headless engines** (session-settled: user-directed, for design consistency). Documents, slides, sheets, and dashboards use Shelf's own UI over engines that have no UI. Whiteboards keep tldraw's UI and only take Shelf's theme. Governs LR21.
- **Sheets ship last in v1, after slides** (session-settled: user-directed). Use IronCalc through the `SheetEngine` port so Shelf can replace the engine without changing the editor or stored cell model. Governs LR18.

### Actors

- **Owner:** the human owner of the installation (W1). Creates, edits, shares, locks, and restores live artifacts.
- **Agent:** an actor that uses a Shelf access credential through the CLI, the MCP server, or the HTTP API. Edits live artifacts and pushes slot data.
- **Feeder:** an agent credential that only pushes slot data, typically an Outpost workflow.
- **Visitor:** a share-link holder. Views live state and comments where the share policy allows it.

### Requirements

**Model and lifecycle**

- **LR1.** An artifact has kind `file`, `folder`, or `live`. A live artifact has exactly one live type: `doc`, `sheet`, `slides`, `data`, or `board`. The live type is fixed at creation. V1 enables all five types.
- **LR2.** Live artifacts keep every existing artifact behavior: rename, shares, Latest and pinned targets, retention, Trash, recovery, comments, and provenance.
- **LR3.** A live artifact has an edit mode, `open` or `locked`. `open` allows interactive edits from the owner's browser and from agents. `locked` rejects interactive browser edits and revision restores from human sessions. Agents with the `live.edit` grant can still edit and restore. Authorized agent slot pushes still work. Locked mode suits dashboards that an agent maintains.
- **LR4.** A Latest share shows the live working state and updates while open. A pinned share shows one sealed revision and never changes. A pinned view reads the slot payloads sealed into that revision, even after slot retention removes the source versions.
- **LR5.** Live editing and slot pushes count as activity for automatic retention. An automatic live artifact enters the 30-day grace period only after 30 days with no edit, no push, and no active custom share.

**Revisions and edit grouping**

- **LR6.** Every live edit belongs to an open edit group. Shelf seals the group into one immutable revision when any of these happens:
  - The artifact has no edits for the idle gap (default 120 seconds).
  - The group has been open for the maximum window (default 30 minutes).
  - A different actor starts editing after the current actor has been quiet for the handoff gap (default 15 seconds).
  - An agent sends an explicit checkpoint.
  - The last editor disconnects.
- **LR7.** A sealed revision records its contributors in order of first edit. When two actors edit within the handoff gap of each other, they share one revision and both appear as contributors.
- **LR8.** A revision keeps its steps: one step for each continuous run by one actor, with an actor and time range. A reader can expand a revision to see its step list. Per-step snapshot previews are out of scope for v1.
- **LR9.** Restore creates a new revision whose content matches the chosen revision, as D4 and W5 require. Yjs merges changes monotonically, so restore starts a new document epoch (room generation) from the restored content. Boards also start a new epoch. Commit the restored state, new revision, and epoch together. Shelf reconnects clients to the new epoch and rejects writes from the old one.

**Presence and agents**

- **LR10.** Every connected editor and viewer of a live artifact sees the cursors, selections, and names of connected editors. Visitors are not shown to anyone in v1.
- **LR11.** An agent shows a cursor, selection, display name, and short status text, such as "Updating the revenue table". The agent uses a distinct style. For boards, build a headless tldraw sync client to show a canvas cursor. If it fails the two-browser check, show the agent’s name and status in a Shelf presence bar.
- **LR12.** When at least one viewer is connected, Shelf paces agent edits, so viewers can follow them. The cursor, where available, moves to the target before each edit, and edits apply at a visible rate. When no viewer is connected, edits apply at once.

**Data slots**

- **LR13.** A live artifact declares named data slots. Each slot has a JSON Schema, a mode (`replace` or `append`), a row cap, and a version retention count.
- **LR14.** Shelf validates each push against the slot schema and creates a new slot version. A push does not open an edit group. An invalid push fails, and viewers keep the last good version.
- **LR15.** Open viewers learn about a new slot version within 2 seconds and render it without a page reload.
- **LR16.** Shelf never fetches data from third-party URLs and never stores third-party API or MCP credentials.

**Types**

- **LR17.** `doc`: rich text with headings, lists, tables, code, images, links, and embedded charts bound to data slots. Imports Markdown. Exports Markdown and DOCX.
- **LR18.** `sheet`: a grid with formulas. Ranges can be bound to data slots, and bound cells are read-only. Imports CSV and XLSX. Exports CSV and XLSX. Start with a cap of 20,000 populated cells per sheet. Structural edits use stable row and column IDs that Shelf never reuses. Define formula reference behavior for deleted rows and columns before enabling deletion.
- **LR19.** `board`: a tldraw whiteboard with tldraw's own tools and UI. Exports `.tldr`, SVG, and PNG.
- **LR20.** The `board` type is available only when the operator sets a tldraw license key. Without a key, Shelf hides the type, rejects its creation with `LIVE_TYPE_UNAVAILABLE` (exit `5`), and shows a "whiteboards need a tldraw license key" state for existing boards.
- **LR21.** `slides`: an ordered deck of slides built from layouts that hold text, images, and charts bound to data slots. Presents in the browser and exports HTML in v1. PPTX export may follow in a separate PR.
- **LR22.** `data`: a dashboard of tiles (chart, KPI, table, text) laid out on a grid. Each tile reads one data slot.
- **LR23.** All types except `board` use Shelf's interface components and design tokens. `board` takes Shelf's theme colors and fonts through tldraw's theming.

**Agent surface**

- **LR24.** The CLI and the HTTP API expose create, read, edit, checkpoint, push, and export for every live type shipped in v1, under the existing machine contract: one JSON document on success and the error envelope on failure.
- **LR25.** Shelf ships an MCP server that exposes the same operations as typed tools, so any MCP-capable agent, including through Outpost, can edit live artifacts without the CLI.

### Key Flows

**F1. A scheduled dashboard.** An Outpost trigger runs every 15 minutes. It calls the MCP tools it needs and builds rows that match the slot schema. Then it runs `shelf live push --artifact art_... --slot revenue --file rows.json`. Shelf validates the rows, stores slot version 43, and pings open viewers. A visitor on the Latest link sees the charts redraw.

**F2. An agent edits while the owner watches.** The owner opens a live doc. An agent calls `live_doc_edit` through MCP. The agent's cursor appears with the status "Rewriting the summary", moves to the summary section, and replaces the text at a visible pace. The agent sends a checkpoint, and history shows one new revision with one step by the agent.

**F3. Grouped human edits.** The owner makes three edits within a minute, pauses for three minutes, then makes one more edit. History shows two revisions. The first has one step covering all three edits by the owner.

**F4. A whiteboard without a key.** An operator has not set the tldraw key. The create menu has no whiteboard type. `shelf live create --type board` fails with `LIVE_TYPE_UNAVAILABLE` at exit `5` and the message that whiteboards need a tldraw license key.

### Acceptance Examples

- **AE1.** A pinned share of revision 7 of a data dashboard still shows slot version 41 after 50 more pushes at 15-minute intervals evict it from slot history.
- **AE2.** An agent and the owner type in the same doc within 10 seconds of each other. The result is one revision with both as contributors.
- **AE3.** An in-process revocation closes every affected live connection within 5 seconds. A revocation from another process closes those connections at the next recheck, within 60 seconds.
- **AE4.** A push that violates the slot schema fails with `INVALID_REQUEST` at exit `5` and the failing field in `details`. Viewers keep showing the previous version.
- **AE5.** With an edit group open, stop admissions, drain writes, seal all groups, then take the offline backup. Restore recovers the revision sealed during the drain and all its referenced bytes. The restored installation passes reconciliation.
- **AE6.** With no viewers connected, an agent’s document block replacement applies in one transaction. With one authorized viewer connected, including an invisible visitor, the same replacement is paced and visible.

### Scope Boundaries

**In scope:** the five v1 live types, grouped revisions, human and agent presence, push data slots, the CLI, the HTTP API, the MCP server, the shared design tokens, and the self-host changes they need.

**Out of scope for v1:**

- Visitors editing through share links, and editor links in general.
- Pull data sources, where Shelf fetches URLs on a schedule.
- More than one human user. W1 still applies.
- Offline editing in the browser.
- Live comment anchors that follow content through edits. See [Comments](#comments).
- Live artifacts in the native desktop app.
- Real-time updates for file and folder artifacts. That entry stays deferred.
- Converting a live artifact to a file or folder artifact, or back. Export and import cover this.

### Contract Changes

Approving this plan requires these changes to the Product Contract and the [Decision Register](../decisions/README.md):

| Record | Change |
|---|---|
| Problem Frame ("not collaborative editing") | Add an exception for the `live` kind. |
| D3 (files and folders are publishing units) | Add live artifacts as a third unit that is edited, not published. |
| D6 (lightweight dashboard) | Allow live editors in the web app. Management stays lightweight. |
| D13 (share-driven retention) | Count edits and slot pushes as activity for live artifacts (LR5). |
| D12 and T12 (revision-bound comment anchors) | Add live anchors (see Comments). |
| T5a (one API process) | Keep one process. It now also holds live rooms in memory. |
| T5b and T5c | Extend content inventory to live objects. Stop admissions, drain, and seal before the offline dump. |
| T6 and W6 (active content isolation) | No change. Live editors are Shelf code in the web app, not artifact content. |
| Dashboard CSP | Allow `'wasm-unsafe-eval'` for the sheet editor. Apply the permission to the worker response so IronCalc can initialize there. |
| Deferred "Real-time viewer updates" | Bring it into scope for the `live` kind only. |

### Outstanding Questions

- **Q1 (closed).** Use IronCalc for v1. The owner chose it for its three years of development and team backing. S3b measured about 61 ms for a chain edit on a 100,000-cell workbook in Node.
- **Q2.** Does the tldraw hobby license cover tldraw sync for a self-hosted installation? Ask tldraw before U9.
- **Q3.** Should a later release allow editor share links for visitors?
- **Q4.** Are the grouping defaults (120 s idle, 30 min window, 15 s handoff) right? Tune them after dogfooding.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. A live revision is a folder-shaped snapshot.** Sealing writes a `shelf-folder-manifest/v1` manifest over immutable objects, reusing T9: `state.bin` (engine state), `content.json` (canonical, engine-neutral export), `slots.json` (slot versions and paths with content hashes and byte counts), `slots/*` (payloads), and `assets/*`. The revision row retains the live media type required by the database schema.
- **KTD2. Working state lives outside the revision path.** New tables hold the engine state, update journal, open edit groups, and step lists. Backup drains and seals working state before the dump (AE5).
- **KTD3. Two sync engines share one gateway.**
  - Yjs with Hocuspocus on `@fastify/websocket` syncs `doc`, `slides`, `data`, and `sheet`. S1 tested the sync path.
  - tldraw sync (`TLSocketRoom` from `@tldraw/sync-core`) syncs `board` (S2 RESULT.md).
  - Both attach to one WebSocket route in the API process. Both use the same authorization, revocation, and grouping path.
- **KTD4. Short-lived tickets authenticate WebSockets.**
  - Owners and agents mint tickets using a session or access credential. Visitors mint under the share path as described in [Security](#security).
  - Each ticket is single-use, lasts 60 seconds, and binds the artifact, engine, actor, epoch, permission (`view` or `edit`), and underlying authority (session, access credential, or share and visitor session where applicable).
  - Hocuspocus carries the ticket in the first Auth frame (S1 RESULT.md). If boards need query-string tickets, redact them in app and proxy logs.
- **KTD5. Slot data stays out of the CRDT document.**
  - Slot versions live in PostgreSQL. Large payloads go to content storage.
  - The shared document holds slot declarations, specs, and layout. An authorized stateless message announces the new version so viewers can fetch it over HTTP.
  - When Shelf freezes a group, it records the versions of slots referenced by that group. Sealing copies those payloads into immutable objects and records them in the revision manifest. Slot retention can then remove the source versions without affecting pinned views (AE1). A push never opens a group.
- **KTD6. Agents edit through presence-capable peers.**
  - Stamp actor identity on the server. Apply the same ticket, lock, revocation, size, and grouping rules as for browsers. Return success only after commit. Count authorized connections that can see the edit, including the owner and invisible visitors. Exclude agent peers from the viewer count.
  - For Yjs, open an authenticated loopback Hocuspocus provider with its own awareness for each active agent operation. If the integration needs direct transaction context, use a direct connection with an awareness bridge that forwards updates and owns heartbeat and removal (S4 RESULT.md).
  - For boards, validate edits and apply them through `room.storage.transaction()`. Attribute them to the agent explicitly in grouping. Publish the cursor through a headless `TLSyncClient` and fall back to the Shelf presence bar if the cursor fails the two-browser check (LR11, S2 RESULT.md).
  - Require an idempotency key for paced edits. Record progress with each commit. Before applying each increment, check for intervening changes to the same target block in the room’s write path. If another actor changed it, stop with a conflict. Return committed progress on cancellation or retry and never replay a committed edit.
- **KTD7. Grouping is one server-side service.** Each adapter reports updates with actor and time. The service owns edit groups, step boundaries, and sealing. Skip a seal when the canonical snapshot content hash is unchanged, including referenced slot payloads and assets. Enforce state and snapshot limits during edits and uploads so size cannot cause a seal to fail.
- **KTD8. Interfaces are Shelf code on headless engines.** The dashboard CSP needs an explicit same-origin `wss:` source in `connect-src`. If a WASM engine ships later, add `'wasm-unsafe-eval'` to the dashboard `script-src`. The active-HTML renderer is outside this path.
- **KTD9. One design token source.** Shelf's tokens, today the CSS custom properties in `apps/web/src/styles.css`, are exported once as typed values. Adapters map them to the editor styles, the Vega-Lite `config`, the slide theme, and tldraw's theme. Every type stays visually consistent.
- **KTD10. Durability contract.**
  - An HTTP, CLI, or MCP edit returns success only after PostgreSQL commits it. Browser edits can appear optimistically. The UI shows "Saved" only when a persisted marker covers the edit. Engine sync acknowledgements do not establish durability (S1 RESULT.md).
  - For Yjs, append validated updates with actor and sequence to a PostgreSQL journal. Commit the update, grouping metadata, and operation progress together. Recover from the compacted state plus journal entries newer than its watermark. At seal, commit the compacted state and watermark before pruning covered entries. Keep Yjs GC on and omit deleted text and edit history from visitor data.
  - For boards, `TLSyncStorage` is synchronous (S2 RESULT.md). Persist full `RoomSnapshot` values with one writer per room. Coalesce browser edits and commit within 1 second during healthy storage. This bounds the healthy-storage hard-crash loss window for optimistic edits to 1 second. Slow or failed commits leave edits unsaved. Pause admission of new edits when the oldest unsaved edit reaches 1 second. Close the room on store failure or after 5 seconds dirty. An agent response waits for a snapshot commit that covers its changes, along with grouping and operation progress.
  - At startup, sweep orphaned open groups from committed state. Seal committed edits and close empty groups before admitting new writers. Verify a blocked commit, a hard kill before and after commit, and recovery by a fresh client on both adapters.

### Security

- Check the exact configured dashboard Origin at WebSocket upgrade. Use a loopback peer transport that sends the configured Origin and still authenticates with a ticket. Apply a pre-auth connection cap and timeout before allocating a room. Limit each artifact to 50 authorized connections and reserve owner seats within that cap.
- Mint Protected visitor tickets at `POST /api/v1/public/shares/{id}/live/tickets`. The visitor cookie has `Path=/api/v1/public/shares/{id}` in `apps/api/src/routes/shares.ts`. Mint Public visitor tickets by selector and rate-limit visitor issuance. Validate Latest share access before minting and consuming. Pinned views receive no live-room ticket.
- Both engines accept untrusted presence. Validate and stamp Hocuspocus awareness in `beforeHandleAwareness` and strip presence from tldraw view sessions. Visitors stay invisible. Only a server-authenticated agent peer may publish `kind: "agent"`.
- Send visitors an authorized read projection instead of raw engine history where practical. Limit the projection to the current authorized content and editor presence.

| Revocation trigger | Socket action |
|---|---|
| In-process share revoke, share or session expiry, or session budget exhausted | Recheck affected share or session authority and close invalid sockets within 5 seconds. Schedule expiry at the authority deadline. |
| In-process Trash, lock change, or credential revoke | Recheck affected sockets and close those that lost authority within 5 seconds. A lock change closes browser edit sockets that can no longer write. |
| Authority changes from another process, such as `shelf-admin` | Recheck every 60 seconds and close invalid sockets at that check. |


### Engine Choices

| Type | Engine | Shelf builds | Licenses to respect |
|---|---|---|---|
| `doc` | ProseMirror through Tiptap's MIT core: `@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret`, `@tiptap/markdown`. `docx` (MIT) exports DOCX. | Toolbar, menus, block UI, comments, history | Tiptap's Comments, Snapshots, and AI extensions are paid. Do not use them. BlockNote's `xl-*` packages are GPL-3.0. |
| `slides` | The doc engine with a slide node schema. reveal.js (MIT) presents. pptxgenjs (MIT) can export PPTX in this PR or a follow-up. | Slide layouts, the deck editor, presenter view | PPTist is AGPL-3.0. Polotno needs a license key. |
| `data` | Vega-Lite (BSD-3-Clause) for charts. react-grid-layout (MIT) for tiles. Arquero (BSD-3-Clause) for transforms. | Tile types, KPI cards, tables, a Shelf chart theme | Grafana is AGPL-3.0. Do not copy its schema or code. |
| `sheet` | IronCalc (`@ironcalc/wasm`) through the `SheetEngine` port. Run it in a Web Worker in the browser and a worker thread on the server. | Grid, Yjs cell model, range bindings, CSV and XLSX import and export | MIT OR Apache-2.0 |
| `board` | `tldraw`, `@tldraw/sync`, `@tldraw/sync-core`, tldraw's agent tooling | Storage adapter, asset uploads, theme mapping, key gating | The tldraw SDK license. Production needs a key bound to the domain. |

The sync server is Hocuspocus (MIT). Do not use `y-redis` (its author asks commercial users to buy a license) or `yhub` (AGPL). Multi-instance scaling is out of scope (see Risks).

Runtime dependencies must use MIT, Apache-2.0, BSD, ISC, or 0BSD, with the named tldraw SDK exception for boards. Build and test tools may also use MPL-2.0 when they stay out of distributed artifacts. Vite 8 pulls in MPL-2.0 `lightningcss` (S1 and S4 RESULT.md). CI checks the dependency classes separately and inspects the distributed image and browser bundles for build-only packages.

### High-Level Technical Design

```mermaid
flowchart LR
  subgraph Clients
    B[Owner browser<br/>apps/web editors]
    V[Visitor browser<br/>live viewer]
    A[Agent<br/>CLI / MCP / HTTP]
    O[Outpost workflow]
  end
  subgraph API[API process]
    T[Ticket service]
    G[WebSocket gateway]
    H[Hocuspocus<br/>doc, slides, data, sheet]
    L[TLSocketRoom<br/>board]
    P[Agent peers + pacing]
    E[Grouping service]
    S[Slot service]
  end
  DB[(PostgreSQL<br/>working state, update journal,<br/>groups, steps, slot versions)]
  CS[(Content storage<br/>sealed snapshots, assets,<br/>slot payloads)]
  B -->|ticket| T
  V -->|ticket| T
  B <-->|wss| G
  V <-->|wss, view| G
  G --> H
  G --> L
  A -->|HTTP| P
  P --> H
  P --> L
  O -->|push| S
  H --> E
  L --> E
  E -->|seal revision| CS
  E --> DB
  S --> DB
  S --> CS
  S -.->|slot vN ping| H
```

**Edit grouping timeline (F3 and AE2):**

```text
owner edits at   0s, 20s, 45s   -> idle until 165s seals revision 12
                                  one step: owner (3 edits)
owner edits at 230s
agent edits at 238s              -> agent starts 8s after the owner, inside
                                    the 15s handoff gap, so both share revision 13
                                  steps: owner (1 edit), agent (1 edit)
```

### Data Model

New tables, using the migrations that follow `0018`:

| Table | Purpose | Key columns |
|---|---|---|
| `shelf_live_artifacts` | Live type and settings for a live artifact | `artifact_id` (PK, FK), `live_type`, `edit_mode`, `engine_version`, `epoch` |
| `shelf_live_state` | Compacted Yjs state or committed board snapshot | `artifact_id`, `epoch`, `state` (bytea), `committed_sequence`, `compacted_through_sequence` (Yjs only), `updated_at` |
| `shelf_live_updates` | Append-only Yjs updates until compaction | `artifact_id`, `epoch`, `sequence`, `actor_id`, `update` (bytea), `created_at` |
| `shelf_live_edit_operations` | Idempotency and committed progress for paced edits | `artifact_id`, `epoch`, `actor_id`, `idempotency_key`, `request_hash`, `committed_progress`, `status` |
| `shelf_live_groups` | Open and sealed edit groups | `group_id`, `artifact_id`, `epoch`, `opened_at`, `last_edit_at`, `sealed_revision_id` (nullable) |
| `shelf_live_steps` | Steps inside a group | `step_id`, `group_id`, `actor_id`, `started_at`, `ended_at` |
| `shelf_live_slots` | Slot declarations | `artifact_id`, `slot_name`, `schema`, `mode`, `row_cap`, `retain_versions` |
| `shelf_live_slot_versions` | Pushed data | `artifact_id`, `slot_name`, `version`, `actor_id`, `idempotency_key`, `inline_rows` (jsonb, nullable), `content_id` (nullable), `row_count`, `created_at` |

`shelf_revisions` keeps its shape. Live and folder revisions reference the same `shelf-folder-manifest/v1` format.

The working default limits:

| Limit | Default |
|---|---|
| Engine state | 10 MiB per artifact |
| Inline slot payload | 256 KiB (larger payloads go to content storage) |
| Slot row cap | 10,000 rows |
| Slot versions kept | 50 |
| Uploaded board assets | 100 MiB per artifact |
| Authorized connections | 50 per artifact, including reserved owner seats |

### Contracts

**HTTP (`/api/v1`):**

| Method and path | Purpose |
|---|---|
| `POST /live/artifacts` | Create a live artifact with `liveType`, `title`, `description`, optional import content and slot declarations |
| `GET /live/artifacts/{id}/content?format=` | Read working state as `json`, `markdown`, or `tldr` |
| `POST /live/artifacts/{id}/edits` | Apply a batch of typed operations as an agent peer, with optional `status` text and a required idempotency key for paced edits |
| `POST /live/artifacts/{id}/checkpoint` | Seal the open group now |
| `PUT /live/artifacts/{id}/slots/{slot}` | Declare or change a slot |
| `POST /live/artifacts/{id}/slots/{slot}/versions` | Push data. Requires an idempotency key |
| `POST /live/artifacts/{id}/edit-mode` | Set `open` or `locked` |
| `POST /live/tickets` | Get a WebSocket ticket using a session or access credential |
| `POST /public/shares/{id}/live/tickets` | Get a Protected Latest visitor ticket using the share-scoped cookie |
| `POST /public/shares/by-selector/{selector}/live/tickets` | Get a Public Latest visitor ticket by selector |
| `GET /live/connect` | WebSocket upgrade |

The typed operations use stable IDs, never positions:

| Type | Operations |
|---|---|
| `doc` | `insertBlock`, `replaceBlock`, `deleteBlock`, `replaceText` (search and replace inside a block) |
| `slides` | `addSlide`, `updateSlide`, `moveSlide`, `deleteSlide` |
| `data` | `upsertTile`, `deleteTile`, `setLayout` |
| `board` | `createShapes`, `updateShapes`, `deleteShapes`, `connect` |

**New credential actions:** `live.edit` (create, edit, checkpoint, edit mode) and `live.push` (slot pushes only, for feeders). They sit next to `file.publish` and `revision.read`.

**CLI:**

```sh
shelf live create --type doc --title "Weekly report" --description "..." [--from ./report.md]
shelf live read --artifact art_... --format markdown
shelf live edit --artifact art_... --ops ./ops.json --status "Updating the summary" --idempotency-key summary-update
shelf live checkpoint --artifact art_...
shelf live slots set --artifact art_... --slot revenue --schema ./schema.json --mode replace
shelf live push --artifact art_... --slot revenue --file ./rows.json [--idempotency-key k]
shelf live export --artifact art_... --format docx --output ./report.docx
shelf live lock --artifact art_...
shelf mcp serve
```

`shelf mcp serve` runs a stdio MCP server that uses the active profile. It exposes one tool per operation family. The CLI's error envelope and exit codes apply unchanged.

**New error codes:** `LIVE_TYPE_UNAVAILABLE` (exit `5`, for example a board without a tldraw key), `LIVE_ARTIFACT_LOCKED` (exit `5`), `LIVE_EDIT_CONFLICT` (exit `5`, with committed progress), `LIVE_STATE_TOO_LARGE` (exit `5`).

### Comments

Live comment anchors are deferred. Revision anchors keep T12's rules. A later change can record the current revision when a thread starts and add a live anchor alongside it:

| Type | Live anchor |
|---|---|
| `doc` and `slides` | A Yjs relative position range |
| `data` | Tile ID |
| `board` | tldraw shape ID |

When the anchored content is deleted or the anchor belongs to an earlier document epoch, the thread would show as outdated, as T12 already does for revision-bound anchors.

### Configuration

| Setting | Purpose |
|---|---|
| `SHELF_TLDRAW_LICENSE_KEY` | Enables the `board` type. The API serves it to the web app for the tldraw editor. It is not a secret, because tldraw validates it in the browser, but it is bound to the operator's domain. |
| `SHELF_LIVE_IDLE_SECONDS`, `SHELF_LIVE_MAX_GROUP_MINUTES`, `SHELF_LIVE_HANDOFF_SECONDS` | Positive whole numbers within the Node timer limit. Defaults are 120 seconds idle, 30 minutes maximum, and 15 seconds for handoff (LR6). |
| `SHELF_LIVE_AGENT_PACING` | `auto` (default: pace only with viewers), `always`, or `off`. |
| `SHELF_LIVE_BOARD_ASSET_MAX_BYTES` | Total bytes of uploaded assets per board. Defaults to 100 MiB. |

### System-Wide Impact

- **Self-hosting:** the reverse proxy must pass WebSocket upgrades and redact any board query-string ticket. Add the requirements and a check to `docs/operations/self-hosting.md`.
- **Backup (T5c):** stop write and room admissions, drain in-flight work, seal all open groups, then dump PostgreSQL and archive local content. Keep admissions closed until the backup finishes.
- **Inventory (T5b and T5c):** register every retained sealed snapshot, slot payload, and board asset before it becomes reachable. Extend `packages/postgres/src/content-inventory.ts`, which currently reads revisions and revision entries. Use the same inventory for backup, reconciliation, and purge reference checks.
- **Retention (D13):** the retention job reads live activity timestamps (LR5).
- **OpenAPI and contracts:** new schemas in `packages/contracts`. Regenerate the OpenAPI document.
- **Bundle size:** each editor loads lazily for its own type. The dashboard bundle does not grow for file and folder users.

### Risks and Reversal Triggers

| Risk | Mitigation or trigger |
|---|---|
| A board loses optimistic edits during a hard crash | Test the KTD10 loss window, dirty deadline, and restart recovery before shipping boards. |
| The tldraw hobby license does not cover sync | Resolve Q2 before U9. If it does not cover sync, boards for hobby keys work single-editor only. |
| Yjs working state grows | Compact the journal at seal, keep GC on, store dashboard specs separately from pushed data, and enforce `LIVE_STATE_TOO_LARGE`. |
| Sealed revisions grow storage use | Skip unchanged content hashes. Enforce size limits on edits and uploads before seal. Measure storage growth during dogfooding. |
| A single process limits scale | Accept for v1 under T5a. A later multi-instance design needs per-document routing or PostgreSQL `LISTEN/NOTIFY`, not `y-redis`. |
| Agent pacing slows automations | The default paces Yjs edits with viewers present. Set `SHELF_LIVE_AGENT_PACING=off` to batch edits regardless of viewers. |

### Spike results

- **S1 RESULT.md:** Fastify’s WebSocket plugin passed sync and ticket tests. A client received a sync acknowledgement while PostgreSQL was blocked, then lost the edit after SIGKILL. KTD10 requires a persisted marker.
- **S2 RESULT.md:** Two browsers saw board changes, and a fresh room loaded a committed PostgreSQL snapshot. Server-side edits worked through `room.storage.transaction()`. Agent canvas presence and the production authorization path still need checks.
- **S3 RESULT.md:** IronCalc passed 100 curated probes and a synthetic 100,000-cell workbook check. The Formula.js adapter passed 91 probes and failed the diamond dependency test.
- **[S3b RESULT-S3B.md](https://github.com/amitray007/shelf/blob/spike/live-s3b-sheet-engines/prototypes/live-artifacts/s3-sheet-engine/RESULT-S3B.md):** xlcalc, Formualizer, IronCalc, and Univer each passed all 100 probes. The spike recommended xlcalc for the next prototype. The owner selected IronCalc for v1 (Q1).
- **S4 RESULT.md:** Two Chromium contexts saw a paced agent edit and cursor from a loopback provider. A direct connection needed an awareness bridge. The spike did not establish PostgreSQL durability.

### Sequencing

1. **Docs:** Build the first end-to-end slice using only the foundation needed for it. Before editor UI work, test grouping and gateway units against both engine adapters. Create a doc, edit it in the browser and as an agent, verify save and hard-crash recovery, restore into a new epoch, and open and revoke a Latest share.
2. **Data:** Ship dashboards with replace-mode pushes first. Append mode may follow in a separate PR.
3. **Boards:** Gate shipping on durability, authorization, and agent presence checks. Use the Shelf presence bar if the two-browser agent canvas cursor check fails.
4. **Slides:** Ship editing and HTML presenting on the doc engine. PPTX export may follow.
5. **Sheets:** Ship the IronCalc-backed editor after slides.

---

## Implementation Units

### U1. Update the contract and decision records

Apply the Contract Changes table to the Product Contract and the Decision Register. Record KTD1-KTD10 as new technical decisions. Check: the records review clean with Amit.

### U2. Add the live contracts

Add live types, operations, slot schemas, tickets, error codes, and credential actions to `packages/contracts`. Regenerate OpenAPI. Check: contract tests and the OpenAPI snapshot.

### U3. Add live persistence

Add migrations and repositories for the live tables in `packages/postgres`. Persist edit progress for idempotent retries. Check PostgreSQL journal replay, watermark compaction, epoch changes, idempotent slot pushes, and content inventory.

### U4. Add sealing, grouping, and steps

Add the grouping service and reuse the T9 folder-manifest sealer in `packages/core`. Check every LR6 trigger, AE2, F3, unchanged-content seals, and reconciliation over sealed snapshots. Cover both adapters before editor UI work.

### U5. Add tickets and the WebSocket gateway

Add the ticket endpoint, the WebSocket route, periodic rechecks, and revocation-driven disconnects in `apps/api`. Test both adapters before editor UI work. Cover each authority type, Origin, admission limits, presence enforcement, stale epochs, and both AE3 deadlines.

### U6. Add the design token export and the live viewer shell

Export the tokens from `apps/web/src/styles.css` as typed values, and add the adapters. Add the live viewer shell with presence display, lazy editor loading, and a read-only mode for visitors. Run component tests and check same-origin `wss:` in Chromium and WebKit under the dashboard CSP.

### U7. Ship `doc` with agent editing

Add the Hocuspocus integration, the doc editor UI, the doc operations, agent peers with pacing, CLI `shelf live` commands, `shelf mcp serve`, and Markdown and DOCX export. Check the first milestone end to end, including F2, AE6, and KTD10 recovery.

### U8. Ship `data` with slots

Add slot declaration and push, the stateless slot ping, Vega-Lite tiles with the Shelf theme, the grid layout, and immutable slot payloads for pinned revisions. Add an Outpost example workflow to the docs. Check: F1, AE1, and AE4. If append mode ships in this PR, check its row cap and idempotency too.

### U9. Ship `board`

Add `TLSocketRoom` rooms, PostgreSQL room storage, asset uploads to content storage, key gating, theme mapping, and board operations for agents. Check F4, KTD10 recovery, gateway authorization, and the production key gate. In two browsers, verify the agent canvas cursor or the Shelf presence bar fallback.

### U10. Ship `slides`

Add the slide schema on the doc engine, the layouts, the deck editor, the reveal.js presenter, and HTML export. Check the deck round-trip and HTML presenting. If PPTX export ships in this PR, check that export too.

### U11. Ship `sheet`

Add the grid, Yjs cell model, range bindings, and CSV and XLSX import and export after U10. Implement `SheetEngine` with IronCalc in the browser and server workers. Enforce the LR18 cell cap and stable row and column IDs. Keep deletion disabled until formula reference behavior is defined and tested. Check recalculation after concurrent edits, read-only bound cells, and round trips with real XLSX files.

### U12. Update self-hosting and agent docs

Update the proxy and backup steps in `docs/operations/self-hosting.md`, the live commands in `AGENTS.md`, and the MCP setup. Check: a fresh Compose install that runs F1-F4.

## Verification Contract

- In WebKit, verify that the sheet editor starts the IronCalc Web Worker under the deployed dashboard CSP and recalculates a formula after a cell edit.
- Every unit runs its focused tests locally. CI runs the full suite.
- Browser checks cover Chromium and WebKit, the same browsers as the existing qualification. Verify a same-origin `wss:` connection in WebKit under the dashboard CSP.
- Security checks:
  - Reject expired, replayed, revoked, wrong-artifact, wrong-engine, and stale-epoch tickets. Reject mismatched Origins. Verify the pre-auth cap, visitor rate limits, and reserved owner seats.
  - Reject visitor edits and presence on both engines, including forged agent identity. Check that pinned views receive no ticket and that board ticket values stay out of app and proxy logs.
  - Verify the 5-second in-process and 60-second cross-process revocation deadlines.
  - A locked artifact rejects browser edits.
  - Slot pushes require `live.push` or `live.edit`.
- Block PostgreSQL commits and verify that agent success and the browser’s "Saved" marker wait. Kill the process before and after commit and verify recovery from a fresh client for each engine. Check the board dirty deadline and orphan group sweep. Restore into a new epoch and reject an old client’s writes.
- Run AE5 on the T5c host-native profile, including retained slot payloads and board assets. Verify that AE1 holds after slot history evicts the source version.
- Audit build/test and runtime license classes in CI and inspect the distributed image and browser bundles.

## Definition of Done

- The Product Contract and the Decision Register reflect this plan.
- The five v1 types pass their flows and acceptance examples.
- File and folder behavior, the renderer, and the existing CLI contract are unchanged, and their tests still pass.
- `AGENTS.md` documents the live commands and the MCP server.

## Sources and Verification Status

Verified in this repository on 2026-11-29:

- No WebSocket, SSE, or CRDT dependencies exist.
- The API runs Fastify 5.12.5.
- The web stack is React 19, Vite 8, Tailwind 4, and Kumo.
- Credential actions are `file.publish` and `revision.read`.
- The dashboard CSP has `connect-src 'self'`.
- Compose runs one API process and one renderer process.

References from web research on 2026-11-29. See [Spike results](#spike-results) for prototype checks.

- [Hocuspocus](https://tiptap.dev/docs/hocuspocus/server/usage) is MIT and offers direct connections. Its [Redis extension](https://tiptap.dev/docs/hocuspocus/server/extensions/redis) is MIT.
- Paid Tiptap features are listed in the [feature comparison](https://tiptap.dev/feature-comparison).
- tldraw sync and `TLSocketRoom`: [sync docs](https://tldraw.dev/docs/sync), [TLSocketRoom](https://tldraw.dev/reference/sync-core/TLSocketRoom).
- tldraw licensing: [license key](https://tldraw.dev/sdk-features/license-key), [hobby license](https://tldraw.dev/get-a-license/hobby), [SDK license](https://tldraw.dev/legal/tldraw-license).
- Univer's paid features are listed in [Univer Pro](https://docs.univer.ai/guides/pro). HyperFormula is GPL-3.0 per its [licensing guide](https://hyperformula.handsontable.com/docs/guide/licensing).
- [IronCalc](https://github.com/ironcalc/IronCalc) is MIT OR Apache-2.0 and calls itself early-stage. S3 measured curated probes. Broader compatibility remains open.
- SheetJS CE distribution: [license page](https://docs.sheetjs.com/docs/miscellany/license).
- Yjs growth guidance: [Liveblocks best practices](https://liveblocks.io/guides/yjs-best-practices-and-tips).
- [BlockNote](https://github.com/TypeCellOS/BlockNote) licensing is in its `LICENSE.txt`.
- [Vega-Lite](https://github.com/vega/vega-lite), [Arquero](https://github.com/uwdata/arquero), react-grid-layout, reveal.js, pptxgenjs, and `docx` licenses come from npm and GitHub metadata.

Unverified, so check before building:

- Shelf’s committed save and recovery path for both engines, including the board loss window.
- The headless board agent cursor in two browsers and the production-origin key gate.
- Whether react-grid-layout works with React 19.
- Whether the tldraw hobby license covers sync (Q2).
