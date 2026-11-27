/**
 * Call lifecycle reducer. Copied from calling-service src/lifecycle.ts (rank-based, monotonic:
 * a status never moves backwards and a terminal call only gets missing details enriched).
 * Chintu additions: `durationSeconds` is persisted on the terminal transition (the reference
 * derives it in events.ts stableCallView), and `eventTypeFor` keeps its reference event names.
 */
import type { CallDisconnectReason, CallEndedBy, CallStatus, Prisma } from '../../generated/prisma/client';

export interface LifecycleState {
  status: CallStatus;
  ringingAt: Date | null;
  startedAt: Date | null;
  answeredAt: Date | null;
  completedAt: Date | null;
  disconnectReason: CallDisconnectReason | null;
  disconnectCode: string | null;
  endedBy: CallEndedBy | null;
  providerStatus: string | null;
  failureReason: string | null;
}

export interface LifecycleTransition {
  status: CallStatus;
  occurredAt: Date;
  disconnectReason?: CallDisconnectReason;
  disconnectCode?: string;
  endedBy?: CallEndedBy;
  providerStatus?: string;
  failureReason?: string;
}

const rank: Record<CallStatus, number> = {
  PREPARED: 0,
  DIALING: 1,
  RINGING: 2,
  ANSWERED: 3,
  COMPLETED: 4,
  FAILED: 4,
};

export const isTerminal = (status: CallStatus): boolean => status === 'COMPLETED' || status === 'FAILED';

/** True when `to` is a forward move from `from` (what reduceLifecycle will apply as a status change). */
export const canTransition = (from: CallStatus, to: CallStatus): boolean =>
  !isTerminal(from) && rank[to] >= rank[from];

export function durationSecondsOf(state: {
  startedAt: Date | null;
  answeredAt: Date | null;
  completedAt: Date | null;
}): number | null {
  const startedAt = state.startedAt ?? state.answeredAt;
  if (!startedAt || !state.completedAt) return null;
  return Math.max(0, Math.round((state.completedAt.getTime() - startedAt.getTime()) / 1_000));
}

export function reduceLifecycle(
  current: LifecycleState,
  transition: LifecycleTransition,
): Prisma.CallUpdateInput | null {
  const terminal = isTerminal(current.status);
  if (terminal || rank[transition.status] < rank[current.status]) {
    const enrichment: Prisma.CallUpdateInput = {};
    if (!current.disconnectCode && transition.disconnectCode)
      enrichment.disconnectCode = transition.disconnectCode;
    if (!current.providerStatus && transition.providerStatus)
      enrichment.providerStatus = transition.providerStatus;
    if (!current.failureReason && transition.failureReason)
      enrichment.failureReason = transition.failureReason;
    return Object.keys(enrichment).length ? enrichment : null;
  }
  const update: Prisma.CallUpdateInput = {
    status: transition.status,
    ...(transition.providerStatus ? { providerStatus: transition.providerStatus } : {}),
  };
  if (transition.status === 'RINGING') update.ringingAt = current.ringingAt ?? transition.occurredAt;
  if (transition.status === 'ANSWERED') {
    update.startedAt = current.startedAt ?? transition.occurredAt;
    update.answeredAt = current.answeredAt ?? transition.occurredAt;
  }
  if (isTerminal(transition.status)) {
    const completedAt = current.completedAt ?? transition.occurredAt;
    update.completedAt = completedAt;
    update.durationSeconds = durationSecondsOf({ ...current, completedAt });
    update.disconnectReason = current.disconnectReason ?? transition.disconnectReason ?? 'UNKNOWN';
    update.endedBy = current.endedBy ?? transition.endedBy ?? 'UNKNOWN';
    if (transition.disconnectCode) update.disconnectCode = transition.disconnectCode;
    if (transition.failureReason) update.failureReason = transition.failureReason;
  }
  return update;
}

