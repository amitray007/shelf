import { ArtifactNotFoundError, type LiveStateRepository } from '@shelf/core';
import { liveDocExtensions, MarkdownManager } from '@shelf/core/live/doc';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';
import { readRichText } from './rich-text.js';

export { docSchema } from './rich-text.js';
const markdown = new MarkdownManager({ extensions: liveDocExtensions() });

export function readDoc(document: Y.Doc) {
  return readRichText(document, 'doc');
}

export async function withCommittedDocument<T>(
  repository: Pick<LiveStateRepository, 'readState'>,
  artifactId: string,
  read: (document: Y.Doc) => T,
): Promise<T> {
  const committed = await repository.readState(artifactId);
  if (committed === undefined) throw new ArtifactNotFoundError();
  const document = new Y.Doc();
  try {
    replayYjsState(document, committed);
    return read(document);
  } finally {
    document.destroy();
  }
}

export function readDocContent(document: Y.Doc, format: 'json' | 'markdown') {
  const json: Record<string, unknown> = readDoc(document).toJSON();
  return format === 'json'
    ? { format, content: json }
    : { format, content: markdown.serialize(json) };
}
