import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  DashboardCredentialActionSchema,
  exitCodeForError,
  isLiveSlotStale,
  LiveCreateRequestSchema,
  LiveEditRequestSchema,
  LivePacedEditRequestSchema,
  LiveSlotPushRequestSchema,
  LiveSlotSetRequestSchema,
} from '../src/index.js';

describe('live wire contracts', () => {
  it('marks a slot stale only after its threshold', () => {
    const updatedAt = '2026-11-30T00:00:00.000Z';
    const committed = Date.parse(updatedAt);
    expect(isLiveSlotStale(updatedAt, 60, committed + 59_999)).toBe(false);
    expect(isLiveSlotStale(updatedAt, 60, committed + 60_000)).toBe(false);
    expect(isLiveSlotStale(updatedAt, 60, committed + 60_001)).toBe(true);
    expect(isLiveSlotStale(null, 60, committed + 60_001)).toBe(false);
    expect(isLiveSlotStale(updatedAt, null, committed + 60_001)).toBe(false);
  });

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

  it('caps row limits on live creation and slot settings', () => {
    const slot = { schema: {}, mode: 'replace', rowCap: 100_000 };
    const create = { workspaceId: 'work', liveType: 'doc', title: 'Doc', description: 'Notes' };
    expect(Check(LiveSlotSetRequestSchema, slot)).toBe(true);
    expect(Check(LiveSlotSetRequestSchema, { ...slot, rowCap: 100_001 })).toBe(false);
    expect(
      Check(LiveCreateRequestSchema, { ...create, slots: [{ slotName: 'data', ...slot }] }),
    ).toBe(true);
    expect(
      Check(LiveCreateRequestSchema, {
        ...create,
        slots: [{ slotName: 'data', ...slot, rowCap: 100_001 }],
      }),
    ).toBe(false);
  });
});
