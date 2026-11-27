/**
 * Real provider stub. Every method throws until it is ported.
 *
 * TODO(calling): port calling-service src/providers/livekit-plivo.ts (LiveKit SIP outbound
 * trunk + Plivo numbers: SipClient.createSipParticipant with waitUntilAnswered for `dial`,
 * AccessToken grants for `roomAccess`, RoomServiceClient.removeParticipant for `hangup`,
 * EgressClient for `startRecording`). That needs the `livekit-server-sdk` (and Plivo) npm
 * dependencies plus LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET / PLIVO_* env, none of
 * which are added to d10-lite yet.
 */
import type { CallingProvider, DialResult, RecordingResult, RoomAccess } from './types';

export class CallingProviderNotConfiguredError extends Error {
  constructor() {
    super('The livekit-plivo calling provider is not configured in d10-lite yet');
    this.name = 'CallingProviderNotConfiguredError';
  }
}

export class LiveKitPlivoProvider implements CallingProvider {
  readonly name = 'livekit-plivo';

  async roomAccess(): Promise<RoomAccess> {
    throw new CallingProviderNotConfiguredError();
  }

  async removeAgents(): Promise<void> {
    throw new CallingProviderNotConfiguredError();
  }

  async dial(): Promise<DialResult> {
    throw new CallingProviderNotConfiguredError();
  }

  async hangup(): Promise<void> {
    throw new CallingProviderNotConfiguredError();
  }

  async startRecording(): Promise<RecordingResult | null> {
    throw new CallingProviderNotConfiguredError();
  }
}
