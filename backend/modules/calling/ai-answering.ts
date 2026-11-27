/**
 * Typed seam for AI call answering. Interface only: the lite calling module must not import the
 * `ai` module. Reference implementation: calling-service src/ai-answering.ts (AiAnsweringService:
 * policy/schedule check via shouldAnswerWithAi, delayed dispatch of a LiveKit receptionist agent,
 * HMAC-authenticated worker callbacks, listen / take-over controls).
 *
 * Wiring: whoever composes the app passes an implementation as `aiAnswering` to
 * createCallingService / createCallingWebhookRouter. The service calls `onInboundRinging` after an
 * INBOUND call transitions to RINGING; errors are logged and never fail the provider webhook.
 */
import type { Call } from '../../generated/prisma/client';

export interface AiAnsweringDecision {
  /** Answer this call with the AI receptionist. */
  answer: boolean;
  /** Wait this long for a human before the AI picks up (reference: policy.delaySeconds). */
  delaySeconds?: number;
}

export interface AiAnsweringHook {
  /** True once the AI side is configured (reference: AiAnsweringService.ready). */
  readonly ready: boolean;
  /** Decide whether an unanswered inbound call should be AI-answered (reference: shouldAnswerWithAi). */
  shouldAnswer(call: Call, occurredAt: Date): Promise<AiAnsweringDecision> | AiAnsweringDecision;
  /** Notified after an inbound call starts ringing; implementations schedule/dispatch the agent. */
  onInboundRinging(call: Call, decision: AiAnsweringDecision): Promise<void>;
}
