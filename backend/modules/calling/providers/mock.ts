/** Copied from calling-service src/providers/mock.ts (provisioning removed). No network, no cost. */
import type { CallingProvider, DialInput, DialResult, RecordingResult, RoomAccess } from './types';

export class MockCallingProvider implements CallingProvider {
  readonly name = 'mock';

  async roomAccess(
    callId: string,
    _businessId: string,
    _actorUserId: string | null,
    _roomName: string,
    mode: 'full' | 'listen' = 'full',
  ): Promise<RoomAccess> {
    return {
      livekitUrl: 'ws://127.0.0.1:7880',
      livekitToken: `mock-livekit-${mode === 'listen' ? 'listen-' : ''}token-${callId}`,
    };
  }

  async removeAgents(): Promise<void> {}

  async dial(input: DialInput): Promise<DialResult> {
    return { providerCallId: `mock-call-${input.callId}` };
  }

  async hangup(): Promise<void> {}

  async startRecording(input: {
    callId: string;
    businessId: string;
    roomName: string;
  }): Promise<RecordingResult> {
    return {
      egressId: `mock-egress-${input.callId}`,
      objectKey: `call-recordings/${input.businessId}/${input.callId}.mp3`,
      contentType: 'audio/mpeg',
    };
  }
}
