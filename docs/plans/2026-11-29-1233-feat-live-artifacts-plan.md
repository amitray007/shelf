---
title: Live Artifacts - Plan
type: feat
date: 2026-11-29
topic: live-artifacts
artifact_contract: ce-unified-plan/v1
artifact_readiness: draft
product_contract_source: session
execution: code
---

# Live Artifacts - Plan

## Goal Capsule

- **Objective:** Shelf hosts live artifacts that people and agents edit together in real time and that update from data that automations push in. There are five live types: documents, sheets, slides, data dashboards, and whiteboards.
- **Means:** Add a `live` artifact kind. Live artifacts have mutable working state that syncs over WebSockets. Shelf seals that state into ordinary immutable revisions at grouped edit boundaries.
- **Product authority:** This plan proposes changes to the [Product Contract](2026-08-17-0030-feat-shelf-product-plan.md). The Product Contract still owns behavior until it is updated. See [Contract changes](#contract-changes).
- **Execution profile:** A cross-cutting feature across contracts, core, persistence, API, CLI, web, and self-host operations. Four spikes come first, and their results can change this plan.
- **Stop conditions:**
  - Stop if a live revision cannot be sealed as immutable bytes that the existing backup, reconciliation, and purge paths accept unchanged.
  - Stop if a WebSocket connection can outlive the revocation of its credential or share.
  - Stop if a whiteboard renders without an operator-supplied tldraw license key on a production origin.
- **Readiness:** Draft. The sheet engine is undecided, the four spikes have not run, and the contract changes are not yet approved.

---

## Product Contract

### Summary

A live artifact is an artifact whose content people and agents edit in place, instead of publishing files.
Everyone who has the artifact open sees the edits as they happen. Agents show a named cursor while they work.
Shelf groups the edits into revisions, so history shows a few meaningful steps instead of every keystroke.
Data dashboards, and the sheet ranges and document charts bound to data, update when an automation pushes new data.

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
- **Agents are visible collaborators** (session-settled: user-directed). An agent has its own cursor, selection, and status, and viewers see them live. Governs LR10-LR12.
- **Data comes in by push, not pull** (session-settled: user-directed, Outpost as the feeder). Outpost or another automation calls APIs and MCP tools and pushes the results into named data slots. Shelf never stores third-party API or MCP credentials. Governs LR13-LR16.
- **Whiteboards use tldraw only, and only with an operator key** (session-settled: user-directed). Shelf uses the `tldraw` editor and UI with tldraw sync, and has no fallback whiteboard. Without a configured key, the whiteboard type is unavailable. Shelf never ships a key and never interferes with tldraw's key check. Governs LR19-LR20.
- **Shelf builds the editor interfaces on headless engines** (session-settled: user-directed, for design consistency). Documents, slides, sheets, and dashboards use Shelf's own UI over engines that have no UI. Whiteboards keep tldraw's UI and only take Shelf's theme. Governs LR21.

### Actors

- **Owner:** the human owner of the installation (W1). Creates, edits, shares, locks, and restores live artifacts.
- **Agent:** an actor that uses a Shelf access credential through the CLI, the MCP server, or the HTTP API. Edits live artifacts and pushes slot data.
- **Feeder:** an agent credential that only pushes slot data, typically an Outpost workflow.
- **Visitor:** a share-link holder. Views live state and comments where the share policy allows it.

### Requirements

**Model and lifecycle**

- **LR1.** An artifact has kind `file`, `folder`, or `live`. A live artifact has exactly one live type: `doc`, `sheet`, `slides`, `data`, or `board`. The live type is fixed at creation.
- **LR2.** Live artifacts keep every existing artifact behavior: rename, shares, Latest and pinned targets, retention, Trash, recovery, comments, and provenance.
- **LR3.** A live artifact has an edit mode, `open` or `locked`. `open` allows interactive edits from the owner's browser and from agents. `locked` rejects interactive browser edits, but agents with the `live.edit` grant and slot pushes still work. Locked mode suits dashboards that an agent maintains.
- **LR4.** A Latest share shows the live working state and updates while open. A pinned share shows one sealed revision and never changes. A pinned data dashboard shows the slot data versions recorded in that revision.
- **LR5.** Live editing and slot pushes count as activity for automatic retention. An automatic live artifact enters the 30-day grace period only after 30 days with no edit, no push, and no active custom share.

**Revisions and edit grouping**

- **LR6.** Every live edit belongs to an open edit group. Shelf seals the group into one immutable revision when any of these happens:
  - The artifact has no edits for the idle gap (default 120 seconds).
  - The group has been open for the maximum window (default 30 minutes).
  - A different actor starts editing after the current actor has been quiet for the handoff gap (default 15 seconds).
  - An agent sends an explicit checkpoint.
  - The last editor disconnects.
- **LR7.** A sealed revision records its contributors in order of first edit. When two actors edit within the handoff gap of each other, they share one revision and both appear as contributors.
- **LR8.** A revision keeps its steps: one step for each continuous run by one actor, with a timestamp and actor. History lists revisions, and a reader can expand a revision into its steps. Readers can preview a step for 30 days. After that, Shelf compacts the step snapshots and keeps the step list.
- **LR9.** Restore creates a new revision whose content matches the chosen revision, as D4 and W5 require. Open editors see the restore arrive as one live change.

**Presence and agents**

- **LR10.** Every connected editor and viewer of a live artifact sees the cursors, selections, and names of connected editors. Visitors are not shown to anyone in v1.
- **LR11.** An agent shows a cursor, selection, display name, and short status text, such as "Updating the revenue table". The agent's presence uses a distinct agent style, so viewers never mistake it for a person.
- **LR12.** When at least one viewer is connected, Shelf paces agent edits, so viewers can follow them. The cursor moves to the target before each edit, and edits apply at a visible rate. When no viewer is connected, edits apply at once.

**Data slots**

- **LR13.** A live artifact declares named data slots. Each slot has a JSON Schema, a mode (`replace` or `append`), a row cap, and a version retention count.
- **LR14.** A push creates a new slot version, validated against the slot schema. An invalid push fails, and viewers keep the last good version.
- **LR15.** Open viewers learn about a new slot version within 2 seconds and render it without a page reload.
- **LR16.** Shelf never fetches data from third-party URLs and never stores third-party API or MCP credentials.

**Types**

- **LR17.** `doc`: rich text with headings, lists, tables, code, images, links, and embedded charts bound to data slots. Imports Markdown. Exports Markdown and DOCX.
- **LR18.** `sheet`: a grid with formulas. Ranges can be bound to data slots, and bound cells are read-only. Imports CSV and XLSX. Exports CSV and XLSX.
- **LR19.** `board`: a tldraw whiteboard with tldraw's own tools and UI. Exports `.tldr`, SVG, and PNG.
- **LR20.** The `board` type is available only when the operator sets a tldraw license key. Without a key, Shelf hides the type, rejects its creation with `INVALID_REQUEST`, and shows a "whiteboards need a tldraw license key" state for existing boards.
- **LR21.** `slides`: an ordered deck of slides built from layouts that hold text, images, and charts bound to data slots. Presents in the browser. Exports PPTX and HTML.
- **LR22.** `data`: a dashboard of tiles (chart, KPI, table, text) laid out on a grid. Each tile reads one data slot.
- **LR23.** All types except `board` use Shelf's interface components and design tokens. `board` takes Shelf's theme colors and fonts through tldraw's theming.

**Agent surface**

- **LR24.** The CLI and the HTTP API expose create, read, edit, checkpoint, push, and export for every live type, under the existing machine contract: one JSON document on success and the error envelope on failure.
- **LR25.** Shelf ships an MCP server that exposes the same operations as typed tools, so any MCP-capable agent, including through Outpost, can edit live artifacts without the CLI.

### Key Flows

**F1. A scheduled dashboard.** An Outpost trigger runs every 15 minutes. It calls the MCP tools it needs and builds rows that match the slot schema. Then it runs `shelf live push --artifact art_... --slot revenue --file rows.json`. Shelf validates the rows, stores slot version 43, and pings open viewers. A visitor on the Latest link sees the charts redraw.

**F2. An agent edits while the owner watches.** The owner opens a live doc. An agent calls `live_doc_edit` through MCP. The agent's cursor appears with the status "Rewriting the summary", moves to the summary section, and replaces the text at a visible pace. The agent sends a checkpoint, and history shows one new revision with one step by the agent.

**F3. Grouped human edits.** The owner makes three edits within a minute, pauses for three minutes, then makes one more edit. History shows two revisions. The first has three steps, all by the owner.

**F4. A whiteboard without a key.** An operator has not set the tldraw key. The create menu has no whiteboard type. `shelf live create --type board` fails with exit `5` and the message that whiteboards need a tldraw license key.

### Acceptance Examples

- **AE1.** A pinned share of revision 7 of a data dashboard still shows slot version 41 after versions 42 and 43 arrive.
- **AE2.** An agent and the owner type in the same doc within 10 seconds of each other. The result is one revision with both as contributors.
- **AE3.** Revoking a share closes every live connection opened through that share within 5 seconds.
- **AE4.** A push that violates the slot schema fails with `INVALID_REQUEST` at exit `5` and the failing field in `details`. Viewers keep showing the previous version.
- **AE5.** A backup made while an artifact has an open edit group restores to the last sealed revision, and the restored installation passes reconciliation.
- **AE6.** With no viewers connected, an agent's 200-cell sheet update applies in one transaction. With one viewer connected, the same update is paced and visible.

### Scope Boundaries

**In scope:** the five live types, grouped revisions, human and agent presence, push data slots, the CLI, the HTTP API, the MCP server, the shared design tokens, and the self-host changes they need.

**Out of scope for v1:**

- Visitors editing through share links, and editor links in general.
- Pull data sources, where Shelf fetches URLs on a schedule.
- More than one human user. W1 still applies.
- Offline editing in the browser.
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
| T6 and W6 (active content isolation) | No change. Live editors are Shelf code in the web app, not artifact content. |
| Deferred "Real-time viewer updates" | Bring it into scope for the `live` kind only. |

### Outstanding Questions

- **Q1.** Which sheet formula engine: IronCalc or Formula.js with Shelf's own dependency graph? Spike S3 decides.
- **Q2.** Does the tldraw hobby license cover tldraw sync for a self-hosted installation? Ask tldraw before U9.
- **Q3.** Should a later release allow editor share links for visitors?
- **Q4.** Are the grouping defaults (120 s idle, 30 min window, 15 s handoff) right? Tune them after dogfooding.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. A live revision is a folder-shaped snapshot.** Sealing writes a `shelf-live-snapshot/v1` manifest over sealed objects, reusing T9: `state.bin` (engine state), `content.json` (a canonical, engine-neutral export), `slots.json` (slot version references), and `assets/*`. Backup, reconciliation, tree reads, downloads, and purge then work unchanged.
- **KTD2. Working state lives outside the revision path.** New tables hold the current engine state, the open edit group, and the step log. Working state is not a revision, and backup records only sealed revisions (AE5).
- **KTD3. Two sync engines behind one gateway.**
  - Yjs with an embedded Hocuspocus server syncs `doc`, `sheet`, `slides`, and `data`.
  - tldraw sync (`TLSocketRoom` from `@tldraw/sync-core`) syncs `board`.
  - Both attach to one WebSocket route in the existing API process. Both share one ticket check, one revocation path, and one grouping service.
- **KTD4. Short-lived tickets authenticate WebSockets.**
  - A client first calls `POST /api/v1/live/tickets` with its normal credential: a cookie session, a bearer token, or a share viewer token.
  - The ticket is single-use, lasts 60 seconds, and is bound to one artifact, one actor, and one permission (`view` or `edit`).
  - The ticket travels in the first protocol message where the engine allows it, and in the query string only where it does not.
  - Shelf rechecks the underlying credential or share every 60 seconds and on every revocation event, and closes the connection when the check fails.
- **KTD5. Slot data stays out of the CRDT document.**
  - Slot versions live in PostgreSQL. Large payloads go to content storage as sealed objects.
  - The shared document holds only slot declarations, specs, and layout.
  - New versions reach viewers as a stateless message, "slot X is now vN", that adds no CRDT history. Viewers then fetch the data over HTTP.
- **KTD6. Agents edit through server-side peers.**
  - API, CLI, and MCP edits run inside the API process as a server-side peer: a Hocuspocus direct connection for Yjs types, and a server-side store update for boards.
  - Each peer publishes awareness state `{ kind: "agent", actorId, name, status, cursor }`.
  - A pacing layer delays and spaces edits when viewers are connected (LR12).
- **KTD7. Grouping is one server-side service.** Every engine reports updates with actor and time to the grouping service. The service owns the open group, the step boundaries, and sealing (LR6-LR8). Engines do not seal anything themselves.
- **KTD8. Interfaces are Shelf code on headless engines.** The editors live in `apps/web` under the dashboard CSP. That CSP already allows `connect-src 'self'` (`apps/api/src/web-app.ts:35`), and needs a check for `wss:` on the same origin. The active-HTML renderer is not involved.
- **KTD9. One design token source.** Shelf's tokens, today the CSS custom properties in `apps/web/src/styles.css`, are exported once as typed values. Adapters map them to the editor styles, the Vega-Lite `config`, the slide theme, and tldraw's theme. Every type stays visually consistent.

### Engine Choices

| Type | Engine | Shelf builds | Licenses to respect |
|---|---|---|---|
| `doc` | ProseMirror through Tiptap's MIT core: `@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret`, `@tiptap/markdown`. `docx` (MIT) exports DOCX. | Toolbar, menus, block UI, comments, history | Tiptap's Comments, Snapshots, and AI extensions are paid. Do not use them. BlockNote's `xl-*` packages are GPL-3.0. |
| `sheet` | A Yjs cell model plus a formula engine: IronCalc (MIT OR Apache-2.0, WASM) or Formula.js (MIT). SheetJS CE comes from the SheetJS CDN, not npm. | The grid, selection, editing, and formatting UI | Univer's collaboration and import/export packages are commercial. HyperFormula is GPL-3.0. Handsontable is not permissive. |
| `slides` | The doc engine with a slide node schema. reveal.js (MIT) presents. pptxgenjs (MIT) exports PPTX. | Slide layouts, the deck editor, presenter view | PPTist is AGPL-3.0. Polotno needs a license key. |
| `data` | Vega-Lite (BSD-3-Clause) for charts. react-grid-layout (MIT) for tiles. Arquero (BSD-3-Clause) for transforms. | Tile types, KPI cards, tables, a Shelf chart theme | Grafana is AGPL-3.0. Do not copy its schema or code. |
| `board` | `tldraw`, `@tldraw/sync`, `@tldraw/sync-core`, tldraw's agent tooling | Storage adapter, asset uploads, theme mapping, key gating | The tldraw SDK license. Production needs a key bound to the domain. |

The sync server is Hocuspocus (MIT). Do not use `y-redis` (its author asks commercial users to buy a license) or `yhub` (AGPL). Multi-instance scaling is out of scope (see Risks).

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
    H[Hocuspocus<br/>doc, sheet, slides, data]
    L[TLSocketRoom<br/>board]
    P[Agent peers + pacing]
    E[Grouping service]
    S[Slot service]
  end
  DB[(PostgreSQL<br/>working state, groups,<br/>steps, slot versions)]
  CS[(Content storage<br/>sealed snapshots, assets,<br/>large slot payloads)]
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
                                  steps: owner (3 edits)
owner edits at 230s
agent edits at 238s              -> agent starts 8s after the owner, inside
                                    the 15s handoff gap, so both share revision 13
                                  steps: owner (1 edit), agent (1 edit)
```

### Data Model

New tables, using the migrations that follow `0016`:

| Table | Purpose | Key columns |
|---|---|---|
| `shelf_live_artifacts` | Live type and settings for a live artifact | `artifact_id` (PK, FK), `live_type`, `edit_mode`, `engine_version` |
| `shelf_live_state` | Current engine state, compacted | `artifact_id`, `state` (bytea), `state_vector`, `updated_at` |
| `shelf_live_groups` | Open and sealed edit groups | `group_id`, `artifact_id`, `opened_at`, `last_edit_at`, `sealed_revision_id` (nullable) |
| `shelf_live_steps` | Steps inside a group | `step_id`, `group_id`, `actor_id`, `started_at`, `ended_at`, `snapshot_ref` (nullable after compaction) |
| `shelf_live_slots` | Slot declarations | `artifact_id`, `slot_name`, `schema`, `mode`, `row_cap`, `retain_versions` |
| `shelf_live_slot_versions` | Pushed data | `artifact_id`, `slot_name`, `version`, `actor_id`, `idempotency_key`, `inline_rows` (jsonb, nullable), `content_id` (nullable), `row_count`, `created_at` |

`shelf_revisions` keeps its shape. A live revision references a `shelf-live-snapshot/v1` manifest, the same way a folder revision references its folder manifest.

The working default limits:

| Limit | Default |
|---|---|
| Engine state | 10 MiB per artifact |
| Sheet cells | 100,000 |
| Inline slot payload | 256 KiB (larger payloads go to content storage) |
| Slot row cap | 10,000 rows |
| Slot versions kept | 50 |
| Connections | 50 per artifact |

### Contracts

**HTTP (`/api/v1`):**

| Method and path | Purpose |
|---|---|
| `POST /live/artifacts` | Create a live artifact with `liveType`, `title`, `description`, optional import content and slot declarations |
| `GET /live/artifacts/{id}/content?format=` | Read working state as `json`, `markdown`, `csv`, or `tldr` |
| `POST /live/artifacts/{id}/edits` | Apply a batch of typed operations as an agent peer, with optional `status` text |
| `POST /live/artifacts/{id}/checkpoint` | Seal the open group now |
| `PUT /live/artifacts/{id}/slots/{slot}` | Declare or change a slot |
| `POST /live/artifacts/{id}/slots/{slot}/versions` | Push data. Requires an idempotency key |
| `POST /live/artifacts/{id}/edit-mode` | Set `open` or `locked` |
| `POST /live/tickets` | Get a WebSocket ticket |
| `GET /live/connect` | WebSocket upgrade |

The typed operations use stable IDs, never positions:

| Type | Operations |
|---|---|
| `doc` | `insertBlock`, `replaceBlock`, `deleteBlock`, `replaceText` (search and replace inside a block) |
| `sheet` | `setCells`, `insertRows`, `deleteRows`, `bindRange` |
| `slides` | `addSlide`, `updateSlide`, `moveSlide`, `deleteSlide` |
| `data` | `upsertTile`, `deleteTile`, `setLayout` |
| `board` | `createShapes`, `updateShapes`, `deleteShapes`, `connect` |

**New credential actions:** `live.edit` (create, edit, checkpoint, edit mode) and `live.push` (slot pushes only, for feeders). They sit next to `file.publish` and `revision.read`.

**CLI:**

```sh
shelf live create --type doc --title "Weekly report" --description "..." [--from ./report.md]
shelf live read --artifact art_... --format markdown
shelf live edit --artifact art_... --ops ./ops.json --status "Updating the summary"
shelf live checkpoint --artifact art_...
shelf live slots set --artifact art_... --slot revenue --schema ./schema.json --mode replace
shelf live push --artifact art_... --slot revenue --file ./rows.json [--idempotency-key k]
shelf live export --artifact art_... --format docx --output ./report.docx
shelf live lock --artifact art_...
shelf mcp serve
```

`shelf mcp serve` runs a stdio MCP server that uses the active profile. It exposes one tool per operation family. The CLI's error envelope and exit codes apply unchanged.

**New error codes:** `LIVE_TYPE_UNAVAILABLE` (exit `5`, for example a board without a tldraw key), `LIVE_ARTIFACT_LOCKED` (exit `4`), `SLOT_SCHEMA_VIOLATION` (exit `5`), `LIVE_STATE_TOO_LARGE` (exit `5`).

### Comments

Live comment threads keep T12's rules, and add a live anchor beside the existing revision anchor. Each thread records the revision that was current when it was created:

| Type | Live anchor |
|---|---|
| `doc` and `slides` | A Yjs relative position range |
| `sheet` | Cell ID |
| `data` | Tile ID |
| `board` | tldraw shape ID |

When the anchored content is deleted, the thread shows as outdated, as T12 already does for revision-bound anchors.

### Configuration

| Setting | Purpose |
|---|---|
| `SHELF_TLDRAW_LICENSE_KEY` | Enables the `board` type. The API serves it to the web app for the tldraw editor. It is not a secret, because tldraw validates it in the browser, but it is bound to the operator's domain. |
| `SHELF_LIVE_IDLE_SECONDS`, `SHELF_LIVE_MAX_GROUP_MINUTES`, `SHELF_LIVE_HANDOFF_SECONDS` | Grouping defaults (LR6). |
| `SHELF_LIVE_AGENT_PACING` | `auto` (default: pace only with viewers), `always`, or `off`. |

### System-Wide Impact

- **Self-hosting:** the reverse proxy must pass WebSocket upgrades. Traefik and Caddy both do this. Add the requirement and a check to `docs/operations/self-hosting.md`.
- **Backup (T5c):** an offline backup runs with no active writers, so no group is open. The operator procedure gains one step: run `shelf-admin live seal-all` before backup.
- **Reconciliation (T5b):** sealed snapshots and slot payloads are ordinary sealed objects, so there is no change.
- **Retention (D13):** the retention job reads live activity timestamps (LR5).
- **OpenAPI and contracts:** new schemas in `packages/contracts`. Regenerate the OpenAPI document.
- **Bundle size:** each editor loads lazily for its own type. The dashboard bundle does not grow for file and folder users.

### Risks and Reversal Triggers

| Risk | Mitigation or trigger |
|---|---|
| Hocuspocus does not attach cleanly to Fastify 5's WebSocket handling | Spike S1. Fallback: run Hocuspocus on its own port in the same process, behind the same proxy. |
| tldraw's Node sync example is a reference, not production code | Spike S2 hardens storage, reconnect, and room unload before U9. |
| The tldraw hobby license does not cover sync | Q2. If it does not, boards for hobby keys work single-editor only. |
| Yjs documents grow without bound | Compact on every seal. Store only inputs in sheets and only specs in dashboards (KTD5). Enforce `LIVE_STATE_TOO_LARGE`. |
| The sheet engine lacks coverage or speed | Spike S3. A shortfall in both engines can move sheets out of v1. |
| A single process limits scale | Accept for v1 under T5a. A later multi-instance design needs per-document routing or PostgreSQL `LISTEN/NOTIFY`, not `y-redis`. |
| Agent pacing slows automations | Pacing applies only with viewers present, and `SHELF_LIVE_AGENT_PACING=off` disables it. |

### Sequencing

1. **Spikes (S1-S4)**, each a throwaway branch with a written result:
   - **S1:** Hocuspocus embedded in the Fastify 5 API with PostgreSQL persistence and ticket auth.
   - **S2:** `TLSocketRoom` in Node with PostgreSQL storage, reconnect, and server-side store edits.
   - **S3:** IronCalc against Formula.js on 100,000 cells, measuring function coverage, recalculation time, and headless use in Node.
   - **S4:** an agent peer with awareness and pacing, viewed in two browsers.
2. **Foundation:** U1-U6.
3. **Docs**, then **data**, then **board**, then **slides**, then **sheets**. Docs proves editing and agents. Data proves slots and Outpost. Board reuses the gateway with the second engine. Slides reuses the doc engine. Sheets comes last because it carries the most new UI.

---

## Implementation Units

### U1. Update the contract and decision records

Apply the Contract Changes table to the Product Contract and the Decision Register. Record KTD1-KTD9 as new technical decisions. Check: the records review clean with Amit.

### U2. Add the live contracts

Add live types, operations, slot schemas, tickets, error codes, and credential actions to `packages/contracts`. Regenerate OpenAPI. Check: contract tests and the OpenAPI snapshot.

### U3. Add live persistence

Add migrations for the six tables and repositories in `packages/postgres`. Check: repository tests against PostgreSQL, including idempotent slot pushes.

### U4. Add sealing, grouping, and steps

Add the grouping service and the `shelf-live-snapshot/v1` sealer in `packages/core`, reusing the T9 manifest code. Check: unit tests for every LR6 trigger, the AE2 case, step compaction, and a reconciliation pass over sealed snapshots.

### U5. Add tickets and the WebSocket gateway

Add the ticket endpoint, the WebSocket route, periodic rechecks, and revocation-driven disconnects in `apps/api`. Check: integration tests for each credential type and for AE3.

### U6. Add the design token export and the live viewer shell

Export the tokens from `apps/web/src/styles.css` as typed values, and add the adapters. Add the live viewer shell with presence display, lazy editor loading, and a read-only mode for visitors. Check: component tests and a browser check in Chromium and WebKit.

### U7. Ship `doc` with agent editing

Add the Hocuspocus integration, the doc editor UI, the doc operations, agent peers with pacing, CLI `shelf live` commands, `shelf mcp serve`, and Markdown and DOCX export. Check: F2 and AE6 for docs, end to end.

### U8. Ship `data` with slots

Add slot declaration and push, the stateless slot ping, Vega-Lite tiles with the Shelf theme, the grid layout, and pinned slot versions. Add an Outpost example workflow to the docs. Check: F1, AE1, and AE4.

### U9. Ship `board`

Add `TLSocketRoom` rooms, PostgreSQL room storage, asset uploads to content storage, key gating, theme mapping, and board operations for agents. Check: F4, a two-browser presence check, and the requirement that the editor never mounts without a key.

### U10. Ship `slides`

Add the slide schema on the doc engine, the layouts, the deck editor, the reveal.js presenter, and PPTX export. Check: deck round-trip and an export check.

### U11. Ship `sheet`

Use the engine that S3 picks. Add the grid UI, the Yjs cell model, range binding, and CSV and XLSX import and export. Check: the AE6 sheet case and formula recalculation tests.

### U12. Update self-hosting and agent docs

Update the proxy and backup steps in `docs/operations/self-hosting.md`, the live commands in `AGENTS.md`, and the MCP setup. Check: a fresh Compose install that runs F1-F4.

## Verification Contract

- Every unit runs its focused tests locally. CI runs the full suite.
- Browser checks cover Chromium and WebKit, the same browsers as the existing qualification.
- Security checks:
  - A WebSocket opened with an expired, revoked, or wrong-artifact ticket fails.
  - A share visitor can never send an edit.
  - A locked artifact rejects browser edits.
  - Slot pushes require `live.push` or `live.edit`.
- Recovery check: AE5 on the T5c host-native profile.

## Definition of Done

- The Product Contract and the Decision Register reflect this plan.
- All five types pass their flows and acceptance examples, or have a recorded decision that moves them out of v1.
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

From web research on 2026-11-29, not yet tested in code:

- [Hocuspocus](https://tiptap.dev/docs/hocuspocus/server/usage) is MIT and offers direct connections. Its [Redis extension](https://tiptap.dev/docs/hocuspocus/server/extensions/redis) is MIT.
- Paid Tiptap features are listed in the [feature comparison](https://tiptap.dev/feature-comparison).
- tldraw sync and `TLSocketRoom`: [sync docs](https://tldraw.dev/docs/sync), [TLSocketRoom](https://tldraw.dev/reference/sync-core/TLSocketRoom).
- tldraw licensing: [license key](https://tldraw.dev/sdk-features/license-key), [hobby license](https://tldraw.dev/get-a-license/hobby), [SDK license](https://tldraw.dev/legal/tldraw-license).
- Univer's paid features are listed in [Univer Pro](https://docs.univer.ai/guides/pro). HyperFormula is GPL-3.0 per its [licensing guide](https://hyperformula.handsontable.com/docs/guide/licensing).
- [IronCalc](https://github.com/ironcalc/IronCalc) is MIT OR Apache-2.0 and calls itself early-stage. Its function coverage is not measured.
- SheetJS CE distribution: [license page](https://docs.sheetjs.com/docs/miscellany/license).
- Yjs growth guidance: [Liveblocks best practices](https://liveblocks.io/guides/yjs-best-practices-and-tips).
- [BlockNote](https://github.com/TypeCellOS/BlockNote) licensing is in its `LICENSE.txt`.
- [Vega-Lite](https://github.com/vega/vega-lite), [Arquero](https://github.com/uwdata/arquero), react-grid-layout, reveal.js, pptxgenjs, and `docx` licenses come from npm and GitHub metadata.

Unverified, so check before building:

- Whether Fastify 5 WebSocket support works with Hocuspocus (S1).
- tldraw server-side store edits (S2).
- Whether react-grid-layout works with React 19.
- Whether the tldraw hobby license covers sync (Q2).
