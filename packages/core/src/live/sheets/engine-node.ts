import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { initSync, Model } from '@ironcalc/wasm';
import { ironCalcEngine, runSheetWork, type SheetWork } from './engine.js';

const wasm = (entry: string) => readFileSync(fileURLToPath(new URL('wasm_bg.wasm', entry)));

export async function runNodeSheetWork(work: SheetWork) {
  initSync({ module: wasm(import.meta.resolve('@ironcalc/wasm')) });
  if (work.kind === 'evaluate') return runSheetWork(ironCalcEngine(Model), work);
  const xlsx = await import('@ironcalc/wasm-xlsx');
  xlsx.initSync({ module: wasm(import.meta.resolve('@ironcalc/wasm-xlsx')) });
  return runSheetWork(ironCalcEngine(Model, xlsx.Model), work);
}
