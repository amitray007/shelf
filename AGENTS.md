# Working with the Shelf CLI

Shelf is a self-hostable service for publishing versioned artifacts. You publish a file or a complete folder, Shelf stores it as an immutable revision, and Shelf gives you a link you can share, pin to one revision, or revoke.

This document is the operating contract for the `shelf` CLI. It is written for agents. Read it instead of the source.

## Machine contract

- Success writes exactly one JSON document to stdout and exits `0`.
- Failure writes exactly one redacted JSON error envelope to stderr and exits non-zero.
- Both are one line, newline-terminated. Parse stdout only on exit `0`.
- There are never interactive prompts. Nothing blocks waiting on a human.
- Error output redacts the token in `SHELF_TOKEN` and the profile token, replacing each occurrence with `[REDACTED]` in the message and in every `details[].reason`.

Error envelope shape:

```json
{
  "error": {
    "code": "SERVICE_UNAVAILABLE",
    "message": "Another Shelf publish is updating this operation.",
    "retryable": true,
    "requestId": "cli",
    "details": [{ "field": "title", "reason": "must not be empty" }]
  }
}
```

`code`, `message`, `retryable`, and `requestId` are always present. `details` is optional and holds at most 32 entries; `field` inside a detail is optional. `requestId` is the literal string `cli` for failures the CLI raises locally, and the server request ID for failures that came from the API.

For live edit failures, optional `error.committedProgress` gives the number of operations already committed.

## Exit codes

| Code | Name | Meaning | Retry |
| --- | --- | --- | --- |
| 0 | success | One JSON document on stdout. | n/a |
| 1 | unexpected | `INTERNAL_ERROR`. An unhandled fault, an unreadable reply, or a reply above the size limit. | No. Report it. |
| 2 | usage | Bad flags, missing context, unconfigured profile, unreadable path. | No. Fix the command. |
| 3 | authentication | `AUTHENTICATION_REQUIRED`. Token missing, expired, or rejected. | No. Fix the credential. |
| 4 | authorization | `AUTHORIZATION_DENIED`. Token is valid but lacks authority here. | No. |
| 5 | validation | `INVALID_REQUEST`, `LIVE_TYPE_UNAVAILABLE`, non-retryable `LIVE_EDIT_CONFLICT`, `LIVE_STATE_TOO_LARGE`, `LIVE_ARTIFACT_LOCKED`, `IDEMPOTENCY_CONFLICT`, `ARTIFACT_NOT_FOUND`, `ARTIFACT_RECOVERY_EXPIRED`, `REVISION_NOT_FOUND`, `SHARE_NOT_FOUND`, `ACCESS_CREDENTIAL_NOT_FOUND`, `WORKSPACE_ALREADY_EXISTS`, `WORKSPACE_NOT_EMPTY`, `RANGE_NOT_SATISFIABLE`, `MULTI_RANGE_UNSUPPORTED`. | No. Change the request. |
| 6 | transient | `REQUEST_CANCELLED`, `CONTENT_UNAVAILABLE`, `SERVICE_UNAVAILABLE`, retryable `LIVE_EDIT_CONFLICT`. | Yes. Retry is safe. |

Branch on the exit code first. Exit `6` means the same command can be re-run as-is. It includes a proxy error page and a reply that stops partway. For every other non-zero code, read `error.code` and decide.

Do not infer retry safety from the code alone. Every envelope carries `retryable` as a boolean; trust it. A `5` is never retryable, a `6` always is, and `retryable` tells you which envelopes in between are worth another attempt.

## Setup

A profile stores the installation URL, the workspace ID, and a credential *reference*. It never stores a plaintext token.

```sh
export SHELF_TOKEN='shf_v1...'
shelf profiles set default --url https://shelf.example \
  --workspace workspace-main --credential-env SHELF_TOKEN
```

`shelf profiles set <name>` requires `--url` and `--workspace`, plus exactly one of `--credential-env` or `--store-token-from-env`. Supplying both, or neither, is a usage error (exit `2`).

| Flag | Behavior |
| --- | --- |
| `--credential-env VAR` | Stores a reference to the environment variable `VAR`. Nothing is written to a secret store. Every later command must have `VAR` exported. |
| `--store-token-from-env VAR` | Reads the token out of `VAR` **now** and writes it into the native OS keyring. Later commands do not need `VAR` exported. If the keyring is unavailable or the write fails, the command fails with exit `2` and tells you to use `--credential-env`. There is no plaintext fallback. |

Prefer `--credential-env` in CI and containers. Prefer `--store-token-from-env` on a developer workstation.

