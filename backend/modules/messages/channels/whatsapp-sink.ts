import type { MessageStatus } from '../../../generated/prisma/client';
import type { RecordInboundInput } from '../service';

/** The slice of MessagesService the WhatsApp providers write inbound traffic to. */
export interface WhatsAppInboundSink {
  recordInbound(input: RecordInboundInput): Promise<unknown>;
  updateStatusByProviderId(
    providerMessageId: string,
    status: Extract<MessageStatus, 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'>,
    failureMessage?: string,
  ): Promise<unknown>;
}
