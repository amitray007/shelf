import { CellValueType, LifecycleService, LifecycleStages, LocaleType, Univer, UniverInstanceType } from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula';
import SheetsEnUS from '@univerjs/sheets/locale/en-US';
import { UniverSheetsPlugin } from '@univerjs/sheets';
import { CalculationMode, UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula';
import '@univerjs/engine-formula/facade';
import '@univerjs/sheets/facade';
import '@univerjs/sheets-formula/facade';
import type { Open } from './run.ts';

export const open: Open = async () => () => {
  const univer = new Univer({ locale: LocaleType.EN_US, locales: { [LocaleType.EN_US]: SheetsEnUS } });
  univer.registerPlugin(UniverFormulaEnginePlugin);
  univer.registerPlugin(UniverSheetsPlugin);
  univer.registerPlugin(UniverSheetsFormulaPlugin, { initialFormulaComputing: CalculationMode.NO_CALCULATION });
  const api = FUniver.newAPI(univer);
  let sheet: ReturnType<NonNullable<ReturnType<typeof api.getActiveWorkbook>>['getActiveSheet']>;
  return {
    load(rows) {
      const cellData: Record<number, Record<number, { f: string } | { v: number }>> = {};
      for (const [row, col, input] of rows) {
        (cellData[row - 1] ??= {})[col - 1] = input.startsWith('=') ? { f: input } : { v: Number(input) };
      }
      univer.createUnit(UniverInstanceType.UNIVER_SHEET, {
        id: 'book', sheetOrder: ['sheet'], sheets: {
          sheet: { id: 'sheet', name: 'Sheet1', rowCount: 1000, columnCount: 100, cellData },
        },
      });
      // The calculation trigger waits for Rendered outside Node. No UI plugin advances it here.
      if (typeof globalThis.WorkerGlobalScope !== 'undefined') {
        univer.__getInjector().get(LifecycleService).stage = LifecycleStages.Rendered;
      }
      sheet = api.getActiveWorkbook()!.getActiveSheet();
    },
    async full() {
      const formula = api.getFormula();
      const done = formula.onCalculationResultApplied();
      formula.executeCalculation();
      await done;
    },
    async edit(row, col, input) {
      const done = api.getFormula().onCalculationResultApplied();
      sheet.getRange(row - 1, col - 1).setValue(input.startsWith('=') ? input : Number(input));
      await done;
    },
    value(row, col) {
      const data = sheet.getRange(row - 1, col - 1).getCellData();
      return data?.t === CellValueType.BOOLEAN ? Boolean(data.v) : data?.v;
    },
    close: () => univer.dispose(),
  };
};
