/**
 * Guardrail Agent public API. `configureGuardrail(prisma)` once at boot (backend/index.ts); every other module calls
 * `guardrail.check({...})`. Before configuration, checks return allow (layer "disabled"), so unit tests and scripts
 * that never boot the server are unaffected.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { createGuardrail, type Guardrail } from './service';
import type { GuardrailCheckInput, GuardrailVerdict } from './types';

let instance: Guardrail | null = null;

export function configureGuardrail(prisma: PrismaClient): Guardrail {
  instance = createGuardrail(prisma);
  return instance;
}

export const guardrail = {
  get configured() {
    return instance !== null;
  },
  check(input: GuardrailCheckInput): Promise<GuardrailVerdict> {
    if (!instance)
      return Promise.resolve({
        verdict: 'allow',
        categories: [],
        reason: 'Guardrail not configured.',
        safe_reply: null,
        layer: 'disabled',
        llm: 'skipped',
        latencyMs: 0,
      });
    return instance.check(input);
  },
  listEvents(...args: Parameters<Guardrail['listEvents']>) {
    if (!instance) return Promise.resolve([]);
    return instance.listEvents(...args);
  },
};

export { GuardrailBlockedError, isSideEffectTool, createGuardrail, type Guardrail } from './service';
export { GUARDRAIL_SYSTEM_PROMPT } from './classifier';
export { GUARDRAIL_CONFIG, OUTBOUND_ACTIONS } from './config';
export { scanUntrusted, wrapUntrusted, maskPhones, UNTRUSTED_NOTICE } from './rules';
export type * from './types';
