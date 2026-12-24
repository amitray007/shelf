import { randomUUID } from 'node:crypto';

import { ShelfCoreError } from '@shelf/core';
import {
  generateUniqueIds,
  liveDocExtensions,
  liveDocField,
  liveMarkdown,
  parseLiveMarkdown,
  trimEndOf,
} from '@shelf/core/live/doc';
import { type JSONContent, liveSlidesExtensions, liveSlidesField } from '@shelf/core/live/slides';
import { prosemirrorToYDoc } from '@tiptap/y-tiptap';
import * as Y from 'yjs';

import { docSchema, readRichText, slidesSchema } from './rich-text.js';
import { invalidSlot } from '../slots.js';

const extensions = liveDocExtensions();
const markdown = liveMarkdown();
const slidesExtensions = liveSlidesExtensions();
const maxMarkdownBytes = 256 * 1024;
const markdownOrigin = 'https://shelf.invalid';

function invalid(message: string) {
  return new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function excerpt(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function trimBlankLines(body: string): string {
  return trimEndOf(body.replace(/^(?:[ \t]*\n)+/u, ''), ' \t\n');
}

function blockText(node: JSONContent): string {
  return node.text ?? (node.content ?? []).map(blockText).join(' ');
}

function checkBlocks(blocks: readonly JSONContent[]) {
  for (const block of blocks) {
    try {
      docSchema.nodeFromJSON(block).check();
    } catch {
      throw invalid(
        `Markdown imports cannot convert this ${block.type ?? 'block'}: ${excerpt(blockText(block))}`,
      );
    }
  }
}

function parseBlocks(content: string): JSONContent[] {
  const blocks = parseLiveMarkdown(content);
  checkBlocks(blocks);
  return blocks;
}

function slideBodies(tokens: ReturnType<typeof markdown.instance.lexer>) {
  const bodies: string[] = [];
  let body = '';
  for (const token of tokens) {
    if (token.type === 'hr' && token.raw.trim() === '---') {
      if (body.trim()) bodies.push(trimBlankLines(body));
      body = '';
    } else {
      body += token.raw;
    }
  }
  if (body.trim()) bodies.push(trimBlankLines(body));
  return bodies;
}

export function importMarkdown(type: 'doc' | 'slides', content: string): Uint8Array {
  if (Buffer.byteLength(content, 'utf8') > maxMarkdownBytes)
    throw invalid('Markdown imports are limited to 256 KiB.');
  try {
    const tokens = markdown.instance.lexer(content);
    markdown.instance.walkTokens(tokens, (token) => {
      if (token.type === 'html')
        throw invalid(`Markdown imports cannot contain raw HTML: ${excerpt(token.raw)}`);
      if (token.type === 'link')
        markdown.instance.walkTokens(token.tokens ?? [], (child) => {
          if (child.type === 'image')
            throw invalid(`Markdown imports cannot link an image: ${excerpt(token.raw)}`);
        });
      if ((token.type === 'link' || token.type === 'image') && typeof token.href === 'string') {
        const url = URL.parse(token.href, markdownOrigin);
        if (url === null)
          throw invalid(`Markdown imports cannot read this address: ${excerpt(token.raw)}`);
        // Relative paths follow both base origins, including when an external URL names the first host.
        const alternateOrigin = 'http://alternate.invalid';
        if (
          token.type === 'image' &&
          (url.origin !== markdownOrigin ||
            new URL(token.href, alternateOrigin).origin !== alternateOrigin)
        )
          throw invalidSlot(
            'Markdown imports cannot contain external images.',
            'importContent/content',
            'remove the external image or use a relative image path',
          );
        if (
          url.protocol !== 'https:' &&
          url.protocol !== 'http:' &&
          !(token.type === 'link' && url.protocol === 'mailto:')
        )
          throw invalid(
            `Markdown imports contain an unsupported link or image URL: ${excerpt(token.raw)}`,
          );
      }
    });
    const slides = type === 'slides';
    const json = slides
      ? {
          type: 'doc',
          content: slideBodies(tokens).map((body) => ({
            type: 'slide',
            attrs: { slideId: randomUUID() },
            content: parseBlocks(body),
          })),
        }
      : { type: 'doc', content: parseBlocks(content) };
    if (!slides && json.content.length === 0) json.content = [{ type: 'paragraph' }];
    const schema = slides ? slidesSchema : docSchema;
    const node = schema.nodeFromJSON(
      generateUniqueIds(json, slides ? slidesExtensions : extensions),
    );
    node.check();
    const doc = prosemirrorToYDoc(node, slides ? liveSlidesField : liveDocField);
    try {
      readRichText(doc, type);
      return Y.encodeStateAsUpdate(doc);
    } finally {
      doc.destroy();
    }
  } catch (error) {
    if (error instanceof ShelfCoreError) throw error;
    throw invalid('Markdown content does not match the live artifact schema.');
  }
}
