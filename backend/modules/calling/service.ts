/**
 * In-process calling service. Port of the core of calling-service src/calling-service.ts
 * (CallingApplicationService): the idempotent `transition` (CallEvent.providerEventId as the
 * idempotency key + reduceLifecycle), `prepareCall` + `dial` folded into startOutboundCall,
 * `listCalls` (keyset cursor) and `getCall`. Tenancy is the business id resolved by the router;
 * there is no platform client, number provisioning, forwarding, recording egress or outbound
 * event delivery (EventDelivery) in the lite module.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client';
import type {
  Call,
  CallDirection,
  CallDisconnectReason,
  CallEndedBy,
  CallStatus,
  PrismaClient,
} from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import type { AiAnsweringHook } from './ai-answering';
import { isTerminal, mapProviderDisconnect, mapSipDialFailure, reduceLifecycle } from './lifecycle';
import type { LifecycleTransition } from './lifecycle';
import { SipDialError, createProvider, type CallingProvider } from './providers';

export class CallingError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CallingError';
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Stable, client-safe projection (reference: events.ts stableCallView, trimmed). */
export function callView(call: Call) {
  return {
    id: call.id,
    businessId: call.businessId,
    actorUserId: call.actorUserId,
    direction: call.direction,
    fromNumber: call.fromNumber,
    toNumber: call.toNumber,
    remoteNumber: call.remoteNumber,
    displayName: call.displayName,
    status: call.status,
    provider: call.provider,
    providerStatus: call.providerStatus,
    disconnectReason: call.disconnectReason,
    disconnectCode: call.disconnectCode,
    endedBy: call.endedBy,
    failureReason: call.failureReason,
    hasRecording: Boolean(call.recordingObjectKey),
    ringingAt: call.ringingAt,
    startedAt: call.startedAt,
    answeredAt: call.answeredAt,
    completedAt: call.completedAt,
    durationSeconds: call.durationSeconds,
    createdAt: call.createdAt,
    updatedAt: call.updatedAt,
  };
}
export type CallView = ReturnType<typeof callView>;

export interface StartOutboundCallInput {
  businessId: string;
  actorUserId: string | null;
  to: string;
  displayName?: string;
  /** Client Idempotency-Key; a retry with the same key returns the original call. */
  idempotencyKey?: string;
  /** What the callee hears when they answer: synthesized with Gemini TTS before dialling (Plivo provider). */
  message?: string;
  /**
   * Pre-made audio to play on answer (skips synthesising `message`). Used by the Data Gatherer, whose call audio is
   * ephemeral and must not land in the business's audio-maker clip library. null = no playback audio.
   */
  playbackUrl?: string | null;
  /** Caller ID override (E.164), e.g. the Chintu reception number for platform-to-owner calls. */
  fromNumber?: string | null;
}

export interface ListCallsInput {
  cursor?: string;
  limit?: number;
  direction?: CallDirection;
  status?: CallStatus;
}

export interface ProviderEventInput {
  /** Provider-unique event id. Replays with the same id are no-ops. */
  providerEventId: string;
  /** Identify the call by our id or by the provider's call id. */
  callId?: string;
  providerCallId?: string;
  /** Raw provider event type, stored on CallEvent.type. */
  type: string;
  /** Target status. Optional when a disconnectCode is given (mapped via mapProviderDisconnect). */
  status?: CallStatus;
  occurredAt?: Date;
  providerStatus?: string;
  disconnectCode?: string;
  disconnectReason?: CallDisconnectReason;
  endedBy?: CallEndedBy;
  failureReason?: string;
  recordingObjectKey?: string;
}

export interface CallingServiceOptions {
  provider?: CallingProvider;
  /** Caller ID presented on outbound calls (CALLING_CALLER_ID); null = provider default. */
  callerId?: string | null;
  aiAnswering?: AiAnsweringHook;
  /** Turn text into a public audio URL (Gemini TTS via audio-maker). Injected so calling never reads its internals. */
  speech?: (businessId: string, text: string) => Promise<string>;
  /** The business's own number (E.164) to present as caller ID; null falls back to CALLING_CALLER_ID. */
  callerIdForBusiness?: (businessId: string) => Promise<string | null>;
  /**
   * Guardrail Agent check before dialling (purpose + recipient). Returns a refusal message to stop the call, or null.
   * Injected so calling never imports guardrail internals.
   */
  guardOutbound?: (input: {
    businessId: string;
    actorUserId: string | null;
    to: string;
    message: string | null;
    displayName: string | null;
  }) => Promise<string | null>;
}

/** CallEvent.type that stores the audio played when an outbound call is answered. */
export const PLAYBACK_EVENT = 'command.playback';
export const MAX_CALL_MESSAGE_CHARS = 1200;

