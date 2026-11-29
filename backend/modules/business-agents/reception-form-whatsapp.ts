import { createHmac } from 'node:crypto';
import { whatsAppFormCopy } from '../../../packages/core/src/form-localization';
import type { FormDefinition } from '../../../packages/core/src/form-definition';
import { compileWhatsAppForm, whatsappFormLaunchData } from '../../../packages/core/src/whatsapp-flow-form';
import type { ChintuLanguage } from '../../../shared/locales';
import type { PrismaClient } from '../../generated/prisma/client';
import { createAuditLog } from '../audit';
import type { WhatsAppFlowReply } from '../messages/whatsapp-router';
import type { createBusinessReceptionFormWhatsAppProvider } from './reception-form-whatsapp-provider';
import {
  applyVerifiedBusinessReceptionWhatsAppReply,
  claimBusinessReceptionWhatsAppDispatch,
  finishBusinessReceptionWhatsAppDispatch,
  isBusinessReceptionWhatsAppDispatchCurrent,
  queueBusinessReceptionWhatsAppHandoff,
  readBusinessReceptionWhatsAppAsset,
  readBusinessReceptionWhatsAppVariant,
  setBusinessReceptionWhatsAppAsset,
} from './reception-form-whatsapp-store';
import type { VoiceFormWhatsApp } from './reception-voice-form';

type Provider = ReturnType<typeof createBusinessReceptionFormWhatsAppProvider>;
type FormScope = {
  businessId: string;
  ownerUserId: string;
  formRevisionId: string;
  language: ChintuLanguage;
};
type RequestedAsset = { flowId: string; templateName: string; templateLanguage: string };

function resumeFlow(definition: FormDefinition, language: ChintuLanguage) {
  return compileWhatsAppForm(definition, whatsAppFormCopy[language], { resume: true });
}

