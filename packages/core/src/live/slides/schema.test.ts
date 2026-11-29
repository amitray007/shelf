import { describe, expect, it } from 'vitest';

import {
  liveSlidesSchema,
  parseSlideMarkdown,
  renderSlidesMarkdown,
  validateSlideChart,
} from './schema.js';

describe('slide schema', () => {
  it('round-trips rich text and stable slide metadata in a DOM-free deck', () => {
    const schema = liveSlidesSchema();
    const deck = schema.nodeFromJSON({
      type: 'doc',
      content: [
        {
          type: 'slide',
          attrs: { slideId: 'opening', layout: 'title' },
          content: parseSlideMarkdown('# Opening\n\n**Bold**'),
        },
        {
          type: 'slide',
          attrs: { slideId: 'details', layout: 'two-column' },
          content: parseSlideMarkdown('Second slide'),
        },
      ],
    });
    expect(() => deck.check()).not.toThrow();
    expect(deck.firstChild?.attrs.slideId).toBe('opening');
    expect(deck.lastChild?.attrs.layout).toBe('two-column');
    expect(renderSlidesMarkdown(deck.toJSON())).toBe(
      '# Opening\n\n**Bold**\n\n---\n\nSecond slide',
    );
  });

  it('rejects a paragraph directly under the deck', () => {
    expect(() =>
      liveSlidesSchema()
        .nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph' }] })
        .check(),
    ).toThrow();
  });

  it('validates field-only chart encodings against the slot', () => {
    const fields = new Set(['revenue']);
    const spec = { mark: 'bar', encoding: { y: { field: 'revenue', type: 'quantitative' } } };
    expect(validateSlideChart(spec, fields)).toBe(true);
    expect(validateSlideChart(Object.create(spec), fields)).toBe(false);
    expect(validateSlideChart(spec, new Set(['cost']))).toBe(false);
    expect(
      validateSlideChart({ ...spec, data: { url: 'https://example.test/data.json' } }, fields),
    ).toBe(false);
    expect(
      validateSlideChart({ ...spec, transform: [{ calculate: 'datum.revenue' }] }, fields),
    ).toBe(false);
  });
});
