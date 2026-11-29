import crypto from 'node:crypto';
import axios, { type AxiosInstance } from 'axios';

// Meta WhatsApp Cloud API transport for Chintu.
// Ported from ../d10/backend/services/whatsapp-platform/:
//   - types.ts + normalize-webhook.ts (verbatim): webhook payload → inbound/status events
//   - meta-client.ts (MetaWhatsAppClient.sendText + error mapping; template catalog/media/CTA stripped)
//   - ../d10/backend/routes/whatsapp.ts verifySignature (verbatim, env name adapted)
// D10's durable webhook ledger + Cloud Tasks dispatcher is replaced by direct MessagesService calls.

export type JsonObject = Record<string, unknown>;

export interface WhatsAppTenantRoute {
  /** Meta's immutable destination phone-number identifier. */
  phoneNumberId: string;
  /** The WABA id from the webhook entry, when Meta includes it. */
  wabaId?: string;
  displayPhoneNumber?: string;
}
export interface WhatsAppContactSnapshot {
  waId: string;
  profileName?: string;
}

export interface WhatsAppInboundMessageEvent {
  kind: 'inbound_message';
  idempotencyKey: string;
  providerMessageId: string;
  route: WhatsAppTenantRoute;
  senderWaId: string;
  occurredAt: Date;
  messageType: string;
  text?: string;
  contextMessageId?: string;
  buttonPayload?: string;
  flowResponseJson?: string;
  contact?: WhatsAppContactSnapshot;
  raw: JsonObject;
}

export interface WhatsAppDeliveryStatusEvent {
  kind: 'delivery_status';
  idempotencyKey: string;
  providerMessageId: string;
  route: WhatsAppTenantRoute;
  recipientWaId?: string;
  occurredAt: Date;
  status: string;
  conversationId?: string;
  conversationCategory?: string;
  pricingModel?: string;
  billable?: boolean;
  errorCodes: string[];
  raw: JsonObject;
}

export type WhatsAppWebhookEvent = WhatsAppInboundMessageEvent | WhatsAppDeliveryStatusEvent;

