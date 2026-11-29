# S3: sheet engine and Yjs model

**Recommendation: IronCalc 0.9.1**: 100/100 probes versus 91/100 for the Formula.js adapter, matching generated formula outputs, and XLSX support. Formula.js is faster on chain edits but needs graph and compatibility work. **Move sheets out of v1** if representative XLSX, function semantics, browser performance, or collaboration/recalculation fail acceptance.

## Run and checks

Install: `heavy pnpm install --ignore-workspace`. `heavy pnpm bundle` passed (esbuild, minified browser ESM); `heavy pnpm test` passed 14 tests. Initial test failed on a Node strip-only parameter property; fixed. `heavy node --experimental-strip-types coverage.ts > coverage.json` completed: see table. `heavy node --experimental-strip-types verify-workbook.ts` passed: 100,000 cells, 29,998 formulas, zero errors or mismatches; numeric comparison tolerance 1e-9. Workbook is synthetic.

Yjs stores inputs keyed by stable IDs. Different-cell edits survive, concurrent inserts converge, and 200 agent writes use one transaction. Concurrent deletion wins **visibility**; the edit remains orphaned. GC, undo, ID uniqueness, structural references and same-cell conflicts need design.

## Measurements

After bundle build, `heavy bash -c 'for n in 0 1 2 3 4 5; do node --experimental-strip-types bench.ts iron; node --experimental-strip-types bench.ts formula; done' | tee measurements.jsonl` alternated separate Node processes; first pair warm-up, next five measured. Times: ms; peak RSS: KiB; median [min–max]. RSS includes inputs, Node and parser imports for both. IronCalc pauses evaluation during load; full includes resume plus evaluate, edit includes setUserInput plus evaluate. Formula load stores inputs; full parses/evaluates and builds its graph. No rendering or network.

| Engine | Load | Full | Edit chain | Peak RSS KiB |
|---|---:|---:|---:|---:|
| IronCalc | 282.0 [277.7–286.7] | 51.4 [48.4–53.3] | 67.6 [63.9–69.4] | 478436 [374084–503844] |
| Formula.js | 16.5 [15.3–18.4] | 258.9 [250.6–276.0] | 5.8 [5.6–7.0] | 242104 [227068–245420] |

Tail: 1001 → 1009 in every run. Browser bytes (minified JS / gzip JS; WASM / gzip WASM): IronCalc 24,793 / 6,441; 2,090,515 / 726,220. Formula.js + parser 414,927 / 117,968; no WASM. IronCalc XLSX variant WASM alone: 2,546,925 / 921,508. Excludes app, Yjs and XLSX integration.

Box: 4 CPUs, 7.8 GiB RAM, Node v24.22.1; `Linux box-node-b4d3d147ea152c9d 6.8.0-117-generic #117-Ubuntu SMP PREEMPT_DYNAMIC Tue May 5 19:26:24 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux`.

## Function probes

A **curated 100 common functions**, not a verified top-100 ranking: no authoritative usage dataset was available. Yes means one known-value expression passed, not full Excel semantics. DATE, TIME, PI, NA, EDATE and EOMONTH are nested probes. Expressions and observations: `coverage.ts`, `coverage.json`. I = IronCalc; F = Formula.js/parser adapter; no is an adapter failure, not necessarily a library gap.

