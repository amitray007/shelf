import type { ContentReader, LiveRepositories } from '@shelf/core';
import { ShelfCoreError } from '@shelf/core';

import { withCommittedDocument } from '../content/doc.js';
import type { LiveContentAdapter } from '../content/registry.js';
import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import { readWorkingSheet, sheetCsv } from './content.js';
import { evaluateSheet } from './evaluation.js';
import { assertDeclaredSheetSlots, invalidSheet, prepareSheetOperations } from './operations.js';

export function createSheetAdapter(options: {
  repositories: LiveRepositories;
  contentReader: ContentReader;
  runAgentSession(input: YjsAgentSessionInput): Promise<import('@shelf/core').LiveEditOperation>;
  origin: string;
  loopbackUrl(): string;
}): LiveContentAdapter {
  return {
    async read(settings, format, signal) {
      if (format !== 'json' && format !== 'csv' && format !== 'xlsx')
        return invalidSheet('Sheets support json, csv and xlsx.');
      const { artifactId } = settings;
      const sheet = await readWorkingSheet(options, settings, signal);
      signal.throwIfAborted();
      if (format === 'xlsx') {
        const bytes = await evaluateSheet<Uint8Array>({ kind: 'export', inputs: sheet.cells });
        return {
          apiVersion: 'v1',
          artifactId,
          format,
          content: Buffer.from(bytes).toString('base64'),
        };
      }
      const values = sheet.cells.length
        ? await evaluateSheet<string[]>({
            kind: 'evaluate',
            inputs: sheet.cells,
            escapeCsvText: format === 'csv',
          })
        : [];
      const cells = sheet.cells.map((cell, index) => ({ ...cell, value: values[index] ?? '' }));
      if (format === 'csv')
        return { apiVersion: 'v1', artifactId, format, content: sheetCsv(cells) };
      return { apiVersion: 'v1', artifactId, format, content: { ...sheet, cells } };
    },
    async edit(context, request) {
      if (request.liveType !== 'sheet' || request.idempotencyKey === undefined)
        return invalidSheet('Sheet edits require an idempotency key.');
      const { artifactId, epoch } = context.settings;
      const operations = prepareSheetOperations(request, context.actorId);
      const input = {
        artifactId,
        epoch,
        actorId: context.actorId,
        idempotencyKey: request.idempotencyKey,
        requestHash: operations.requestHash,
      };
      const previous = await options.repositories.transaction(artifactId, (transaction) =>
        transaction.beginOperation({
          ...input,
          async preparePlan() {
            const slots = new Set(
              request.operations.flatMap((op) => (op.op === 'bindRange' ? [op.slot] : [])),
            );
            await assertDeclaredSheetSlots(transaction, artifactId, slots);
            return withCommittedDocument(transaction, artifactId, operations.plan);
          },
        }),
      );
      if (previous.status === 'conflict' || (previous.status === 'pending' && !previous.plan))
        throw new ShelfCoreError(
          'LIVE_EDIT_CONFLICT',
          'A target cell or range changed during the edit.',
          {
            retryable: false,
            committedProgress: operations.completedOperations(previous.committedProgress),
          },
        );
      const operation =
        previous.status === 'complete'
          ? previous
          : await options
              .runAgentSession({
                ...input,
                steps: operations.steps(previous.plan ?? []),
                name: await context.actorName(),
                status: request.status ?? 'Editing the sheet',
                origin: options.origin,
                loopbackUrl: options.loopbackUrl(),
                mintTicket: context.mintTicket,
                signal: context.signal,
              })
              .catch((error: unknown) => {
                if (!(error instanceof ShelfCoreError) || error.committedProgress === undefined)
                  throw error;
                throw new ShelfCoreError(error.code, error.message, {
                  retryable: error.retryable,
                  ...(error.details === undefined ? {} : { details: error.details }),
                  committedProgress: operations.completedOperations(
                    Math.max(previous.committedProgress, error.committedProgress),
                  ),
                  cause: error,
                });
              });
      return {
        apiVersion: 'v1',
        artifactId,
        epoch,
        committedProgress: operations.completedOperations(operation.committedProgress),
        committedSequence: operation.committedSequence ?? 0,
      };
    },
  };
}
