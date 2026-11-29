import type { LiveType } from '@shelf/contracts';

export interface LiveInitialSeal {
  sealInitial(input: {
    artifactId: string;
    workspaceId: string;
    liveType: LiveType;
    actorId: string;
    title: string;
    description: string;
  }): Promise<{ revisionId: string }>;
}
