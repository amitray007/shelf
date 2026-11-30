import { Readable } from 'node:stream';

import { isSlideLayout, type JSONContent } from '@shelf/core/live/slides';

import { chartDataUri, type SlideChartImages } from './chart-render.js';
import { type ExportImages, imageLabel, safeExportLink } from '../export-images.js';

const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};
const escape = (value: string) => value.replace(/[&<>"]/gu, (char) => entities[char] ?? char);

const tags: ReadonlyMap<string, string> = new Map([
  ['paragraph', 'p'],
  ['blockquote', 'blockquote'],
  ['bulletList', 'ul'],
  ['orderedList', 'ol'],
  ['listItem', 'li'],
  ['table', 'table'],
  ['tableRow', 'tr'],
  ['tableHeader', 'th'],
  ['tableCell', 'td'],
]);
const markTags: ReadonlyMap<string, string> = new Map([
  ['bold', 'strong'],
  ['italic', 'em'],
  ['strike', 's'],
  ['underline', 'u'],
  ['code', 'code'],
]);

function render(node: JSONContent, charts: SlideChartImages, images: ExportImages): string {
  if (node.text !== undefined) {
    let text = escape(node.text);
    for (const mark of node.marks ?? []) {
      const tag = markTags.get(mark.type);
      if (tag !== undefined) text = `<${tag}>${text}</${tag}>`;
      if (mark.type === 'link') {
        const href = safeExportLink(mark.attrs?.href);
        if (href !== undefined) text = `<a href="${escape(href)}" rel="noreferrer">${text}</a>`;
      }
    }
    return text;
  }
  switch (node.type) {
    case 'hardBreak':
      return '<br>';
    case 'horizontalRule':
      return '<hr>';
    case 'chart': {
      const chart = charts.get(node);
      return chart ? `<img alt="Chart" src="${chartDataUri(chart)}">` : '';
    }
    case 'image': {
      const image = images.get(node);
      if (image === undefined) return escape(imageLabel(node));
      const alt = node.attrs?.alt;
      const label = escape(typeof alt === 'string' ? alt : '');
      return `<img alt="${label}" src="data:${image.mediaType};base64,${image.data.toString('base64')}">`;
    }
    default: {
      let content = '';
      for (const child of node.content ?? []) content += render(child, charts, images);
      if (node.type === 'codeBlock') return `<pre><code>${content}</code></pre>`;
      const level = node.attrs?.level;
      const tag =
        node.type === 'heading' &&
        typeof level === 'number' &&
        Number.isInteger(level) &&
        level >= 1 &&
        level <= 6
          ? `h${level}`
          : tags.get(node.type ?? '');
      return tag === undefined ? content : `<${tag}>${content}</${tag}>`;
    }
  }
}

const header = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Shelf deck</title>
<style>
html{scroll-snap-type:y mandatory}
body{margin:0;color:#171717;background:#fff;font:18px system-ui,sans-serif}
section{box-sizing:border-box;padding:7%;min-height:100svh;scroll-snap-align:start;overflow-wrap:anywhere}
section:is([data-layout=title],[data-layout=section]){display:grid;align-content:center}
section[data-layout=two-column]{column-count:2;column-gap:3em}
section[data-layout=two-column]>:is(h1,h2,nav){column-span:all}
img{max-width:100%;max-height:55vh;object-fit:contain}
table{border-collapse:collapse}td,th{padding:.5em;border:1px solid}
nav{display:flex;gap:1em;margin-top:2em}
</style></head><body><main>`;

export function exportSlidesHtml(
  deck: JSONContent,
  charts: SlideChartImages,
  images: ExportImages,
  signal: AbortSignal,
): Readable {
  function* slides() {
    yield header;
    const nodes = deck.content ?? [];
    for (const [index, node] of nodes.entries()) {
      signal.throwIfAborted();
      const layout = isSlideLayout(node.attrs?.layout) ? node.attrs.layout : 'title-and-body';
      const previous = index > 0 ? `<a href="#slide-${index}">Previous</a>` : '';
      const next = index + 1 < nodes.length ? `<a href="#slide-${index + 2}">Next</a>` : '';
      yield `<section id="slide-${index + 1}" data-layout="${layout}">${render(node, charts, images)}<nav>${previous}${next}</nav></section>`;
    }
    yield '</main></body></html>';
  }
  return Readable.from(slides(), { signal });
}
