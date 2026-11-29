import { randomUUID } from 'node:crypto';

import { ShelfCoreError } from '@shelf/core';
import {
  generateUniqueIds,
  liveDocExtensions,
  liveDocField,
  MarkdownManager,
} from '@shelf/core/live/doc';
import { liveSlidesExtensions, liveSlidesField } from '@shelf/core/live/slides';
import { prosemirrorToYDoc } from '@tiptap/y-tiptap';
import * as Y from 'yjs';

import { docSchema, readRichText, slidesSchema } from './rich-text.js';
import { invalidSlot } from '../slots.js';

const extensions = liveDocExtensions();
const markdown = new MarkdownManager({ extensions });
const slidesExtensions = liveSlidesExtensions();
const maxMarkdownBytes = 256 * 1024;
const markdownOrigin = 'https://shelf.invalid';

function invalid(message: string) {
  return new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function slideBodies(tokens: ReturnType<typeof markdown.instance.lexer>) {
  const bodies: string[] = [];
  let body = '';
  for (const token of tokens) {
    if (token.type === 'hr' && token.raw.trim() === '---') {
      if (body.trim()) bodies.push(body);
      body = '';
    } else {
      body += token.raw;
    }
  }
  if (body.trim()) bodies.push(body);
  return bodies;
}

export function importMarkdown(type: 'doc' | 'slides', content: string): Uint8Array {
  if (Buffer.byteLength(content, 'utf8') > maxMarkdownBytes)
    throw invalid('Markdown imports are limited to 256 KiB.');
  try {
    const tokens = markdown.instance.lexer(content);
    markdown.instance.walkTokens(tokens, (token) => {
      if (token.type === 'html') throw invalid('Markdown imports cannot contain raw HTML.');
      if ((token.type === 'link' || token.type === 'image') && typeof token.href === 'string') {
        const url = new URL(token.href, markdownOrigin);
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
          throw invalid('Markdown imports contain an unsupported link or image URL.');
      }
    });
    const slides = type === 'slides';
    const json = slides
      ? {
          type: 'doc',
          content: slideBodies(tokens).map((body) => ({
            type: 'slide',
            attrs: { slideId: randomUUID() },
            content: markdown.parse(body).content ?? [],
          })),
        }
      : markdown.parse(content.trim() ? content : '\n\n');
    if (!slides && !json.content?.length) json.content = [{ type: 'paragraph' }];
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
