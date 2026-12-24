export function columnName(index: number): string {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    label = String.fromCodePoint(65 + ((n - 1) % 26)) + label;
  return label;
}

export interface SheetAxes {
  rows: readonly string[];
  columns: readonly string[];
}

export interface FormulaReferences {
  rows: [number, string][];
  columns: [number, string][];
  rowCount: number;
  columnCount: number;
}

type Axis = keyof SheetAxes;
type Locate = (axis: Axis, index: number) => number;

function columnIndex(letters: string) {
  return (
    [...letters.toUpperCase()].reduce(
      (index, letter) => index * 26 + (letter.codePointAt(0) ?? 0) - 64,
      0,
    ) - 1
  );
}

// Each match consumes a whole string, bracket, reference (group 1), or name, so the scan stays linear.
const formulaTokens =
  /"(?:[^"]|"")*(?:"|$)|'(?:[^']|'')*(?:'!?|$)|\[[^\]]*(?:\]|$)|(?<![\p{L}\p{N}_.])(\$?[A-Z]{1,3}\$?[1-9]\d{0,6}|\$?[A-Z]{1,3}\s*:\s*\$?[A-Z]{1,3}|\$?[1-9]\d{0,6}\s*:\s*\$?[1-9]\d{0,6})(?![\p{L}\p{N}_.!]|\s*\()|[\p{L}_][\p{L}\p{N}_.]*!?/giu;

/** A leading sign starts a formula too, such as "+A2" or "-SUM(A1:A3)". */
export function mayBeFormula(input: string) {
  return /^[=+-]/u.test(input);
}

function rewriteFormula(input: string, locate: Locate) {
  if (!mayBeFormula(input)) return input;
  let foreignRangeEnd = -1;
  let foreignQualifierEnd = -1;
  return input.replaceAll(
    formulaTokens,
    (token: string, reference: string | undefined, offset: number) => {
      if (token.endsWith('!')) {
        foreignQualifierEnd =
          /^(?:Sheet|'Sheet')!$/iu.test(token) && input[offset - 1] !== ']'
            ? -1
            : offset + token.length;
        return token;
      }
      if (reference === undefined) return token;
      if (offset === foreignQualifierEnd) {
        const rangeEnd = /^\s*:\s*/u.exec(input.slice(offset + token.length));
        foreignRangeEnd = rangeEnd ? offset + token.length + rangeEnd[0].length : -1;
        return token;
      }
      if (offset === foreignRangeEnd) return token;
      return token.replaceAll(/([A-Z]+|[0-9]+)/giu, (part) => {
        const axis = /^\d/u.test(part) ? 'rows' : 'columns';
        const index = axis === 'rows' ? Number(part) - 1 : columnIndex(part);
        const target = locate(axis, index);
        if (index === target) return part;
        return axis === 'rows' ? String(target + 1) : columnName(target);
      });
    },
  );
}

export function bindFormula(input: string, axes: SheetAxes): FormulaReferences | undefined {
  if (!mayBeFormula(input)) return undefined;
  const links = { rows: new Map<number, string>(), columns: new Map<number, string>() };
  rewriteFormula(input, (axis, index) => {
    const anchor = Math.min(index, axes[axis].length - 1);
    const id = axes[axis][anchor];
    if (id !== undefined) links[axis].set(anchor, id);
    return index;
  });
  // A signed number needs no references.
  if (!input.startsWith('=') && links.rows.size + links.columns.size === 0) return undefined;
  return {
    rows: [...links.rows],
    columns: [...links.columns],
    rowCount: axes.rows.length,
    columnCount: axes.columns.length,
  };
}

export function formulaProjection(axes: SheetAxes, legacy: SheetAxes) {
  const indexes = {
    rows: new Map(axes.rows.map((id, index) => [id, index])),
    columns: new Map(axes.columns.map((id, index) => [id, index])),
  };
  return (input: string, references: FormulaReferences | undefined) => {
    if (!mayBeFormula(input)) return input;
    // Signed text stored without references is from an older release that never moved it.
    if (!references && !input.startsWith('=')) return input;
    if (!references && axes.rows === legacy.rows && axes.columns === legacy.columns) return input;
    const links = references && {
      rows: new Map(references.rows),
      columns: new Map(references.columns),
    };
    return rewriteFormula(input, (axis, index) => {
      const id = links ? links[axis].get(index) : legacy[axis][index];
      if (id !== undefined) return indexes[axis].get(id) ?? index;
      const size = references
        ? axis === 'rows'
          ? references.rowCount
          : references.columnCount
        : legacy[axis].length;
      // A virtual address follows the last row or column visible when it was entered.
      if (index < size) return index;
      const tail = links ? links[axis].get(size - 1) : legacy[axis][size - 1];
      const tailIndex = tail === undefined ? undefined : indexes[axis].get(tail);
      return tailIndex === undefined ? index : index + tailIndex - (size - 1);
    });
  };
}
