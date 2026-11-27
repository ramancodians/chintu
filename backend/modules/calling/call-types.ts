/**
 * Call status + direction vocabulary for the calling module.
 * Reference: calling-service prisma/schema.prisma (enum CallStatus / CallDirection / CallEndedBy /
 * CallDisconnectReason). The enums themselves are generated from prisma/schema/calling.prisma and
 * re-exported here so callers never import the generated client directly.
 *
 * The reference's src/call-types.ts holds call-*type* ids (a D10 wire contract for AI/reminder
 * flows); those are out of scope for the lite module and intentionally not ported.
 */
export { CallStatus, CallDirection, CallEndedBy, CallDisconnectReason } from '../../generated/prisma/client';
export type { Call, CallEvent } from '../../generated/prisma/client';

import type { CallStatus } from '../../generated/prisma/client';

export const CALL_STATUSES = [
  'PREPARED',
  'DIALING',
  'RINGING',
  'ANSWERED',
  'COMPLETED',
  'FAILED',
] as const satisfies readonly CallStatus[];

export const isCallStatus = (value: unknown): value is CallStatus =>
  typeof value === 'string' && (CALL_STATUSES as readonly string[]).includes(value);
