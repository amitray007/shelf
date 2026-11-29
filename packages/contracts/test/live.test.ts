import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  DashboardCredentialActionSchema,
  exitCodeForError,
  LiveCreateRequestSchema,
  LiveEditRequestSchema,
  LivePacedEditRequestSchema,
  LiveSlotPushRequestSchema,
} from '../src/index.js';

describe('live wire contracts', () => {
  it('recognizes deferred sheet creation for the service to reject as unavailable', () => {
    expect(
      Check(LiveCreateRequestSchema, {
        workspaceId: 'work',
        liveType: 'sheet',
        title: 'Sheet',
        description: 'Notes',
      }),
    ).toBe(true);
    expect(exitCodeForError('LIVE_TYPE_UNAVAILABLE')).toBe(5);
    expect(exitCodeForError('LIVE_ARTIFACT_LOCKED')).toBe(5);
  });

  it('ties operations to a live type and requires stable IDs and a key on paced requests', () => {
    const operations = [{ op: 'moveSlide', slideId: 'summary', afterSlideId: null }];
    expect(Check(LiveEditRequestSchema, { liveType: 'slides', operations })).toBe(true);
    expect(Check(LivePacedEditRequestSchema, { liveType: 'slides', operations })).toBe(false);
    expect(
      Check(LivePacedEditRequestSchema, { liveType: 'slides', operations, idempotencyKey: 'move' }),
    ).toBe(true);
    expect(Check(LiveEditRequestSchema, { liveType: 'doc', operations })).toBe(false);
    expect(
      Check(LiveEditRequestSchema, {
        liveType: 'slides',
        operations: [{ op: 'moveSlide', slideId: 'summary', afterSlideId: 2 }],
      }),
    ).toBe(false);
  });

  it('requires a nonblank key for slot pushes and recognizes the live grants', () => {
    const rows = [{ month: 'November', total: 42 }];
    expect(Check(LiveSlotPushRequestSchema, { rows, idempotencyKey: 'monthly' })).toBe(true);
    expect(Check(LiveSlotPushRequestSchema, { rows, idempotencyKey: ' ' })).toBe(false);
    expect(Check(LiveSlotPushRequestSchema, { rows })).toBe(false);
    expect(Check(DashboardCredentialActionSchema, 'live.edit')).toBe(true);
    expect(Check(DashboardCredentialActionSchema, 'live.push')).toBe(true);
  });
});