`VAR` must be a valid environment variable name (`^[A-Za-z_][A-Za-z0-9_]*$`). Profile names must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. The URL must be an `https:` origin with no path, query, fragment, or userinfo; only `--allow-insecure-loopback` permits `http://localhost`, `http://127.0.0.1`, or `http://[::1]`.

### Context resolution

Every remote command accepts `--profile <name>`. Resolution order:

1. `--profile <name>` given: use that profile.
2. No `--profile`, no `--url`, no `--workspace`, no `--allow-insecure-loopback`, and a profile named `default` exists: use `default` automatically. Bare commands just work.
3. Otherwise: `--url` is required, `--workspace` too where the command is workspace-scoped, and `SHELF_TOKEN` must be exported.

Mixing `--profile` with `--url`, `--workspace`, or `--allow-insecure-loopback` is a usage error. Because of rule 2, once `default` is configured you can drop `--profile default` from every example below.

### Config file locations

| Platform | Profile config | Publish journal |
| --- | --- | --- |
| macOS | `~/Library/Preferences/Shelf/profiles.json` | `~/Library/Application Support/Shelf/operations/` |
| Linux | `$XDG_CONFIG_HOME/shelf/profiles.json`, default `~/.config/shelf/profiles.json` | `$XDG_DATA_HOME/shelf/operations/`, default `~/.local/share/shelf/operations/` |
| Windows | `%APPDATA%\Shelf\Config\profiles.json` | `%LOCALAPPDATA%\Shelf\Data\operations\` |

`SHELF_CONFIG_DIR` overrides the config directory. `SHELF_DATA_DIR` overrides the journal directory. Both are useful for isolating a test run.

### Inspect and remove profiles

```sh
shelf profiles list
shelf profiles show default
shelf profiles remove staging --yes
```

`shelf profiles show` never reveals the credential, only the reference. `shelf profiles remove` requires `--yes` and also deletes the keyring entry when the profile used one.

## When to run what

| Intent | Command |
| --- | --- |
| Publish a new file | `shelf publish ./report.md --title "..." --description "..."` |
| Publish a new folder snapshot | `shelf publish ./site --title "..." --description "..."` |
| Publish a new revision of an existing artifact | `shelf publish ./report.md --artifact art_... --title "..." --description "..."` |
| Publish and share in one run | `shelf publish ./report.md --title "..." --description "..." --share` |
| Share protected, expiring | `shelf shares create --artifact art_... --access protected --expires-in 7d --idempotency-key k` |
| Share public, short URL | `shelf shares create --artifact art_... --access public --expires-in 24hr --idempotency-key k` |
| Share Latest with bounded revision navigation | `shelf shares create --artifact art_... --revision-access shared-history --idempotency-key k` |
| Get the two prepared Latest links | `shelf shares defaults --artifact art_...` |
| Find a live artifact by type | `shelf artifacts list --kind live --live-type data` |
| Inspect live working metadata | `shelf live show --artifact art_...` |
| Find slots in a live artifact | `shelf live slots list --artifact art_...` |
| Inspect a slot schema | `shelf live slots show --artifact art_... --slot revenue` |
| Check when a feed pushed | `shelf live slots versions --artifact art_... --slot revenue` |
| Read rows from a chart slot | `shelf live slots rows --artifact art_... --slot revenue` |
| Find something I published earlier | `shelf artifacts list --search "notes" --sort updated` |
| Resolve an artifact from a share link | `shelf artifacts resolve --from '<share-link>'` |
| Inspect one artifact | `shelf artifacts show --artifact art_...` |
| See the revision history | `shelf artifacts history --artifact art_...` |
| Keep an important artifact | `shelf artifacts retention set --artifact art_... --mode keep` |
| List recoverable Trash | `shelf trash list --search "notes"` |
| Poll which artifacts have new discussion | `shelf comments summaries --artifact art_... --artifact art_...` |
| Read review feedback | `shelf comments list --artifact art_...` |
| Start a review thread | `shelf comments create --artifact art_... --share shr_... --revision rev_... --body "..."` |
| Reply to feedback | `shelf comments reply --artifact art_... --thread <thread-id> --body "..."` |
| Edit my comment | `shelf comments edit --artifact art_... --post <post-id> --body "..."` |
| Delete my comment | `shelf comments delete --artifact art_... --post <post-id>` |
| Close out a thread | `shelf comments resolve --artifact art_... --thread <thread-id>` |
| Roll back to an old revision | `shelf artifacts restore --artifact art_... --revision rev_... --idempotency-key k` |
| Stop sharing | `shelf shares revoke --share shr_...` |
| Clean up | `shelf artifacts delete --artifact art_... --confirm art_...` |
| Undo a delete | `shelf artifacts recover --artifact art_...` |

### Publish something new

Positional `shelf publish <path>` is the profile-backed path and the one agents should use. The path may be a file or a directory; Shelf decides which from the filesystem.

```sh
shelf publish ./report.md \
  --title "Q3 report" \
  --description "Rendered summary of the Q3 data pull"
