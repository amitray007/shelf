import { describe, expect, it } from 'vitest';

import { formatClipboard, parseClipboard } from '../src/live/editors/sheet/clipboard.js';

describe('sheet clipboard', () => {
  it.each([
    [
      '1\t2\r\n3\t4\r\n',
      [
        ['1', '2'],
        ['3', '4'],
      ],
    ],
    ['"two\nlines"\tnext\nlast', [['two\nlines', 'next'], ['last']]],
    ['"a ""b"""\t"c\td"', [['a "b"', 'c\td']]],
    ['5" pipe\t"loose" text\t"open', [['5" pipe', '"loose" text', '"open']]],
    ['a\t\n\n\tb', [['a', ''], [''], ['', 'b']]],
    ['a\t', [['a', '']]],
    ['', [['']]],
  ])('parses %j', (text, records) => {
    expect(parseClipboard(text)).toEqual(records);
  });

  it('reads back what it writes', () => {
    const records = [
      ['two\nlines', 'tab\there', '"quoted"'],
      ['5" pipe', '', '=SUM(A1:A2)'],
    ];
    expect(parseClipboard(formatClipboard(records))).toEqual(records);
  });
});
