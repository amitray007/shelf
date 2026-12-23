import { describe, expect, it } from 'vitest';

import { anchoredScroll, pinchScale } from '../src/components/preview/pinch.js';

describe('pinch zoom', () => {
  it('scales with the finger spread inside the limits', () => {
    expect(pinchScale(1, 100, 200, 0.5, 4)).toBe(2);
    expect(pinchScale(1, 100, 10, 0.5, 4)).toBe(0.5);
    expect(pinchScale(3, 100, 300, 0.5, 4)).toBe(4);
    expect(pinchScale(1.5, 0, 300, 0.5, 4)).toBe(1.5);
  });

  it('keeps the focal point still while the content grows', () => {
    expect(anchoredScroll(0, 100, 2)).toBe(100);
    expect(anchoredScroll(50, 100, 1)).toBe(50);
  });
});