| Function | I | F | Function | I | F |
|---|:---:|:---:|---|:---:|:---:|
| SUM | yes | yes | MATCH | yes | yes |
| AVERAGE | yes | yes | XLOOKUP | yes | no |
| IF | yes | yes | XMATCH | yes | no |
| IFERROR | yes | no | LOOKUP | yes | yes |
| IFNA | yes | yes | CHOOSE | yes | no |
| IFS | yes | yes | ROW | yes | yes |
| AND | yes | yes | COLUMN | yes | yes |
| OR | yes | yes | ROWS | yes | yes |
| NOT | yes | yes | COLUMNS | yes | yes |
| TRUE | yes | yes | LEFT | yes | yes |
| FALSE | yes | yes | RIGHT | yes | yes |
| COUNT | yes | yes | MID | yes | yes |
| COUNTA | yes | yes | LEN | yes | yes |
| COUNTBLANK | yes | no | TRIM | yes | yes |
| COUNTIF | yes | yes | UPPER | yes | yes |
| COUNTIFS | yes | yes | LOWER | yes | yes |
| SUMIF | yes | yes | PROPER | yes | yes |
| SUMIFS | yes | yes | CONCATENATE | yes | yes |
| AVERAGEIF | yes | yes | CONCAT | yes | yes |
| AVERAGEIFS | yes | yes | TEXTJOIN | yes | yes |
| MIN | yes | yes | TEXT | yes | yes |
| MAX | yes | yes | VALUE | yes | yes |
| MEDIAN | yes | yes | FIND | yes | yes |
| MODE | yes | no | SEARCH | yes | yes |
| LARGE | yes | yes | SUBSTITUTE | yes | yes |
| SMALL | yes | yes | REPLACE | yes | yes |
| RANK | yes | no | REPT | yes | yes |
| ROUND | yes | yes | EXACT | yes | yes |
| ROUNDUP | yes | yes | CLEAN | yes | yes |
| ROUNDDOWN | yes | yes | CHAR | yes | yes |
| INT | yes | yes | CODE | yes | yes |
| TRUNC | yes | yes | DATE | yes | yes |
| ABS | yes | yes | YEAR | yes | yes |
| MOD | yes | yes | MONTH | yes | yes |
| POWER | yes | yes | DAY | yes | yes |
| SQRT | yes | yes | HOUR | yes | yes |
| PRODUCT | yes | yes | MINUTE | yes | yes |
| SUMPRODUCT | yes | yes | SECOND | yes | yes |
| SUMSQ | yes | yes | TIME | yes | yes |
| CEILING | yes | yes | WEEKDAY | yes | yes |
| FLOOR | yes | yes | DAYS | yes | yes |
| MROUND | yes | yes | DATEDIF | yes | yes |
| EVEN | yes | yes | EOMONTH | yes | yes |
| ODD | yes | yes | EDATE | yes | yes |
| SIGN | yes | yes | ISNUMBER | yes | yes |
| QUOTIENT | yes | yes | ISTEXT | yes | yes |
| PI | yes | yes | ISBLANK | yes | no |
| VLOOKUP | yes | yes | ISERROR | yes | no |
| HLOOKUP | yes | yes | ISNA | yes | yes |
| INDEX | yes | yes | NA | yes | yes |

## Limitations and sources

The Formula.js graph discovers references during evaluation, assumes topological input order, and lacks correct scheduling, cycles, structural changes and blank/error semantics. `heavy node --experimental-strip-types verify-diamond.ts` returned 5 instead of 6. Dynamic references and volatile functions need work; parser-supplied context functions make this a hybrid. Formula.js cannot import/export XLSX alone. XLSX round trip passed; complex files remain untested. [SheetJS CE](https://cdn.sheetjs.com/xlsx-latest/package/LICENSE) (Apache-2.0, CDN distribution) and [ExcelJS](https://github.com/exceljs/exceljs/blob/master/LICENSE) (MIT) are candidates for a separate Formula.js import/export adapter, not tested here.

Sources: [IronCalc WASM bindings](https://github.com/ironcalc/IronCalc/tree/main/bindings/wasm), [parser API](https://github.com/LesterLyu/fast-formula-parser), [Formula.js API](https://github.com/formulajs/formulajs), [Yjs shared types](https://docs.yjs.dev/api/shared-types/y.array). Installed direct licenses: IronCalc MIT OR Apache-2.0, Formula.js/parser/Yjs/esbuild MIT; transitive licenses are MIT or Apache-2.0 (jstat declares none in package.json but ships MIT LICENSE). Browser execution remains untested.
