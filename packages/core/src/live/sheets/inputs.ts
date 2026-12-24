const signedNumber =
  /^[+-][$€]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[%€]?$/iu;
// The engine would drop leading zeros, digits past the fifteenth, or a phone number's plus sign.
const lossyNumber = /^(?:[+-]?(?:0\d|\d{16})[\d.,e%]*|\+\d{8,})$/iu;

function isSignedText(input: string) {
  return /^[+-]/u.test(input) && (!signedNumber.test(input) || lossyNumber.test(input));
}

export function csvSheetInput(value: string): string {
  const literal = /^[=']/u.test(value) || isSignedText(value) || lossyNumber.test(value.trim());
  return literal ? `'${value}` : value;
}

/** Keeps signed text such as "-5 apples", which the engine would cut to "-5". */
export function typedSheetInput(input: string): string {
  const literal = isSignedText(input) && (lossyNumber.test(input) || !isSignedFormula(input));
  return literal ? `'${input}` : input;
}

const operand =
  /\s*(?:[+\-@]|(?<open>[({]|[\p{L}_][\p{L}\p{N}_.]*\s*\()|(?<value>"(?:[^"]|"")*"|#[A-Z/\d]+[!?]?|(?:'(?:[^']|'')*'!|[\p{L}_][\p{L}\p{N}_.]*!)?(?:\$?[A-Z]{1,3}\$?[1-9]\d{0,6}#?|\$?[A-Z]{1,3}\s*:\s*\$?[A-Z]{1,3}|\$?[1-9]\d{0,6}\s*:\s*\$?[1-9]\d{0,6}|TRUE|FALSE)(?![\p{L}\p{N}_.])|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?))/iuy;
const operator = /\s*(?:(?<close>[)}])|(?<separator>[,;])|%|<>|[<>]=|[+\-*/^&=<>:])/uy;

function matchAt(pattern: RegExp, input: string, offset: number) {
  pattern.lastIndex = offset;
  return pattern.exec(input);
}

/** Checks that operands and operators alternate, because the engine ignores what follows a gap. */
function isSignedFormula(input: string) {
  let depth = 0;
  let expectsOperand = true;
  let offset = 0;
  const end = input.trimEnd().length;
  while (offset < end) {
    const token = expectsOperand ? matchAt(operand, input, offset) : null;
    if (token) {
      offset += token[0].length;
      if (token.groups?.open) depth++;
      if (token.groups?.value) expectsOperand = false;
      continue;
    }
    const next = matchAt(operator, input, offset);
    if (!next) return false;
    offset += next[0].length;
    const { close, separator } = next.groups ?? {};
    if (close) {
      if (--depth < 0) return false;
      expectsOperand = false;
    } else if (separator) {
      if (depth === 0) return false;
      expectsOperand = true;
    } else if (expectsOperand) return false;
    else if (!next[0].endsWith('%')) expectsOperand = true;
  }
  return depth === 0 && !expectsOperand;
}
