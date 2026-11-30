import type { LiveContentQuery, LiveContentResult } from '@shelf/contracts';
import { ArtifactNotFoundError, ShelfCoreError, type LiveStateRepository } from '@shelf/core';
import { type JSONContent, renderSlidesMarkdown } from '@shelf/core/live/slides';

import { yjsSnapshotSource } from '../snapshot.js';

export async function readSlidesContent(
  repository: Pick<LiveStateRepository, 'readState'>,
  settings: Parameters<typeof yjsSnapshotSource.snapshot>[0]['settings'],
  format: NonNullable<LiveContentQuery['format']>,
): Promise<LiveContentResult> {
  if (format !== 'json' && format !== 'markdown')
    throw new ShelfCoreError('INVALID_REQUEST', 'Slides support json and markdown.', {
      retryable: false,
    });
  const { artifactId } = settings;
  const committed = await repository.readState(artifactId);
  if (!committed || committed.state.epoch !== settings.epoch) throw new ArtifactNotFoundError();
  const sequence = committed.state.committedSequence;
  const snapshot = await yjsSnapshotSource.snapshot({ settings, ...committed, sequence });
  const content = JSON.parse(Buffer.from(snapshot.content).toString('utf8')) as JSONContent;
  if (format === 'markdown')
    return { apiVersion: 'v1', artifactId, format, content: renderSlidesMarkdown(content) };
  return { apiVersion: 'v1', artifactId, format, content };
}
