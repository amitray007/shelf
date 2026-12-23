import { describe, expect, it } from 'vitest';

import { sheetCloses, sheetOffset } from '../src/components/sheet/sheet-drag.js';

describe('bottom sheet drag', () => {
  it('follows the finger down and resists upward', () => {
    expect(sheetOffset(120, 400)).toBe(120);
    expect(sheetOffset(-80, 400)).toBeLessThan(0);
    expect(sheetOffset(-80, 400)).toBeGreaterThan(-20);
  });

  it('closes after a long pull and stays open after a short one', () => {
    expect(sheetCloses(200, 0, 400)).toBe(true);
    expect(sheetCloses(60, 0, 400)).toBe(false);
  });

  it('closes on a quick flick from a short distance', () => {
    expect(sheetCloses(40, 1.2, 400)).toBe(true);
  });

  it('stays open when the finger throws it back up', () => {
    expect(sheetCloses(300, -0.5, 400)).toBe(false);
  });
});