export class CallingService {
  readonly provider: CallingProvider;
  private readonly callerId: string | null;
  private readonly aiAnswering: AiAnsweringHook | undefined;
  private readonly speech: CallingServiceOptions['speech'];
  private readonly callerIdForBusiness: CallingServiceOptions['callerIdForBusiness'];

  constructor(
    private readonly prisma: PrismaClient,
    options: CallingServiceOptions = {},
  ) {
    this.provider = options.provider ?? createProvider();
    this.callerId =
      options.callerId !== undefined ? options.callerId : process.env.CALLING_CALLER_ID?.trim() || null;
    this.aiAnswering = options.aiAnswering;
    this.speech = options.speech;
    this.callerIdForBusiness = options.callerIdForBusiness;
    this.guardOutbound = options.guardOutbound;
  }

  private readonly guardOutbound: CallingServiceOptions['guardOutbound'];

  /** Caller ID for a business: its own ACTIVE number, else CALLING_CALLER_ID. */
  async callerIdFor(businessId: string): Promise<string | null> {
    return (await this.callerIdForBusiness?.(businessId)) ?? this.callerId;
  }

  /**
   * What an outbound call says: the given message, else (when voice is available) a short greeting with the
   * business name, because a call with no audio is answered into silence and hangs up at once.
   */
  async spokenMessageFor(businessId: string, message?: string | null): Promise<string | null> {
    const text = message?.trim();
    if (text) return text;
    if (!this.speech) return null;
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { name: true },
    });
    const name = business?.name?.trim() || 'your service provider';
    return `Hello! This is ${name} calling. We will follow up with you shortly. Thank you, and have a great day!`;
  }

  /** Synthesize a live call's audio. The mock provider keeps the planned text in the preview. */
  async prepareSpeech(businessId: string, text: string): Promise<string | null> {
    const message = text.trim();
    if (!message) throw new CallingError(400, 'Message is empty');
    if (message.length > MAX_CALL_MESSAGE_CHARS)
      throw new CallingError(400, `Message is longer than ${MAX_CALL_MESSAGE_CHARS} characters`);
    if (this.provider.name === 'mock') return null;
    if (!this.speech) throw new CallingError(503, 'Voice messages are not available');
    try {
      return await this.speech(businessId, message);
    } catch (error) {
      throw new CallingError(
        502,
        `The voice message could not be generated: ${errorMessage(error).slice(0, 200)}`,
      );
    }
  }

  /** Audio URL to <Play> when this outbound call is answered (null when the call has none). */
  async playbackFor(callId: string): Promise<string | null> {
    const event = await this.prisma.callEvent.findFirst({
      where: { callId, type: PLAYBACK_EVENT },
      orderBy: { occurredAt: 'desc' },
    });
    const payload = event?.sanitizedPayload as { audioUrl?: unknown } | null | undefined;
    return typeof payload?.audioUrl === 'string' ? payload.audioUrl : null;
  }

  /**
   * Apply one lifecycle transition exactly once per providerEventId (reference: transition()).
   * The CallEvent row is always appended; the Call is only updated when reduceLifecycle yields a change.
   */
  private async transition(
    callId: string,
    input: LifecycleTransition,
    providerEventId: string,
    rawType: string,
    extra: Prisma.CallUpdateInput = {},
  ): Promise<{ call: Call; applied: boolean; duplicate: boolean }> {
    const existingEvent = await this.prisma.callEvent.findUnique({ where: { providerEventId } });
    if (existingEvent) {
      return {
        call: await this.prisma.call.findUniqueOrThrow({ where: { id: callId } }),
        applied: false,
        duplicate: true,
      };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const current = await tx.call.findUniqueOrThrow({ where: { id: callId } });
        const update = reduceLifecycle(current, input);
        await tx.callEvent.create({
          data: {
            callId,
            providerEventId,
            type: rawType,
            occurredAt: input.occurredAt,
            sanitizedPayload: {
              status: input.status,
              providerStatus: input.providerStatus ?? null,
              disconnectCode: input.disconnectCode ?? null,
            },
          },
        });
        const data = { ...extra, ...(update ?? {}) };
        if (!Object.keys(data).length) return { call: current, applied: false, duplicate: false };
        const updated = await tx.call.update({
          where: { id: callId },
          data: { ...data, eventSequence: { increment: 1 } },
        });
        return { call: updated, applied: Boolean(update?.status), duplicate: false };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return {
          call: await this.prisma.call.findUniqueOrThrow({ where: { id: callId } }),
          applied: false,
          duplicate: true,
        };
      }
      throw error;
    }
  }

  /** prepareCall + dial from the reference, as one server-side outbound call. */
  async startOutboundCall(input: StartOutboundCallInput): Promise<CallView> {
    const parsed = normalizePhone(input.to);
    if (!parsed) throw new CallingError(400, 'Enter a valid phone number');
    const destination = parsed.e164;
    const idempotencyKey = input.idempotencyKey?.trim().slice(0, 200) || null;

    if (idempotencyKey) {
      const existing = await this.prisma.call.findUnique({
        where: { businessId_idempotencyKey: { businessId: input.businessId, idempotencyKey } },
      });
      if (existing) return callView(existing);
    }

    // Guardrail: check the call's purpose and recipient before any TTS or dialling.
    if (this.guardOutbound) {
      const refusal = await this.guardOutbound({
        businessId: input.businessId,
        actorUserId: input.actorUserId,
        to: destination,
        message: input.message ?? null,
        displayName: input.displayName ?? null,
      });
      if (refusal) throw new CallingError(403, refusal);
    }

    // Synthesize before creating the call, so a TTS failure never leaves a half-made call behind.
    let audioUrl: string | null;
    if (input.playbackUrl !== undefined) audioUrl = input.playbackUrl;
    else {
      const spoken = await this.spokenMessageFor(input.businessId, input.message);
      audioUrl = spoken ? await this.prepareSpeech(input.businessId, spoken) : null;
    }
    const fromNumber = input.fromNumber || (await this.callerIdFor(input.businessId));

    let call: Call;
    try {
      call = await this.prisma.call.create({
        data: {
          businessId: input.businessId,
          actorUserId: input.actorUserId,
          idempotencyKey,
          direction: 'OUTBOUND',
          provider: this.provider.name,
          fromNumber,
          toNumber: destination,
          remoteNumber: destination,
          displayName: input.displayName,
          roomName: `calling-${randomUUID()}`,
          sipParticipantIdentity: `sip-${randomUUID()}`,
        },
      });
    } catch (error) {
      if (idempotencyKey && isUniqueViolation(error)) {
        const existing = await this.prisma.call.findUniqueOrThrow({
          where: { businessId_idempotencyKey: { businessId: input.businessId, idempotencyKey } },
        });
        return callView(existing);
      }
      throw error;
    }
    if (audioUrl)
      await this.prisma.callEvent.create({
        data: {
          callId: call.id,
          providerEventId: `playback:${call.id}`,
          type: PLAYBACK_EVENT,
          occurredAt: new Date(),
          sanitizedPayload: { audioUrl },
        },
      });
    return this.dial(call);
  }

  /**
   * Dial an outbound call that was persisted as PREPARED elsewhere (the MCP commit writes the row
   * inside its transaction and dials after commit). A call that is not PREPARED is returned as-is.
   */
  async dialPrepared(businessId: string, callId: string): Promise<CallView> {
    const call = await this.prisma.call.findFirst({
      where: { id: callId, businessId, direction: 'OUTBOUND' },
    });
    if (!call) throw new CallingError(404, 'Call not found');
    if (call.status !== 'PREPARED') return callView(call);
    return this.dial(call);
  }

  /** Provider-default caller id presented on outbound calls (null = provider default). */
  get outboundCallerId(): string | null {
    return this.callerId;
  }

  private async dial(call: Call): Promise<CallView> {
    const claimed = await this.prisma.call.updateMany({
      where: { id: call.id, status: 'PREPARED' },
      data: { status: 'DIALING' },
    });
    if (!claimed.count) return callView(await this.prisma.call.findUniqueOrThrow({ where: { id: call.id } }));
    await this.transition(
      call.id,
      { status: 'RINGING', occurredAt: new Date(), providerStatus: 'dial-started' },
      `command:dial:${call.id}`,
      'command.dial',
    );
    try {
      const result = await this.provider.dial({
        callId: call.id,
        businessId: call.businessId,
        destination: call.toNumber ?? '',
        callerId: call.fromNumber,
        roomName: call.roomName,
        sipParticipantIdentity: call.sipParticipantIdentity,
      });
      if (result.pending) {
        // Queued with the provider (Plivo REST): still ringing; the answer/hangup callbacks move it on.
        const updated = await this.prisma.call.update({
          where: { id: call.id },
          data: { providerCallId: result.providerCallId, providerStatus: 'queued' },
        });
        return callView(updated);
      }
      const { call: updated } = await this.transition(
        call.id,
        { status: 'ANSWERED', occurredAt: new Date(), providerStatus: 'answered' },
        `provider:dial-answered:${call.id}`,
        'provider.dial_answered',
        { providerCallId: result.providerCallId },
      );
      return callView(updated);
    } catch (error) {
      if (error instanceof SipDialError) {
        const outcome = mapSipDialFailure(error.sipStatusCode, error.sipReason);
        const { call: updated } = await this.transition(
          call.id,
          {
            ...outcome,
            occurredAt: new Date(),
            providerStatus: `sip-${error.sipStatusCode}`,
            disconnectCode: String(error.sipStatusCode),
            ...(outcome.status === 'FAILED' ? { failureReason: error.message } : {}),
          },
          `provider:dial-ended:${call.id}`,
          'provider.dial_ended',
        );
        if (outcome.status === 'COMPLETED') return callView(updated);
      } else {
        await this.transition(
          call.id,
          {
            status: 'FAILED',
            occurredAt: new Date(),
            disconnectReason: 'PROVIDER_FAILURE',
            endedBy: 'PROVIDER',
            failureReason: errorMessage(error).slice(0, 500),
          },
          `provider:dial-failed:${call.id}`,
          'provider.dial_failed',
        );
      }
      throw new CallingError(502, errorMessage(error));
    }
  }

  /**
   * Ingest one provider status event (webhook). Idempotent on providerEventId; transitions are
   * monotonic (lifecycle.ts), so out-of-order delivery cannot move a call backwards.
   */
  async recordProviderEvent(input: ProviderEventInput): Promise<{ call: CallView; duplicate: boolean }> {
    if (!input.callId && !input.providerCallId)
      throw new CallingError(400, 'callId or providerCallId is required');
    const call = input.callId
      ? await this.prisma.call.findUnique({ where: { id: input.callId } })
      : await this.prisma.call.findUnique({ where: { providerCallId: input.providerCallId } });
    if (!call) throw new CallingError(404, 'Call not found');

    const occurredAt = input.occurredAt ?? new Date();
    let transition: LifecycleTransition;
    const mapped =
      input.disconnectCode !== undefined &&
      (!input.status || (isTerminal(input.status) && !input.disconnectReason))
        ? mapProviderDisconnect(input.disconnectCode, Boolean(call.answeredAt))
        : null;
    if (mapped) {
      transition = {
        ...mapped,
        ...(input.status ? { status: input.status } : {}),
        ...(input.endedBy ? { endedBy: input.endedBy } : {}),
        occurredAt,
        disconnectCode: input.disconnectCode,
        providerStatus: input.providerStatus,
        failureReason: input.failureReason,
      };
    } else if (input.status) {
      transition = {
        status: input.status,
        occurredAt,
        disconnectReason: input.disconnectReason,
        disconnectCode: input.disconnectCode,
        endedBy: input.endedBy,
        providerStatus: input.providerStatus,
        failureReason: input.failureReason,
      };
    } else {
      throw new CallingError(400, 'status or disconnectCode is required');
    }

    const extra: Prisma.CallUpdateInput =
      input.recordingObjectKey && !call.recordingObjectKey
        ? { recordingObjectKey: input.recordingObjectKey }
        : {};
    const result = await this.transition(call.id, transition, input.providerEventId, input.type, extra);

    if (
      result.applied &&
      result.call.direction === 'INBOUND' &&
      result.call.status === 'RINGING' &&
      this.aiAnswering?.ready
    ) {
      try {
        const decision = await this.aiAnswering.shouldAnswer(result.call, occurredAt);
        if (decision.answer) await this.aiAnswering.onInboundRinging(result.call, decision);
      } catch (error) {
        console.error('[calling] ai answering hook failed', {
          callId: result.call.id,
          error: errorMessage(error),
        });
      }
    }
    return { call: callView(result.call), duplicate: result.duplicate };
  }

  async listCalls(
    businessId: string,
    input: ListCallsInput = {},
  ): Promise<{ calls: CallView[]; nextCursor: string | null }> {
    const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
    let cursor: { createdAt: string; id: string } | undefined;
    if (input.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as {
          createdAt: string;
          id: string;
        };
      } catch {
        throw new CallingError(400, 'Invalid cursor');
      }
      if (!cursor?.createdAt || !cursor.id || Number.isNaN(Date.parse(cursor.createdAt))) {
        throw new CallingError(400, 'Invalid cursor');
      }
    }
    const where: Prisma.CallWhereInput = {
      businessId,
      ...(input.direction ? { direction: input.direction } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(cursor
        ? {
            OR: [
              { createdAt: { lt: new Date(cursor.createdAt) } },
              { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.call.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      calls: page.map(callView),
      nextCursor:
        hasMore && last
          ? Buffer.from(JSON.stringify({ createdAt: last.createdAt.toISOString(), id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }

  async getCall(businessId: string, callId: string): Promise<CallView> {
    const call = await this.prisma.call.findFirst({ where: { id: callId, businessId } });
    if (!call) throw new CallingError(404, 'Call not found');
    return callView(call);
  }
}

export function createCallingService(prisma: PrismaClient, options: CallingServiceOptions = {}) {
  return new CallingService(prisma, options);
}