```

Add repeatable string metadata with `--metadata key=value`. Keys `title` and `description` are set by the dedicated flags, and provenance keys such as `actorId`, `classification`, and `contentHash` are reserved and rejected.

```sh
shelf publish ./site \
  --title "Design preview" \
  --description "Static preview of the new marketing site" \
  --metadata run=ci-4821 --metadata branch=feat/new-hero
```

The output JSON has `operation: "publish"`, `status: "complete"`, `publish` (artifact and revision IDs), `share`, and a `urls` object with `artifact`, `revision`, and `share`. With `--share`, both `share.url` and `urls.share` contain the same absolute link.

`shelf folders publish` is the explicit folder command. It requires `--directory` and `--idempotency-key`. Positional `shelf publish ./dir` covers the same ground with less ceremony, so use it unless you specifically need to supply your own key with `--url`/`--workspace` context.

Folder publishing includes regular files and empty directories, rejects symlinks and special files, and never uploads an absolute host path.

HTML in a folder previews like a page on a static web server. `index.html` can load `css/site.css`, `js/app.js` and its module imports, fonts, images, and `fetch('data.json')` from the same revision. A link to another file in the folder opens that file in the viewer, and `docs/` opens `docs/index.html`. To publish a folder that works:

- Use relative paths. Root-relative paths such as `/assets/app.js` resolve outside the folder. For a Vite build, set `base: './'`.
- Keep every asset inside the folder. CDN, font-service, and API requests are blocked. The renderer's optional `SHELF_RENDERER_TRUSTED_RESOURCE_ORIGINS` setting applies only to standalone HTML files, not folder previews.
- Publish built output. Browsers cannot run `.ts`, `.jsx`, or bare `import "package"` source unless an import map in the page points the name at a file in the folder.
- Navigate with `<a href>` links. Script-driven navigation closes the preview.

A folder publish checks the folder's HTML, CSS, and JavaScript and adds a `warnings` array to the output when something will not load in the viewer. Each warning has `code`, `path` (the file containing the reference), `reference`, and `message`. Codes are `ROOT_RELATIVE_REFERENCE`, `EXTERNAL_REFERENCE`, `BARE_MODULE_SPECIFIER`, `UNBUILT_SOURCE`, `MISSING_REFERENCE`, `DIRECTORY_REFERENCE`, and `NO_ROOT_INDEX`. Warnings never change the exit code; the revision is already published. Fix each named file and publish a new revision with `--artifact`. The key is absent when the folder is clean.

### Publish a new revision

Pass `--artifact` with the existing artifact ID. Revisions are immutable and append-only.

```sh
shelf publish ./report.md --artifact art_9fK2xQ1bTn7Lp0RcZsVe4W \
  --title "Q3 report" --description "Corrected the revenue table"
```

### Share protected vs public

Both link types can follow Latest or pin one exact revision with `--revision`. Both are excluded from search-engine indexing.

CLI and MCP share results return absolute `url` values using the installation origin.
Keep Protected links confidential.

Revision access defaults to `target-only`. A Latest link with `--revision-access shared-history` lets a visitor move from the revision current when the link was created through later revisions. It never exposes earlier revisions. Pinned links remain exact and reject `shared-history`.

- **Protected**: a capability URL. The secret lives in the URL fragment. It can be permanent, expiring, session-limited, or all three. Use for anything not meant to be world-readable.
- **Public**: a short unlisted URL with no secret. A finite public link lasts at most 30 days.

```sh
# Prepared permanent Protected default, returned not created
shelf publish ./draft.md --title "Draft" --description "First pass" --share

# Custom finite Public link created at publish time
shelf publish ./draft.md --title "Draft" --description "First pass" \
  --share --access public --expires-in 24hr

# Standalone share on an existing artifact, pinned to one revision
shelf shares create --artifact art_... --revision rev_... \
  --access protected --expires-in 7d --max-sessions 5 \
  --idempotency-key share-report-v3

# Latest link with viewer revision navigation from this revision forward
shelf shares create --artifact art_... --revision-access shared-history \
  --access protected --idempotency-key share-report-history
