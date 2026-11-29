import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model';

import { type ReactNode, useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';

import { SlideChart } from './chart.js';
import { readShelfDesignTokens } from '../../../design/tokens.js';

function renderSlide(node: ProseMirrorNode): HTMLElement {
  return DOMSerializer.fromSchema(node.type.schema).serializeNode(node) as HTMLElement;
}

export function SlideFrame({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const size = () =>
      element.style.setProperty('--slide-scale', String(element.clientWidth / 1280));
    size();
    const observer = new ResizeObserver(size);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="slides-frame" ref={frame}>
      <div className="slides-page">{children}</div>
    </div>
  );
}

export function SlidePreview({ node }: { node: ProseMirrorNode }) {
  const container = useRef<HTMLDivElement>(null);
  const { slide, charts } = useMemo(() => {
    const element = renderSlide(node);
    const figures = [...element.querySelectorAll('.shelf-slide-chart')];
    const portals: ReturnType<typeof createPortal>[] = [];
    node.descendants((child) => {
      if (child.type.name !== 'chart') return;
      const figure = figures.shift();
      if (!figure) return;
      figure.replaceChildren();
      portals.push(createPortal(<SlideChart attrs={child.attrs} />, figure));
    });
    return { slide: element, charts: portals };
  }, [node]);
  useLayoutEffect(() => {
    container.current?.replaceChildren(slide);
  }, [slide]);
  return (
    <div className="doc-content slides-content" ref={container}>
      {charts}
    </div>
  );
}

async function inlineImage(image: HTMLImageElement) {
  const address = new URL(image.src);
  if (address.origin !== location.origin)
    throw new Error('Image must be hosted on this Shelf installation.');
  const response = await fetch(address, { mode: 'same-origin' });
  const blob = await response.blob();
  if (!response.ok || !/^image\/(?:png|jpeg|webp|gif|avif)$/iu.test(blob.type))
    throw new Error('Image is unavailable.');
  image.src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result)));
    reader.addEventListener('error', () => reject(reader.error));
    reader.readAsDataURL(blob);
  });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const download = document.createElement('a');
  download.href = url;
  download.download = filename;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function slideExportUrl(artifactId: string, format: 'html' | 'pptx', revisionId?: string) {
  const query = new URLSearchParams({ format });
  if (revisionId !== undefined) query.set('revisionId', revisionId);
  return `/api/v1/live/artifacts/${encodeURIComponent(artifactId)}/export?${query}`;
}

export async function downloadSlideExport(
  artifactId: string,
  format: 'html' | 'pptx',
  url = slideExportUrl(artifactId, format),
) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Deck export is unavailable.');
  downloadBlob(await response.blob(), `shelf-deck.${format}`);
}

export async function downloadDeck(slides: readonly ProseMirrorNode[]) {
  const { colors, typography } = readShelfDesignTokens();
  const body = document.createElement('main');
  for (const [index, node] of slides.entries()) {
    const slide = renderSlide(node);
    slide.id = `slide-${index + 1}`;
    const nav = document.createElement('nav');
    for (const [offset, label] of [
      [-1, 'Previous'],
      [1, 'Next'],
    ] as const) {
      if (index + offset < 0 || index + offset >= slides.length) continue;
      const link = document.createElement('a');
      link.href = `#slide-${index + offset + 1}`;
      link.textContent = label;
      nav.append(link);
    }
    slide.append(nav);
    body.append(slide);
  }
  await Promise.all([...body.querySelectorAll('img')].map(inlineImage));
  const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Shelf deck</title>
<style>
html{scroll-snap-type:y mandatory}
body{margin:0;background:${colors.canvas};color:${colors.text};font: ${typography.bodySize}px system-ui,sans-serif}
.shelf-slide{position:relative;box-sizing:border-box;margin:auto;padding:7%;min-height:100svh;scroll-snap-align:start;overflow-wrap:anywhere}
.shelf-slide[data-layout=title],.shelf-slide[data-layout=section]{display:grid;align-content:center}
.shelf-slide[data-layout=two-column]{column-count:2;column-gap:3em}
.shelf-slide[data-layout=two-column]>:is(h1,h2){column-span:all}
.shelf-slide[data-layout=image] img{display:block;margin-inline:auto}
h1,h2,h3{line-height:1.15}h1{font-size:clamp(2rem,5vw,5rem)}
img{max-width:100%;max-height:55vh;object-fit:contain}
table{border-collapse:collapse}td,th{padding:.5em;border:1px solid ${colors.line}}
a{color:${colors.action}}nav{display:flex;gap:1em;margin-top:2em}
</style>${body.outerHTML}</html>`;
  downloadBlob(new Blob([html], { type: 'text/html' }), 'shelf-deck.html');
}
