import { chintuDetailsForm } from '../../../packages/core/src/chintu-details-form';
import { validateFormAnswers } from '../../../packages/core/src/form-definition';
import { isE164 } from '../../lib/phone';
import type { PrismaClient } from '../../lib/prisma';
import type { WhatsAppFlowReply } from './whatsapp-router';

export type FindDetailsFormRequest = (
  input: Pick<
    WhatsAppFlowReply,
    'businessId' | 'phoneNumberId' | 'callerNumber' | 'inReplyToProviderMessageId'
  > & {
    flowToken: string;
  },
) => Promise<{ conversationId: string; intakeId: string } | null>;

export function createChintuDetailsReplyHandler(prisma: PrismaClient, findRequest: FindDetailsFormRequest) {
  return async (reply: WhatsAppFlowReply): Promise<boolean> => {
    if (!isE164(reply.callerNumber) || Buffer.byteLength(reply.responseJson) > 8_192) return false;

    let payload: unknown;
    try {
      payload = JSON.parse(reply.responseJson);
    } catch {
      return false;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
    const fields = payload as Record<string, unknown>;
    const flowToken = fields.flow_token;
    if (typeof flowToken !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(flowToken)) return false;

    const request = await findRequest({
      businessId: reply.businessId,
      phoneNumberId: reply.phoneNumberId,
      callerNumber: reply.callerNumber,
      inReplyToProviderMessageId: reply.inReplyToProviderMessageId,
      flowToken,
    });
    if (!request) return false;

    const { answers, issues } = validateFormAnswers(chintuDetailsForm, fields);
    const businessName = typeof answers.business_name === 'string' ? answers.business_name : undefined;
    const helpNeeded = answers.help_needed;
    if (issues.length || typeof helpNeeded !== 'string') return false;

    await prisma.$transaction(async (tx) => {
      const inserted = await tx.message.createMany({
        skipDuplicates: true,
        data: {
          id: `chintu_details_reply_${request.intakeId}`,
          conversationId: request.conversationId,
          direction: 'INBOUND',
          author: 'CONTACT',
          status: 'RECEIVED',
          body: `${businessName ? `Business name\n${businessName}\n\n` : ''}How can Chintu help?\n${helpNeeded}`,
          providerMessageId: reply.providerMessageId,
          createdAt: reply.receivedAt,
          metadata: {
            kind: 'chintu_details_form_submission',
            intakeId: request.intakeId,
            formId: chintuDetailsForm.id,
            formVersion: chintuDetailsForm.version,
            answers: { ...(businessName ? { business_name: businessName } : {}), help_needed: helpNeeded },
          },
        },
      });
      if (inserted.count) {
        await tx.conversation.updateMany({
          where: {
            id: request.conversationId,
            OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: reply.receivedAt } }],
          },
          data: { lastMessageAt: reply.receivedAt, status: 'OPEN', closedAt: null },
        });
      }
    });
    return true;
  };
}