export function mapProviderDisconnect(
  code: number | string,
  answered: boolean,
): {
  status: CallStatus;
  disconnectReason: CallDisconnectReason;
  endedBy: CallEndedBy;
} {
  const value = String(code).toUpperCase();
  if (value.includes('BUSY')) {
    return { status: 'COMPLETED', disconnectReason: 'BUSY', endedBy: 'REMOTE' };
  }
  if (value === '12' || value.includes('USER_REJECTED') || value.includes('DECLINE')) {
    return { status: 'COMPLETED', disconnectReason: 'DECLINED', endedBy: 'REMOTE' };
  }
  if (value === '11' || value.includes('USER_UNAVAILABLE') || value.includes('NO_ANSWER')) {
    return {
      status: 'COMPLETED',
      disconnectReason: answered ? 'REMOTE_HANGUP' : 'NO_ANSWER',
      endedBy: 'REMOTE',
    };
  }
  if (
    value.includes('SIP_TRUNK_FAILURE') ||
    value.includes('JOIN_FAILURE') ||
    value === '7' ||
    value === '13'
  ) {
    return { status: 'FAILED', disconnectReason: 'PROVIDER_FAILURE', endedBy: 'PROVIDER' };
  }
  if (value.includes('SIGNAL_CLOSE') || value === '9') {
    return { status: 'FAILED', disconnectReason: 'NETWORK_FAILURE', endedBy: 'PROVIDER' };
  }
  if (
    value.includes('PARTICIPANT_REMOVED') ||
    value.includes('ROOM_DELETED') ||
    value === '4' ||
    value === '5'
  ) {
    return { status: 'COMPLETED', disconnectReason: 'LOCAL_HANGUP', endedBy: 'LOCAL' };
  }
  return {
    status: 'COMPLETED',
    disconnectReason: answered ? 'REMOTE_HANGUP' : 'CALLER_CANCELLED',
    endedBy: 'REMOTE',
  };
}

export function mapSipDialFailure(
  code: number,
  reason?: string,
): {
  status: CallStatus;
  disconnectReason: CallDisconnectReason;
  endedBy: CallEndedBy;
} {
  const value = `${code} ${reason ?? ''}`.toUpperCase();
  if (code >= 500 && code <= 599) {
    return { status: 'FAILED', disconnectReason: 'PROVIDER_FAILURE', endedBy: 'PROVIDER' };
  }
  if (code === 486 || code === 4410 || value.includes('BUSY')) {
    return { status: 'COMPLETED', disconnectReason: 'BUSY', endedBy: 'REMOTE' };
  }
  if (code === 603 || value.includes('DECLIN') || value.includes('REJECT')) {
    return { status: 'COMPLETED', disconnectReason: 'DECLINED', endedBy: 'REMOTE' };
  }
  if (
    code === 408 ||
    code === 480 ||
    value.includes('NO_ANSWER') ||
    value.includes('NO ANSWER') ||
    value.includes('UNAVAILABLE')
  ) {
    return { status: 'COMPLETED', disconnectReason: 'NO_ANSWER', endedBy: 'REMOTE' };
  }
  if (code === 487 || code === 4550 || value.includes('CANCEL')) {
    return { status: 'COMPLETED', disconnectReason: 'CALLER_CANCELLED', endedBy: 'REMOTE' };
  }
  return { status: 'FAILED', disconnectReason: 'PROVIDER_FAILURE', endedBy: 'PROVIDER' };
}

export function eventTypeFor(status: CallStatus, direction: 'INBOUND' | 'OUTBOUND', firstInbound = false) {
  if (firstInbound) return 'call.incoming';
  if (status === 'RINGING') return 'call.ringing';
  if (status === 'ANSWERED') return 'call.answered';
  if (status === 'FAILED') return 'call.failed';
  if (status === 'COMPLETED') return 'call.ended';
  return direction === 'INBOUND' ? 'call.incoming' : 'call.ringing';
}