export interface NormalizedWhatsAppWebhook {
  object?: string;
  events: WhatsAppWebhookEvent[];
  ignoredChanges: number;
  warnings: string[];
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObjects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function child(value: JsonObject, key: string): JsonObject | undefined {
  const candidate = value[key];
  return isObject(candidate) ? candidate : undefined;
}

function providerTimestamp(value: unknown, fallback: Date): Date {
  const timestamp = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(timestamp)) return fallback;
  const parsed = new Date(timestamp * 1000);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function extractMessageText(message: JsonObject): string | undefined {
  const type = asString(message.type);
  if (type === 'text') return asString(child(message, 'text')?.body)?.trim() || undefined;

  if (type === 'interactive') {
    const interactive = child(message, 'interactive');
    const button = interactive && child(interactive, 'button_reply');
    const list = interactive && child(interactive, 'list_reply');
    return (
      asString(button?.title)?.trim() ||
      asString(button?.id)?.trim() ||
      asString(list?.title)?.trim() ||
      asString(list?.id)?.trim() ||
      undefined
    );
  }

  if (type === 'button') return asString(child(message, 'button')?.text)?.trim() || undefined;
  return undefined;
}

function contactIndex(value: JsonObject): Map<string, WhatsAppContactSnapshot> {
  const contacts = new Map<string, WhatsAppContactSnapshot>();
  for (const contact of asObjects(value.contacts)) {
    const waId = asString(contact.wa_id);
    if (!waId) continue;
    contacts.set(waId, {
      waId,
      profileName: asString(child(contact, 'profile')?.name),
    });
  }
  return contacts;
}

function makeRoute(value: JsonObject, wabaId: string | undefined): WhatsAppTenantRoute | undefined {
  const metadata = child(value, 'metadata');
  const phoneNumberId = metadata && asString(metadata.phone_number_id);
  if (!phoneNumberId) return undefined;
  return {
    phoneNumberId,
    wabaId,
    displayPhoneNumber: asString(metadata.display_phone_number),
  };
}

function normalizeMessage(
  message: JsonObject,
  route: WhatsAppTenantRoute,
  contacts: Map<string, WhatsAppContactSnapshot>,
  receivedAt: Date,
): WhatsAppInboundMessageEvent | undefined {
  const providerMessageId = asString(message.id);
  const senderWaId = asString(message.from);
  if (!providerMessageId || !senderWaId) return undefined;

  const context = child(message, 'context');
  const interactive = child(message, 'interactive');
  const buttonPayload =
    asString(child(message, 'button')?.payload) || asString(child(interactive ?? {}, 'button_reply')?.id);
  const flowResponseJson =
    message.type === 'interactive' && interactive?.type === 'nfm_reply'
      ? asString(child(interactive, 'nfm_reply')?.response_json)
      : undefined;
  return {
    kind: 'inbound_message',
    idempotencyKey: `whatsapp:message:${route.phoneNumberId}:${providerMessageId}`,
    providerMessageId,
    route,
    senderWaId,
    occurredAt: providerTimestamp(message.timestamp, receivedAt),
    messageType: asString(message.type) ?? 'unknown',
    text: extractMessageText(message),
    contextMessageId: context && asString(context.id),
    ...(buttonPayload ? { buttonPayload } : {}),
    ...(flowResponseJson ? { flowResponseJson } : {}),
    contact: contacts.get(senderWaId),
    raw: message,
  };
}

function normalizeStatus(
  statusRecord: JsonObject,
  route: WhatsAppTenantRoute,
  receivedAt: Date,
): WhatsAppDeliveryStatusEvent | undefined {
  const providerMessageId = asString(statusRecord.id);
  const status = asString(statusRecord.status);
  if (!providerMessageId || !status) return undefined;

  const occurredAt = providerTimestamp(statusRecord.timestamp, receivedAt);
  const providerTimestampKey =
    asString(statusRecord.timestamp) ??
    (typeof statusRecord.timestamp === 'number' ? String(statusRecord.timestamp) : 'unknown');
  const conversation = child(statusRecord, 'conversation');
  const origin = conversation && child(conversation, 'origin');
  const pricing = child(statusRecord, 'pricing');
  const errorCodes = asObjects(statusRecord.errors)
    .map((error) => asString(error.code) ?? (typeof error.code === 'number' ? String(error.code) : undefined))
    .filter((code): code is string => Boolean(code));

  return {
    kind: 'delivery_status',
    idempotencyKey: [
      'whatsapp:status',
      route.phoneNumberId,
      providerMessageId,
      status,
      providerTimestampKey,
    ].join(':'),
    providerMessageId,
    route,
    recipientWaId: asString(statusRecord.recipient_id),
    occurredAt,
    status,
    conversationId: conversation && asString(conversation.id),
    conversationCategory: origin && asString(origin.type),
    pricingModel: pricing && asString(pricing.pricing_model),
    billable: pricing && asBoolean(pricing.billable),
    errorCodes,
    raw: statusRecord,
  };
}

export function normalizeWhatsAppWebhook(
  payload: unknown,
  receivedAt = new Date(),
): NormalizedWhatsAppWebhook {
  if (!isObject(payload)) throw new TypeError('WhatsApp webhook payload must be a JSON object.');

  const events: WhatsAppWebhookEvent[] = [];
  const warnings: string[] = [];
  let ignoredChanges = 0;

  for (const entry of asObjects(payload.entry)) {
    const wabaId = asString(entry.id);
    for (const change of asObjects(entry.changes)) {
      if (asString(change.field) !== 'messages') {
        ignoredChanges += 1;
        continue;
      }

      const value = child(change, 'value');
      if (!value) {
        warnings.push('Ignored messages change without a value object.');
        continue;
      }

      const route = makeRoute(value, wabaId);
      if (!route) {
        warnings.push('Ignored messages change without metadata.phone_number_id.');
        continue;
      }

      const contacts = contactIndex(value);
      for (const message of asObjects(value.messages)) {
        const normalized = normalizeMessage(message, route, contacts, receivedAt);
        if (normalized) events.push(normalized);
        else warnings.push(`Ignored malformed message for phone_number_id=${route.phoneNumberId}.`);
      }

      for (const status of asObjects(value.statuses)) {
        const normalized = normalizeStatus(status, route, receivedAt);
        if (normalized) events.push(normalized);
        else warnings.push(`Ignored malformed status for phone_number_id=${route.phoneNumberId}.`);
      }
    }
  }

  return { object: asString(payload.object), events, ignoredChanges, warnings };
}

export function verifySignature(rawBody: Buffer, signature: string | undefined, appSecret?: string): boolean {
  const secret = appSecret ?? process.env.WHATSAPP_META_APP_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[whatsapp-webhook] WHATSAPP_META_APP_SECRET not set — rejecting production webhook');
      return false;
    }
    // Preserve the local prototype workflow, but production always fails closed.
    console.warn('[whatsapp-webhook] WHATSAPP_META_APP_SECRET not set — skipping signature check');
    return true;
  }
  if (!signature) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

