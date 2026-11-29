import { type Static, Type } from 'typebox';

import { OpaqueArtifactIdSchema } from '../publish.js';

export const LiveTicketEngineSchema = Type.Union([Type.Literal('yjs'), Type.Literal('tldraw')]);
export const LiveTicketPermissionSchema = Type.Union([Type.Literal('view'), Type.Literal('edit')]);
export const LiveTicketRequestSchema = Type.Object(
  {
    artifactId: OpaqueArtifactIdSchema,
    engine: LiveTicketEngineSchema,
    permission: LiveTicketPermissionSchema,
  },
  { additionalProperties: false },
);
export const LiveVisitorTicketRequestSchema = Type.Object(
  { engine: LiveTicketEngineSchema, permission: Type.Literal('view') },
  { additionalProperties: false },
);
export const LiveTicketResponseSchema = Type.Object({
  ticket: Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' }),
  expiresAt: Type.String({ format: 'date-time' }),
  epoch: Type.Integer({ minimum: 0 }),
});
export const LiveTicketProofSchema = Type.Intersect([
  Type.Object({ artifactId: OpaqueArtifactIdSchema, engine: LiveTicketEngineSchema }),
  Type.Object({ ticket: LiveTicketResponseSchema.properties.ticket }),
]);

export type LiveTicketEngine = Static<typeof LiveTicketEngineSchema>;
export type LiveTicketPermission = Static<typeof LiveTicketPermissionSchema>;
export type LiveTicketRequest = Static<typeof LiveTicketRequestSchema>;
export type LiveVisitorTicketRequest = Static<typeof LiveVisitorTicketRequestSchema>;
export type LiveTicketResponse = Static<typeof LiveTicketResponseSchema>;
export type LiveTicketProof = Static<typeof LiveTicketProofSchema>;
