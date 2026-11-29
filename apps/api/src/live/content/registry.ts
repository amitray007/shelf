import type {
  LiveContentQuery,
  LiveContentResult,
  LiveEditRequest,
  LiveEditResult,
  LiveType,
} from '@shelf/contracts';
import { ShelfCoreError, type LiveMemberAuthority, type LiveSettings } from '@shelf/core';

export interface LiveEditContext {
  settings: LiveSettings;
  actorId: string;
  authority: LiveMemberAuthority;
  signal: AbortSignal;
  actorName(): Promise<string>;
  mintTicket(): Promise<string>;
}

export interface LiveContentAdapter {
  read(
    settings: LiveSettings,
    format: NonNullable<LiveContentQuery['format']>,
    signal: AbortSignal,
  ): Promise<LiveContentResult>;
  edit(context: LiveEditContext, request: LiveEditRequest): Promise<LiveEditResult>;
}

export function createLiveContentRegistry() {
  const adapters = new Map<LiveType, LiveContentAdapter>();
  return {
    register(type: LiveType, adapter: LiveContentAdapter) {
      if (adapters.has(type)) throw new Error('Live content adapter already registered.');
      adapters.set(type, adapter);
    },
    get(type: LiveType) {
      const adapter = adapters.get(type);
      if (adapter === undefined)
        throw new ShelfCoreError('LIVE_TYPE_UNAVAILABLE', 'This live type is unavailable.', {
          retryable: false,
        });
      return adapter;
    },
  };
}

export type LiveContentRegistry = ReturnType<typeof createLiveContentRegistry>;
