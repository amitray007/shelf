# S3b: spreadsheet engine selection

**Use xlcalc 0.92.0 for the next Shelf sheet prototype. Confidence: medium.** It runs under Shelf's current CSP, matches IronCalc on all curated probes and generated formulas, recalculates incrementally, and reads and writes XLSX without a service. Pin it. The project describes itself as under heavy development. Release acceptance still needs real XLSX fixtures, bounds for untrusted formulas, and stable-ID reference behavior under structural edits. [Known differences](https://github.com/drakosha/xlcalc/blob/master/docs/limitations.md)

## Survey

As of 2026-11-29. Dates are npm release / latest default-branch commit. Sizes are minified gzip JS [+ WASM] for the measured worker bundles, or npm unpacked package sizes marked †. Worker suitability for unmeasured packages is based on upstream documentation or source.

| Engine and license | Release / commit | Calculation and runtime | Size and XLSX |
|---|---|---|---|
| [xlcalc](https://github.com/drakosha/xlcalc), MIT | 0.92.0 Nov 28 / Nov 28 | Excel-tested whitelist, incremental compiled sessions; Node and strict worker | 279 KiB; native JS read/write via separate entry |
| [Formualizer](https://www.npmjs.com/package/formualizer), MIT OR Apache-2.0 | 0.16.0 Nov 29 / Nov 28 | 400+ advertised, Arrow storage, dirty graph; Node and worker with WASM permission | 15 + 4,012 KiB; XLSX read and cache-only rewrite |
| [IronCalc](https://github.com/ironcalc/IronCalc), MIT OR Apache-2.0 | 0.9.1 Oct 21 / Nov 26 | Excel syntax, full formula sweep on this path; support graph on roadmap. Node and worker with WASM permission | 7 + 709 KiB; separate WASM package reads/writes XLSX |
| [Univer formula](https://docs.univer.ai/guides/sheets/features/core/formula), Apache-2.0 | 1.6.2 Nov 25 / Nov 28 | Broad Excel catalog, dirty-dependency recalculation; free headless Node and strict worker with lifecycle setup | 1,789 KiB; vendor XLSX conversion is Pro |
| [fast-formula-parser](https://github.com/LesterLyu/fast-formula-parser), MIT | 1.0.19 2020-11-26 / 2025-09-10 | Parser and functions, exposes dependencies for callers to schedule; Node and browser bundle | 601 KiB†; no XLSX |
| [Formula.js](https://www.npmjs.com/package/@formulajs/formulajs), MIT | 4.6.1 Jul 28 / Nov 17 | JS function catalog, no parser or graph. Node/browser; S3 hybrid passed 91/100 and failed the diamond | 115 KiB gzip with parser in S3; no XLSX |
| [xlsx-calc](https://www.npmjs.com/package/xlsx-calc), MIT | 0.9.2 2024-08-16 / 2024-09-02 | Base functions plus Formula.js plug-in; workbook pass, no incremental API. Node and browser build | 393 KiB†; SheetJS handles file I/O |
| [HyperFormula](https://github.com/handsontable/hyperformula), GPL-3.0/commercial | 3.5.0 Oct 9 / Oct 15 | 400+ functions, incremental range graph; headless JS for Node/browser | 13.4 MiB†; separate XLSX layer. Excluded |
| [TrueCalc](https://github.com/truecalc/core#readme), MIT core / Elastic-2.0 workbook | 9.1.2 Sep 3 / Sep 3 | 518 catalog entries; core is stateless WASM in Node/browser. Incremental graph is in workbook; last MIT line 8.2.2 | 1.9 MiB† core; no verified XLSX path. Current workbook excluded |
| [SheetXL](https://github.com/sheetxl/sheetxl/blob/main/LICENSE.md), MIT formulas / commercial SDK | 1.0.7 Nov 19 / Nov 19 repo push | TypeScript successor to fast-formula-parser; graph and XLSX SDK excluded | 1.1 MiB† formulas |
| [EqualTo](https://docs.equalto.com/), hosted API | No embeddable release or permissive runtime license verified | Remote workbook simulation; runtime coverage, graph and bundle undisclosed | XLSX via service. Excluded |

[Univer headless docs](https://docs.univer.ai/guides/sheets/getting-started/node) and [file exchange docs](https://docs.univer.ai/server/import-export) separate calculation from paid services. The harness uses core, sheets, formula, and sheets-formula packages only. A headless browser worker needs the `Rendered` lifecycle stage advanced explicitly.

## Architecture lessons

- Google Sheets moved its Java calculation worker from JS to WasmGC. Keep calculation isolated from rendering and measure worker startup, memory and edit latency independently. [Google case study](https://web.dev/case-studies/google-sheets-wasmgc)
- Excel tracks dirty cells and maintains a calculation chain. Its web service supports workbook calculation. Public documentation does not establish browser worker placement. HyperFormula reuses range nodes, and TACO compresses repeated graph structure. Test fan-out, overlapping ranges, cycles and volatile functions alongside chains. [Excel performance](https://learn.microsoft.com/en-us/office/vba/excel/concepts/excel-performance/excel-improving-calculation-performance) · [Excel web](https://learn.microsoft.com/en-us/office365/servicedescriptions/office-online-service-description/excel-online) · [Range graph](https://handsontable.com/docs/hyperformula/guide/dependency-graph) · [TACO](https://arxiv.org/abs/2302.05482)
- Notion, Airtable and Rows have property, linked-record or column formula models. Grist (Apache-2.0, v1.7.23 Nov 28) tracks row-dependent Python formulas in a separate sandbox process. Quadratic's published self-host repo reserves rights. Figma uses stable object IDs and atomic ordering changes. Keep Yjs inputs canonical and calculate locally from each merged revision. [Notion](https://www.notion.com/help/formula-syntax) · [Airtable](https://support.airtable.com/articles/8927322518-lookup-field-overview) · [Rows](https://rows.com/docs/using-formula-columns) · [Grist](https://github.com/gristlabs/grist-core/blob/main/sandbox/grist/engine.py) · [Quadratic license](https://github.com/quadratichq/quadratic-selfhost/blob/main/LICENSE) · [Figma](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

## Measurements

Boat `bx_rqf6kxkj`, 4 CPUs, 7,941 MiB, Node 24.22.1, headless Chrome 151.0.7922.108. `uname -a`: `Linux box-node-8aa867fcdec68cd4 6.8.0-117-generic #117-Ubuntu SMP PREEMPT_DYNAMIC Tue May 5 19:26:24 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux`.

From this folder: `heavy pnpm install --ignore-workspace --frozen-lockfile`, `heavy node s3b/build.mjs`, `heavy bash s3b/bench.sh`, `heavy node s3b/browser.mjs`. One discarded warm-up and five measured runs per engine/size, rotating order. Times are ms, memory MiB, median [min–max]. Load includes input conversion; full includes graph/session creation where applicable. Timings exclude initialization, workbook generation and output checks. Raw runs, CSP checks and probes are in [s3b-results.json](s3b-results.json).

| Node, 100k cells | Load | Full | Chain edit | Peak RSS |
|---|---:|---:|---:|---:|
| IronCalc | 270.6 [263.3–273.2] | 47.2 [44.7–47.6] | 61.3 [59.1–63.3] | 484.1 [470.6–503.3] |
| Formualizer | 50.4 [48.7–52.4] | 215.8 [206.7–231.6] | 1.7 [1.7–1.9] | 229.7 [222.3–233.4] |
| xlcalc | 45.2 [37.1–45.7] | 275.7 [266.5–292.3] | 4.9 [4.7–5.6] | 320.8 [308.9–323.3] |
| Univer | 30.0 [27.8–33.3] | 1136.9 [1120.0–1172.7] | 508.7 [507.1–529.4] | 642.2 [630.1–654.4] |

| Chromium worker | Cells | Load | Full | Chain edit | Used JS heap |
|---|---:|---:|---:|---:|---:|
| IronCalc | 20k | 106.8 [97.2–115.5] | 29.2 [24.1–44.6] | 19.0 [11.9–23.1] | 2.4 [2.4–2.5] |
| Formualizer | 20k | 29.6 [27.7–51.0] | 111.4 [104.9–172.5] | 1.4 [1.1–5.3] | 2.2 [2.1–3.1] |
| xlcalc | 20k | 8.5 [7.9–12.3] | 110.8 [91.1–142.1] | 3.3 [2.7–8.3] | 13.2 [10.9–15.1] |
| Univer | 20k | 29.3 [27.2–40.2] | 331.4 [311.0–459.7] | 107.6 [103.5–132.3] | 56.1 [55.5–58.7] |
| IronCalc | 100k | 322.3 [299.8–345.8] | 61.0 [46.5–69.2] | 66.0 [55.4–70.1] | 6.3 [6.3–6.4] |
| Formualizer | 100k | 72.0 [60.7–101.0] | 321.1 [316.6–372.7] | 3.2 [1.6–7.6] | 10.0 [9.6–21.8] |
| xlcalc | 100k | 49.4 [36.8–53.4] | 316.8 [258.8–357.6] | 5.2 [4.6–13.0] | 52.0 [45.6–57.6] |
| Univer | 100k | 36.5 [35.3–53.3] | 1121.9 [1041.6–1181.5] | 454.3 [450.1–487.5] | 176.7 [167.1–183.5] |

The worker heap is one CDP sample after the edit. It excludes WASM linear memory and cannot be compared with Node peak RSS. Both WASM engines failed initialization under `script-src 'self'` and passed with `'wasm-unsafe-eval'` on the worker response. xlcalc and Univer ran under `'self'`. Browser tails changed 201→209 and 1001→1009.

IronCalc, Formualizer, xlcalc and Univer each passed **100/100** S3 probes (one expression per common function). Univer stores booleans as typed 1/0, which the adapter converts. All 24 Node runs matched on the 28,999 non-chain formula outputs, with zero errors, and produced the expected chain tail 1001→1009. All 14 S3 tests passed. The xlcalc smoke test recalculated a diamond on two merged Yjs replicas and round-tripped its formula and cached result through XLSX. This covers synthetic data and Chromium. Worker startup, Safari, complex imports, cycles and structural CRDT edits remain unmeasured.
