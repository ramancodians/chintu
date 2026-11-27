/**
 * Provider contract. Copied from calling-service src/providers/types.ts with `tenantId` renamed to
 * `businessId`. Number provisioning (provisionNumber / ProvisionedNumber / ProvisioningProviderState)
 * is dropped: the lite module has no per-business number purchase flow yet.
 */
export interface RoomAccess {
  livekitUrl: string;
  livekitToken: string;
}

export interface DialInput {
  callId: string;
  businessId: string;
  destination: string;
  /** Caller ID (E.164) presented to the callee; null lets the provider use its default. */
  callerId: string | null;
  roomName: string;
  sipParticipantIdentity: string;
  /** Server-selected SIP duration limit; omitted preserves the provider default. */
  maxCallDurationSeconds?: number;
}

/**
 * As in the reference, `dial` resolves once the callee has answered (LiveKit
 * `waitUntilAnswered`) and throws `SipDialError` when the SIP leg ends first.
 */
export interface DialResult {
  providerCallId: string | null;
  /**
   * True when the provider only queued the call (e.g. Plivo REST): it is still ringing and the answer/hangup
   * callbacks move it on. False/absent = `dial` resolved on answer (LiveKit `waitUntilAnswered`).
   */
  pending?: boolean;
}

export class SipDialError extends Error {
  readonly sipReason: string | undefined;

  constructor(
    public readonly sipStatusCode: number,
    reason?: string,
  ) {
    super(`SIP call failed with status ${sipStatusCode}`);
    this.name = 'SipDialError';
    const sanitized = reason
      ?.trim()
      .replace(/[^A-Za-z0-9 _.-]/g, '')
      .slice(0, 100);
    this.sipReason = sanitized || undefined;
  }
}

export interface RecordingResult {
  egressId: string;
  objectKey: string;
  contentType: string;
}

export interface CallingProvider {
  /** Stored on Call.provider. */
  readonly name: string;
  /** `listen` grants a hidden, subscribe-only participant (a silent supervisor). */
  roomAccess(
    callId: string,
    businessId: string,
    actorUserId: string | null,
    roomName: string,
    mode?: 'full' | 'listen',
  ): Promise<RoomAccess>;
  /** Remove every AI agent participant from a call room (human takeover). */
  removeAgents?(roomName: string): Promise<void>;
  dial(input: DialInput): Promise<DialResult>;
  hangup(input: {
    roomName: string;
    sipParticipantIdentity: string;
    recordingId: string | null;
  }): Promise<void>;
  startRecording(input: {
    callId: string;
    businessId: string;
    roomName: string;
  }): Promise<RecordingResult | null>;
}
