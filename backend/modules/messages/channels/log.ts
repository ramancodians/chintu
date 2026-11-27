import { randomUUID } from 'node:crypto';
import type { ChannelAdapter, ChannelSendResult, OutboundChannelMessage } from './types';

/**
 * Default adapter: delivers nothing, logs the message and returns a fake
 * provider id. Safe for dev, tests, and the WEB/INTERNAL channels where the
 * database row is the delivery.
 */
export class LogChannelAdapter implements ChannelAdapter {
  readonly name = 'log';

  constructor(private readonly logger: (line: string) => void = console.log) {}

  async send(message: OutboundChannelMessage): Promise<ChannelSendResult> {
    this.logger(
      `[messages:log] ${message.channel} -> ${message.to} (conversation ${message.conversationId}): ${message.body}`,
    );
    return { providerMessageId: `log_${randomUUID()}` };
  }
}
