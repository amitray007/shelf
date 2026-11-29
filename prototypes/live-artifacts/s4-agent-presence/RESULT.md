# S4 · Agent presence and pacing in a live document

## Decision

Use a headless Hocuspocus provider over loopback for Yjs agents in KTD6. Node 24's native WebSocket worked with Hocuspocus 4.9.0. Two independent Chromium contexts saw Release bot select the old summary, then move its caret through the replacement. The provider owns an independent awareness ID and its lifecycle, and the spike waited for the server to acknowledge writes before closing the socket. [Agent peer](agent.mjs#L141) · [Two-viewer test](agent.spec.mjs#L44) · [Provider configuration](https://tiptap.dev/docs/hocuspocus/provider/configuration)

`openDirectConnection` applied edits but created no peer awareness. A separate Yjs Awareness instance worked when its encoded updates and removal were explicitly forwarded to the server document. Keep that bridge as an in-process option if the integration needs direct transaction context. It leaves heartbeat, cleanup and provenance integration with Shelf. Update KTD6 to require a presence-capable peer and identify the provider as the default. The visual and pacing requirements in LR10–LR12 can stand. [Direct peer and bridge](agent.mjs#L161) · [Direct comparison](agent.spec.mjs#L136) · [Yjs awareness](https://github.com/yjs/y-protocols#awareness)

## Implementation

- Parse one top-level Markdown block with Tiptap's MIT `MarkdownManager` using StarterKit and UniqueID on both peers. Validate ProseMirror JSON, keep the replaced block's ID, and assign a new ID on insert. The Node process uses no DOM or editor instance. `@tiptap/y-tiptap`, Tiptap's Y-ProseMirror binding, applies the update to the target Y.XmlElement. The browser verified bold text and a heading. A Node smoke check also parsed a list with distinct nested IDs. A raw `<p>` example became literal text. [Markdown adapter](markdown.mjs#L6) · [Scoped write](agent.mjs#L83) · [Markdown API](https://tiptap.dev/docs/editor/markdown/api/markdown-manager) · [Binding](https://github.com/ueberdosis/tiptap/tree/main/packages/y-tiptap)
- With humans present at operation start, publish a Yjs relative-position selection, wait 300 ms, and apply three words every 75 ms. Publish a collapsed caret at the end of each new prefix. Without humans, use one transaction for the same Markdown. Both viewers retained a human edit to the separate notes block. [Pacer](agent.mjs#L93)
- Style the caret with the CollaborationCaret render hook. Keep agent kind and status at the awareness root and mirror them into `user` for the hook. The fixed status, name, purple caret and CSS robot icon appeared in both screenshots. [Awareness shape](agent.mjs#L15) · [Caret](caret.js#L1) · [Caret API](https://tiptap.dev/docs/editor/extensions/functionality/collaboration-caret) · [Avery](screenshots/avery.png) · [Morgan](screenshots/morgan.png)

## Run and checks

From this directory with Node 24, pnpm 10 and Chrome installed:

```sh
heavy pnpm install --ignore-workspace --frozen-lockfile
node check-licenses.mjs
heavy pnpm build
heavy pnpm test
heavy pnpm test --repeat-each=3
```

- Frozen install and installed-manifest audit passed. All 92 installed packages declared MIT, Apache-2.0, BSD (including 0BSD), or ISC. The initial Vite 8 install failed the audit because it requires MPL-2.0 Lightning CSS. Vite 7.3.8 uses PostCSS by default and the clean lock omits that optional peer. This tooling choice is confined to the spike. `pnpm licenses list --json` scanned the parent workspace and failed on its missing package cache, so the local audit reads installed manifests directly. pnpm left esbuild's install script off. Build and tests used its installed platform binary.
- Build passed. The initial client bundle was 796.43 kB minified and 251.26 kB gzip. Vite warned about the chunk size and ignored Tiptap React's client directive.
- Plain Chromium suite passed 2/2 before the final CSS update. Repeat suite passed 6/6 with Chrome 151.0.7922.108 after the update. Initial runs exposed a `pnpm server` command collision, missing mirrored awareness fields and brittle polling for short-lived DOM states. Explicit script invocation and in-page observation fixed those failures.
- `node --input-type=module` Markdown smoke check passed for nested IDs, bold inside a list and rejection of two top-level paragraphs. `file screenshots/*.png` confirmed two 1000 × 560 PNGs. Visual inspection confirmed partial text, the agent label and Morgan's note in both.
- For manual use run `pnpm run server` and `pnpm dev` in separate terminals. Open `http://127.0.0.1:4174/?viewer=Avery` and the same page with `viewer=Morgan`. Click **Rewrite summary**.

## Measurements

Three runs used the same 43-word Markdown replacement on identically seeded documents. The two-viewer edit produced 15 writes in 1,368–1,391 ms, first write after 301–309 ms, with 75–85 ms between writes. Zero viewers produced one write in 0.32–0.52 ms. HTTP including provider startup and acknowledgement took 1,403–1,492 ms paced and 26–33 ms unpaced. The in-process peers took about 377 ms for two writes without a caret and 453–454 ms for three writes with a bridged caret, using different payloads.

## Open questions

- LR10 keeps visitors invisible. Count authorized view connections on the server, including read-only visitors who publish no awareness. The spike counts non-agent awareness at edit start. Decide how arriving or departing viewers affect pacing already in progress.
- Concurrent edits to another block converge. Same-block editing during a rewrite can overwrite a human's changes. Define conflict handling, cancellation and attribution of the incremental transactions before integration.
- Test long edits, languages without whitespace word boundaries, and status changes while the caret is stationary. The spike uses whitespace-delimited chunks and a fixed status per operation.