```

With `--share` and no finite, session, or shared-history policy, Shelf returns the prepared permanent default for `--access` (protected when omitted) rather than creating a new link. Adding `--expires-in`, `--expires-at`, `--max-sessions`, or `--revision-access shared-history` creates a custom link instead. `--expires-in` and `--expires-at` conflict; use one. `--expires-at` takes a UTC instant such as `2026-12-30T00:00:00Z`; milliseconds are optional.

Prepared default links do not keep an automatic-retention artifact active. Any non-default custom
share does until it is revoked, expires, or exhausts its Protected session budget. If no custom
share remains, the artifact receives a 30-day grace period before Trash.

`--expires-in` presets: `never`, `5m`, `30m`, `2hr`, `6hr`, `24hr`, `3d`, `7d`, `15d`, `30d`. `--max-sessions` is 1 to 1000000 and applies to protected links only.

Share policy flags without `--share` are a usage error on `shelf publish`.

Comment policy is `off` (default on new links), `private` (a visitor sees only their own threads), or `shared` (everyone on the link sees shared threads). Omitting `--comments` leaves a prepared link's existing policy alone; explicit `--comments off` disables it.

```sh
shelf shares comments --share shr_... --comments shared
```

### Find an artifact you published earlier

```sh
shelf artifacts list --search "Q3 report" --sort updated --order desc --limit 20
```

`--search` matches title, description, filename, artifact name, or an exact/partial artifact ID. `--sort` is `created` or `updated` (default `updated`), `--order` is `asc` or `desc` (default `desc`). Page with `--cursor` using the `nextCursor` from the previous response.

```sh
shelf artifacts show --artifact art_...
shelf artifacts history --artifact art_... --order newest --limit 50
shelf artifacts resolve --from 'https://shelf.example/s/shr_...#capability'
shelf revisions compare --base rev_... --target rev_...
```

`artifacts resolve` also accepts a share ID or Public link. A Protected fragment is parsed locally
and is never sent to the server.

`shelf revisions compare` diffs two revisions without reading content bytes.

Use `--kind live` for live artifacts or `--kind static` for file and folder artifacts.
Use `--live-type` to filter by `doc`, `sheet`, `slides`, `data`, or `board`.
Keep the filters the same when paging.

### Read content back

```sh
shelf revisions download --revision rev_... --output ./artifact.bin
shelf folders tree --revision rev_...
shelf folders download --revision rev_... --path docs/spec.md --output ./spec.md
```

Both download commands stream to a temp file and rename atomically into `--output`. They refuse to replace an existing file unless you pass `--overwrite`.

### Read and answer review feedback

Poll cheaply first. `summaries` accepts 1 to 100 repeated `--artifact` flags and reports open thread counts, reply counts, participants, and the latest activity instant without paging every thread.

```sh
shelf comments summaries --artifact art_one --artifact art_two --artifact art_three
```

Then page the threads that actually moved:

```sh
shelf comments list --artifact art_... --limit 25
shelf comments list --artifact art_... --cursor <nextCursor>
shelf comments list --artifact art_... --revision rev_...
```

Without `--revision`, line anchors are evaluated against the latest revision. Responses carry `items` and `nextCursor`.

Act as moderator:

```sh
shelf comments create --artifact art_... --share shr_... --revision rev_... \
  --body "Please revisit this section."
shelf comments reply --artifact art_... --thread <thread-id> \
  --body "Fixed in the next revision." --display-name "Release bot"