export function createBusinessReceptionWhatsApp(
  db: PrismaClient,
  options: { provider: Provider; applicationSecret: string; enabled: boolean },
) {
  const { provider, enabled } = options;
  const audit = createAuditLog(db);
  const tokenSecret = createHmac('sha256', options.applicationSecret)
    .update('chintu:business-reception-whatsapp:v1')
    .digest('base64url');

  async function preview(scope: FormScope) {
    const variant = await readBusinessReceptionWhatsAppVariant(db, scope);
    if (!variant) return { status: 'unavailable' } as const;
    try {
      const document = resumeFlow(variant.definition, scope.language);
      whatsappFormLaunchData(variant.definition, variant.choiceLists, {});
      return { status: 'ready', document } as const;
    } catch {
      return { status: 'invalid' } as const;
    }
  }

  async function configure(scope: FormScope, asset: RequestedAsset | null) {
    if (asset === null) return setBusinessReceptionWhatsAppAsset(db, { ...scope, asset });
    const expected = await preview(scope);
    if (expected.status !== 'ready') return expected;
    const account = await db.whatsAppAccount.findFirst({
      where: { businessId: scope.businessId, status: 'CONNECTED' },
      orderBy: [{ connectedAt: 'desc' }, { updatedAt: 'desc' }],
      select: { id: true, wabaId: true, phoneNumberId: true },
    });
    if (!account) return { status: 'unavailable' } as const;
    const requested = {
      ...asset,
      businessId: scope.businessId,
      language: scope.language,
      accountId: account.id,
      wabaId: account.wabaId,
      phoneNumberId: account.phoneNumberId,
    };
    const verified = await provider.resolve(requested, expected.document);
    if (verified.status !== 'ready') return verified;
    return setBusinessReceptionWhatsAppAsset(db, {
      ...scope,
      asset: {
        ...asset,
        accountId: account.id,
        wabaId: account.wabaId,
        phoneNumberId: account.phoneNumberId,
        approvalFingerprint: verified.approvalFingerprint,
        body: verified.body,
      },
    });
  }

  const handoff: VoiceFormWhatsApp = {
    readAsset(input) {
      return enabled ? readBusinessReceptionWhatsAppAsset(db, input) : Promise.resolve(null);
    },
    async queue(input) {
      if (!enabled) return 'unavailable';
      const result = await queueBusinessReceptionWhatsAppHandoff(db, { ...input, tokenSecret });
      if (result.status === 'queued') {
        audit.enqueue({
          source: 'agent',
          action: 'agent.reception_form.whatsapp_consent',
          outcome: 'success',
          businessId: input.route.businessId,
          requestId: input.use.id,
          targetType: 'reception_form_handoff',
        });
      }
      return result.status;
    },
  };

  async function receive(reply: WhatsAppFlowReply): Promise<boolean | 'retry'> {
    if (!enabled || !reply.signedMeta || !reply.wabaId || !reply.inReplyToProviderMessageId) return false;
    const result = await applyVerifiedBusinessReceptionWhatsAppReply(db, {
      ...reply,
      wabaId: reply.wabaId,
      inReplyToProviderMessageId: reply.inReplyToProviderMessageId,
    });
    if (result.status === 'retry') return 'retry';
    if (result.status === 'submitted') {
      audit.enqueue({
        source: 'agent',
        action: 'agent.reception_form.whatsapp_submission',
        outcome: 'success',
        businessId: reply.businessId,
        targetType: 'business_reception_form_receipt',
        targetId: result.receiptId,
      });
    }
    return result.status !== 'ignored';
  }

  async function dispatchOne(): Promise<boolean> {
    const work = await claimBusinessReceptionWhatsAppDispatch(db, { tokenSecret });
    if (!work) return false;
    const attempt = { id: work.id, attemptToken: work.attemptToken };
    let result: Awaited<ReturnType<Provider['dispatch']>>;
    let expectedFlowDocument: ReturnType<typeof resumeFlow>;
    let launchData: ReturnType<typeof whatsappFormLaunchData>;
    try {
      expectedFlowDocument = resumeFlow(work.definition, work.asset.language);
      launchData = whatsappFormLaunchData(work.definition, work.choiceLists, work.answers);
    } catch {
      await finishBusinessReceptionWhatsAppDispatch(db, {
        id: work.id,
        attemptToken: work.attemptToken,
        outcome: 'rejected',
      });
      return true;
    }
    try {
      result = await provider.dispatch({
        asset: work.asset,
        expectedFlowDocument,
        to: work.recipient,
        flowToken: work.flowToken,
        launchData,
        beforeSend: () => isBusinessReceptionWhatsAppDispatchCurrent(db, attempt),
      });
    } catch {
      result = { status: 'unknown' };
    }
    const persisted = await finishBusinessReceptionWhatsAppDispatch(
      db,
      result.status === 'accepted'
        ? { ...attempt, outcome: 'accepted', providerMessageId: result.providerMessageId }
        : { ...attempt, outcome: result.status === 'unknown' ? 'uncertain' : 'rejected' },
    );
    if (persisted) {
      audit.enqueue({
        source: 'agent',
        action: 'agent.reception_form.whatsapp_dispatch',
        outcome: result.status === 'accepted' ? 'success' : 'failure',
        errorCode: result.status === 'accepted' ? undefined : result.status,
        businessId: work.asset.businessId,
        targetType: 'reception_form_handoff',
        targetId: work.id,
      });
    }
    return true;
  }

  function start() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<void> | undefined;
    let closed = false;
    async function poll() {
      for (let count = 0; count < 8 && !closed; count++) {
        if (!(await dispatchOne())) break;
      }
    }
    function tick() {
      running = poll()
        .catch(() => console.warn('[business-agents] WhatsApp form outbox reconciliation failed'))
        .finally(() => {
          if (!closed) {
            timer = setTimeout(tick, 5_000);
            timer.unref();
          }
        });
    }
    if (enabled) tick();
    return async () => {
      closed = true;
      clearTimeout(timer);
      await running;
    };
  }

  return { handoff, preview, configure, receive, start };
}