export interface WhatsAppAccountCredentials {
  phoneNumberId: string;
  accessToken: string;
  wabaId?: string;
}

export interface MetaWhatsAppClientOptions {
  graphApiVersion?: string;
  graphApiBaseUrl?: string;
  http?: Pick<AxiosInstance, 'post'>;
}

export interface SendTextInput extends WhatsAppAccountCredentials {
  to: string;
  body: string;
  previewUrl?: boolean;
}

export interface MetaSendResult {
  providerMessageId: string;
  contacts: unknown[];
  raw: unknown;
}

export class MetaWhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly providerCode?: string,
    readonly retryable = false,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'MetaWhatsAppApiError';
  }
}

function normalizeVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

export function toWhatsAppRecipient(phone: string): string {
  const recipient = phone.trim().replace(/^\+/, '');
  if (!/^\d{6,15}$/.test(recipient)) {
    throw new TypeError(
      'WhatsApp recipient must be an E.164 digits-only number, optionally prefixed with +.',
    );
  }
  return recipient;
}

export class MetaWhatsAppClient {
  private readonly http: Pick<AxiosInstance, 'post'>;
  private readonly baseUrl: string;

  constructor(options: MetaWhatsAppClientOptions = {}) {
    const configuredVersion = options.graphApiVersion ?? process.env.WHATSAPP_GRAPH_API_VERSION;
    if (!configuredVersion) {
      throw new Error('WHATSAPP_GRAPH_API_VERSION must be configured explicitly.');
    }
    const version = normalizeVersion(configuredVersion);
    const graphApiBaseUrl = (options.graphApiBaseUrl ?? 'https://graph.facebook.com').replace(/\/$/, '');
    this.baseUrl = `${graphApiBaseUrl}/${version}`;
    this.http = options.http ?? axios;
  }

  async sendText(input: SendTextInput): Promise<MetaSendResult> {
    return this.send(input, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toWhatsAppRecipient(input.to),
      type: 'text',
      text: { preview_url: input.previewUrl ?? false, body: input.body },
    });
  }

  private async send(
    credentials: WhatsAppAccountCredentials,
    payload: Record<string, unknown>,
  ): Promise<MetaSendResult> {
    if (!credentials.phoneNumberId || !credentials.accessToken) {
      throw new Error('WhatsApp account credentials are required.');
    }

    try {
      const response = await this.http.post(
        `${this.baseUrl}/${credentials.phoneNumberId}/messages`,
        payload,
        {
          timeout: 15_000,
          headers: {
            Authorization: `Bearer ${credentials.accessToken}`,
            'Content-Type': 'application/json',
          },
        },
      );
      const data = response.data as { messages?: Array<{ id?: string }>; contacts?: unknown[] };
      const providerMessageId = data.messages?.[0]?.id;
      if (!providerMessageId)
        throw new MetaWhatsAppApiError('Meta accepted the request without returning a message id.');
      return { providerMessageId, contacts: data.contacts ?? [], raw: response.data };
    } catch (error: unknown) {
      if (error instanceof MetaWhatsAppApiError) throw error;
      if (axios.isAxiosError(error)) {
        const statusCode = error.response?.status;
        const providerError = error.response?.data?.error as
          { code?: string | number; message?: string } | undefined;
        const providerCode = providerError?.code === undefined ? undefined : String(providerError.code);
        const retryable =
          statusCode === 408 || statusCode === 429 || (statusCode !== undefined && statusCode >= 500);
        throw new MetaWhatsAppApiError(
          providerError?.message ?? error.message,
          statusCode,
          providerCode,
          retryable,
          error.response?.data,
        );
      }
      throw error;
    }
  }
}