shelf comments edit    --artifact art_... --post <post-id> --body "Updated reply"
shelf comments delete  --artifact art_... --post <post-id>
shelf comments resolve --artifact art_... --thread <thread-id>
shelf comments reopen  --artifact art_... --thread <thread-id>
shelf comments hide    --artifact art_... --post <post-id>
shelf comments unhide  --artifact art_... --post <post-id>
```

After exit `6`, run the identical `create` or `reply` again. The CLI reuses its saved key, so a Shelf
server that supports comment keys does not post twice. After a success, the same command posts a new
comment.

Comment list, summary, and thread status replies, and artifact history, can be up to 32 MiB. If a
page is larger, use a lower `--limit`.

Comment bodies cap at 20000 characters. `--display-name` is 1 to 128 characters. An authenticated
actor may edit or delete only its own posts. Hiding changes visibility without rewriting a
visitor's post and remains a separate moderation operation.

### Clean up

```sh
shelf shares revoke --share shr_...
shelf artifacts delete --artifact art_... --confirm art_...
shelf artifacts recover --artifact art_...
```

Deletion is soft. It revokes the artifact's active shares and leaves the artifact recoverable for 30 days. After that window, `recover` fails with `ARTIFACT_RECOVERY_EXPIRED` at exit `5`.

Automatic retention uses the same Trash. New artifacts receive 30 days after their last active
custom share; prepared defaults do not count. Use `shelf artifacts retention set --artifact
art_... --mode keep` for important long-lived artifacts, or `--mode automatic` to return them to
cleanup. List and search recoverable artifacts with `shelf trash list`, inspect an exact ID with
`shelf trash show`, and recover with `shelf trash recover`.

Recovery creates a seven-day Protected recovery link and resets retention to automatic. If no
normal custom share is created before that lease ends, the artifact returns to Trash. Creating a
normal custom share for an artifact already in Trash recovers it automatically.

### Rename and restore

```sh
shelf artifacts rename --artifact art_... --name "Project notes"
shelf artifacts restore --artifact art_... --revision rev_... --idempotency-key restore-report-1
```

`rename` changes the label only; it creates no revision. `restore` creates a *new* revision whose content matches the earlier one. History stays intact.

## Live artifacts

A live artifact has a working state and sealed revisions. Use `live read` for the working state and
`artifacts history` for sealed revisions.

| Intent | Command |
| --- | --- |
| Create | `shelf live create --type doc --title "Weekly report" --description "Team update"` |
| Read | `shelf live read --artifact art_... --format markdown` |
| Edit | `shelf live edit --artifact art_... --ops ./ops.json --status "Updating the summary" --idempotency-key summary-update` |
| Seal the open group | `shelf live checkpoint --artifact art_...` |
| Export | `shelf live export --artifact art_... --format docx --output ./report.docx` |
| Turn off browser editing | `shelf live lock --artifact art_...` |
| Turn on browser editing | `shelf live unlock --artifact art_...` |
| Declare or update a slot | `shelf live slots set --artifact art_... --slot revenue --schema ./schema.json --mode replace --stale-after 2hr` |
| Push data | `shelf live push --artifact art_... --slot revenue --file ./rows.json` |
| Restore | `shelf live restore --artifact art_... --revision rev_... --idempotency-key restore-weekly` |
| Read history | `shelf artifacts history --artifact art_...` |

### Create, read, and export

Types are `doc`, `slides`, `data`, `board`, and `sheet`. Boards require a tldraw license key on the
server. Use `--slots ./slots.json` to declare slots at create time. The file contains an array of
objects with `slotName`, `schema`, `mode` (`replace` or `append`), and optional `rowCap`,
`retainVersions`, and `staleAfter` in seconds. Use `--from` with a Markdown file for a doc or
slide deck, or with a CSV or XLSX file for a sheet. A slot defaults to 10,000 rows and can be
set to at most 100,000 rows.

XLSX imports accept up to 10 MiB before base64 encoding. The encoded workbook and its JSON
fields must fit within the create request limit of 13,981,016 bytes plus 1 MiB. A workbook that
exceeds the import time limit returns `INVALID_REQUEST` and CLI exit `5`. Reduce the workbook
before retrying.
Markdown imports reject external image URLs.

Sheet reads and exports allow 32 MiB of evaluated cell results, measured as UTF-8 JSON strings.
XLSX exports allow up to 32 MiB before base64 encoding. DOCX exports allow 32 MiB of combined
chart slot data, 100,000 table cells, and 32 MiB of chart table text. A chart used twice counts
toward the table limits twice.

HTML and PPTX exports allow 50 facet cells per chart, including the combined row and column grid.
Each chart can use 5,000 rows, produce 8 MiB of SVG, and render 8 million pixels. Each deck can render
up to 32 charts, 25,000 rows, 32 MiB of chart inputs, 32 million pixels, and 16 MiB of chart PNGs.
Each chart counts toward the deck totals, including charts that reuse a slot. The chart worker has
12 seconds, a 256 MiB old-generation heap, a 16 MiB young-generation heap, and a 4 MiB stack. The
server accepts two concurrent live export requests per process. PPTX exports include slide text and
rendered charts. Slide image blocks are omitted.

| Type | Read formats | Export formats |
| --- | --- | --- |
| `doc` | `json`, `markdown` | `markdown`, `docx` |
| `slides` | `json`, `markdown` | `markdown`, `html`, `pptx` |
| `data` | `json` | Read the JSON result for tiles and layout. |
| `board` | `json`, `tldr` | `tldr` |
| `sheet` | `json`, `csv`, `xlsx` | `csv`, `xlsx` |

Read returns a JSON envelope with `format` and `content`. The XLSX read content is base64.
Export writes the file atomically and reports its path, media type, and byte count as JSON.
Use `--overwrite` to replace a file.

### Edit

Pass a JSON array of operations to `--ops`. Shelf uses the artifact's live type.
If you pass `--type` and it differs from the artifact type, the command exits `5`.
Use stable IDs from a read. Use `null` for the first position in a document or deck.
Sheet cell addresses use A1 notation. Sheet row and column deletion is reserved for a later release.
Each board edit accepts up to 500 operations and 500 total shape changes. A connector counts as
one shape change.

| Type | Operation example |
| --- | --- |
| `doc` | `{"op":"insertBlock","blockId":"intro","afterBlockId":null,"block":{"type":"paragraph"}}` |
| `doc` | `{"op":"replaceBlock","blockId":"intro","block":{"type":"paragraph"}}` |
| `doc` | `{"op":"deleteBlock","blockId":"intro"}` |
| `doc` | `{"op":"replaceText","blockId":"intro","search":"draft","replacement":"final"}` |
| `slides` | `{"op":"addSlide","slideId":"opening","afterSlideId":null,"slide":{"layout":"title"}}` |
| `slides` | `{"op":"updateSlide","slideId":"opening","slide":{"layout":"section"}}` |
| `slides` | `{"op":"moveSlide","slideId":"opening","afterSlideId":"agenda"}` |
| `slides` | `{"op":"deleteSlide","slideId":"opening"}` |
| `data` | `{"op":"upsertTile","tileId":"sales","tile":{"type":"kpi","title":"Sales","slot":"revenue","field":"amount","aggregate":"sum"}}` |
| `data` | `{"op":"deleteTile","tileId":"sales"}` |
| `data` | `{"op":"setLayout","layout":{"sales":{"x":0,"y":0,"w":4,"h":2}}}` |
| `board` | `{"op":"createShapes","shapes":[{"shapeId":"box","shape":{"type":"geo","x":0,"y":0,"props":{"w":220,"h":120,"text":"Review"}}}]}` |
| `board` | `{"op":"createShapes","shapes":[{"shapeId":"note","shape":{"type":"note","x":280,"y":0,"props":{"text":"Next step"}}}]}` |
| `board` | `{"op":"createShapes","shapes":[{"shapeId":"heading","shape":{"type":"text","x":0,"y":-60,"props":{"text":"Release checklist"}}}]}` |
| `board` | `{"op":"updateShapes","shapes":[{"shapeId":"box","shape":{"props":{"text":"Ready for review","color":"orange"}}}]}` |
| `board` | `{"op":"connect","connectorId":"arrow","fromShapeId":"box","toShapeId":"note"}` |
| `board` | `{"op":"deleteShapes","shapeIds":["box"]}` |
| `sheet` | `{"op":"setCells","cells":[{"cell":"B2","input":"=A1*2"}]}` |
| `sheet` | `{"op":"insertRows","before":"A3","count":2}` |
| `sheet` | `{"op":"insertColumns","before":"C1","count":1}` |
| `sheet` | `{"op":"bindRange","start":"A1","end":"B10","slot":"revenue","fields":["date","amount"]}` |
| `sheet` | `{"op":"deleteRows","before":"A3","count":2}` |
| `sheet` | `{"op":"deleteColumns","before":"C1","count":1}` |


Board creation fills in missing tldraw props. Supported types are `arrow`, `bookmark`, `draw`,
`embed`, `frame`, `geo`, `group`, `highlight`, `image`, `line`, `note`, `text`, and `video`.
On `arrow`, `geo`, `note`, and `text`, use a plain string in `props.text` or supply
`props.richText`. Supply only one. Board updates merge partial props into the stored shape.
If a shape is invalid, check `error.details` for the failing field and reason.

Use the same key and operations when retrying an edit. If you omit the key, the CLI journals it.
On `LIVE_EDIT_CONFLICT`, read the working state and check `error.committedProgress` before sending
changed operations with a new key. It counts operations already committed.

### Debug a broken data feed

1. Run `shelf live slots list --artifact art_...` to find the slot and its latest version.
2. Run `shelf live slots versions --artifact art_... --slot revenue` to check who pushed each version and when.
3. Run `shelf live slots rows --artifact art_... --slot revenue` to check the latest rows. Pass `--version <id>` to inspect a retained version.

Pass the previous page's `nextCursor` to `--cursor` for more versions or rows.
Raw rows are available for slots referenced by a live doc, slide deck, or data dashboard.
Use `live read` to inspect the evaluated cells in a sheet.
Use `live slots show` to check the declared JSON Schema and `live show` to check the edit mode,
epoch, open group, and latest sealed revision.

### Slots, history, and access

A slot has a JSON Schema for each row. `slots set` also accepts `--row-cap` and
`--retain-versions`. `live push` takes a JSON array of rows and optionally an explicit
`--idempotency-key`. Without a key, the publish journal records one against the target and input.
Run the identical command after an interruption or retryable failure to reuse that key.
A completed push clears the journal. A later invocation starts a new push.

Use `-` with `live push --file`, `live edit --ops`, `live slots set --schema`, or
`live create --slots` to read JSON from stdin. Only one input per command can use stdin.
When retrying a journaled command, pipe the same bytes to reuse the journal entry.

Use `--stale-after` to set the maximum expected gap between pushes. Pass seconds or a duration
such as `5m`, `2hr`, or `7d`. The range is 1 minute through 90 days. Omit the flag to keep the
current value. Pass `never` to clear it. HTTP and MCP accept integer seconds or `null` to clear
the value. Slot reads report `updatedAt` (the version time stamped by Shelf), `staleAfter`, and
`stale`. Working views show the age and flag missed pushes. Sealed views show the recorded
time. With no pushed version, viewers see “No data yet.”

`live checkpoint` returns the sealed revision ID, or `null` when no revision is sealed.
History uses `items` and `nextCursor`. Live pages also carry `liveGroups` by revision ID, with
contributors and ordered steps. Restore loads the sealed state into a new live epoch.
`shelf artifacts restore` dispatches live artifacts to live restore.
If live groups remain after three seal passes, restore returns retryable `LIVE_EDIT_CONFLICT`.
Committed edits stay in history or in pending groups. Retry with the same idempotency key.

Create, edit, checkpoint, lock, unlock, restore, and slot declaration require `live.edit`.
Push requires `live.push` or `live.edit`. Read, inspect, export, and history require `revision.read`.
A lock blocks new pushes from browser sessions. Agent credentials can still push.

| Live error (exit `5`) | Meaning |
| --- | --- |
| `LIVE_TYPE_UNAVAILABLE` | The server has disabled the type or does not support the requested operation. |
| `LIVE_ARTIFACT_LOCKED` | The artifact's edit mode blocks the requested write. |
| Non-retryable `LIVE_EDIT_CONFLICT` | The operation no longer applies to the current state. Check committed progress. |
| `LIVE_STATE_TOO_LARGE` | The change would exceed the live state limit. |

### MCP server

Launch `shelf mcp serve [--profile <name>]` as an MCP client subprocess. It uses the selected
profile or `default`. Stdout carries MCP stdio messages and tool errors carry the Shelf error envelope.
Use `tools/list` to discover input schemas and edit examples.

- `live_show`, `live_slots_list`, `live_slots_show`, `live_slots_versions`, `live_slots_rows`
- `live_create`, `live_read`, `live_edit`, `live_checkpoint`, `live_export`, `live_history`
- `live_lock`, `live_unlock`, `live_restore`, `live_slots_set`, `live_push`
- `artifacts_list`, `artifacts_show`
- `shares_defaults`, `shares_create`, `shares_list`

`live_create` requires `liveType` and a stable `idempotencyKey`. It accepts optional declarations
in `slots` and import content as `importContent: { format, content }`. Use base64 for XLSX content.
`live_edit` takes `operations` and a stable `idempotencyKey`. `live_push` also requires a key.
`shares_create` takes an `artifactId`, a stable `idempotencyKey`, and an `input` object
with the access policy and target, such as `{"accessType":"public","target":{"mode":"latest"}}`.
`shares_defaults` takes an `artifactId`. `shares_list` accepts a `limit` and `cursor`.
For `live_export`, supply the destination as `output` within the MCP server's starting working
directory. It returns the absolute path, media type, and byte count. Use `overwrite: true` to
replace an existing file.

## Idempotency

These commands require `--idempotency-key`:

| Command | Required |
| --- | --- |
| `shelf folders publish` | Yes |
| `shelf artifacts restore` or `shelf live restore` | Yes |
| `shelf live create`, `shelf live edit`, or `shelf live push` | No. The CLI journals a key when omitted. |
| `shelf comments create` or `shelf comments reply` | No. The CLI journals a key when omitted. |
| `shelf shares create` | Yes |
| `shelf publish <path>` (profile mode) | No. Optional override. |
| `shelf artifacts recover` or `shelf trash recover` | No. The CLI journals a key when omitted. |
| `shelf publish --url ... --file ...` (legacy mode) | Yes |

Rules:

1. **The key must be stable across retries of the same logical operation.** Retrying after an exit `6` must reuse the exact same key. A fresh random key on retry produces a duplicate.
2. **A new logical operation needs a new key.** Publishing a new revision of an existing artifact is a new operation. Reusing the previous key returns the previous result instead of publishing.
3. **Reusing a key with different parameters fails** with `IDEMPOTENCY_CONFLICT` at exit `5`. Do not retry; it will keep failing.

Derive keys from something stable and meaningful, such as `publish-<artifact>-<content-hash>` or `share-<artifact>-<purpose>`. Never use a timestamp or a fresh UUID inside a retry loop.

### The publish journal

Profile-backed `shelf publish <path>` keeps a crash-safe local journal, so you usually do not need to manage a key yourself.

Before uploading, the CLI computes a fingerprint over the profile, installation URL, workspace, resolved absolute path, file-or-folder kind, target artifact ID, sorted metadata, share policy, any explicit `--idempotency-key`, and a SHA-256 of the content. It then opens a journal record at that fingerprint and mints stable publish and share idempotency keys inside it. The record is deleted when the run completes.

Consequences to rely on:

- If a run is interrupted mid-upload, running the **identical command again** resumes it. It does not publish twice.
- Changing the file content changes the fingerprint, so an edited file is a genuinely new operation with a new key. That is the behavior you want.
- Two concurrent identical publishes serialize on a lock file. If the lock cannot be acquired, you get `SERVICE_UNAVAILABLE` with `retryable: true` at exit `6`. Back off and retry.
- If the publish succeeds but the share step fails, the CLI emits a **partial** payload on stderr with `status: "partial"`, the completed `publish`, `share: null`, and the `error` object. The artifact exists. Do not re-publish. Create the share separately with `shelf shares create`. If Shelf rejects the share request with a non-retryable exit `5`, the journal record is deleted, so the identical publish command starts a new publish. After any other share failure, the identical command resumes at the share step.

## Safety rails

- **`--title` and `--description` are required for agent publishes.** Missing either is a usage error at exit `2`. Neither may be blank or whitespace-only.
- **`--user-bypass` is for humans only.** It exists so a person can intentionally publish an untitled scratch file. An agent must never pass it. If you find yourself reaching for it, supply real metadata instead.
- **Destructive actions need explicit flags.** `shelf artifacts delete` requires `--confirm <artifact-id>` matching `--artifact` exactly. `shelf profiles remove` requires `--yes`. Both download commands require `--overwrite` to replace an existing local file. There is no prompt fallback; omitting the flag fails.
- **Tokens are never command-line arguments.** There is no `--token` flag. Credentials come from an environment variable or the OS keyring, by way of a profile. Never put a token in a command line, where it lands in process listings and shell history.
- **The CLI never accepts visitor capability secrets.** There is no flag for the fragment of a protected share URL, and no visitor identity flag. Visitor-side access is a browser concern. Protected share URLs are confidential; do not log them.
- **Artifact IDs are validated locally** against `^art_[A-Za-z0-9_-]{22}$` before any request, so a malformed ID fails fast at exit `2`. Revision IDs use `rev_` and share IDs use `shr_` with the same 22-character shape. Thread and post IDs are opaque strings; pass back exactly what the API returned.

## Deliberate limits

The following are **not** in this CLI, on purpose:

- Credential issuance, rotation, and revocation. Use the dashboard or the separate host-local `shelf-admin` tool.
- Workspace creation. It needs a human session.
- Anything requiring a visitor capability secret.

If a task needs one of these, stop and report that it requires the dashboard or `shelf-admin`. Do not try to work around it.

## Discovery

Enumerate the command surface programmatically:

```sh
shelf schema
```

This prints the full command tree as one JSON document to stdout, following the same one-document contract as every other command. Use it to discover commands and flags without parsing help text.

Human-readable help is still available and includes per-command examples:

```sh
shelf --help
shelf publish --help
shelf shares create --help
shelf --version
```

`--help` and `--version` write to stdout and exit `0`, but they are **not** JSON. Do not feed them to a JSON parser.

## Running from this repository

Run `pnpm check` before you commit.

The published binary is `shelf`, installed with `brew install amitray007/tap/shelf`. Inside this repo, run the built CLI through the workspace script:

```sh
pnpm shelf artifacts list --profile default
```

Build it first with `pnpm build`. The CLI talks only to the public `/api/v1` contract.
