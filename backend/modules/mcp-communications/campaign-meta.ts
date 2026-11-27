import { z } from 'zod';
import { McpDomainError } from '../mcp/contracts';
import type { CommunicationsOptions } from './context';

export const templateName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,99}$/);
export const templateLanguage = z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/);
const graphId = z.string().regex(/^\d{1,30}$/);
const graphVersion = z.string().regex(/^v\d{1,3}\.\d{1,3}$/);

const templateList = z.object({
  data: z.array(
    z.object({
      id: graphId,
      name: z.string(),
      language: z.string(),
      status: z.string(),
      category: z.string(),
      components: z.array(z.object({ type: z.string(), text: z.string().optional() })),
    }),
  ),
});
const sendReply = z.object({ messages: z.array(z.object({ id: z.string().min(1).max(400) })).min(1) });

export function campaignWorkerEnabled() {
  return process.env.D10_LITE_MCP_CAMPAIGN_WORKER === 'true';
}

export function campaignCapability(options: CommunicationsOptions) {
  return campaignWorkerEnabled() && graphVersion.safeParse(options.graphApiVersion).success;
}

export async function activeMetaCredentials(options: CommunicationsOptions, businessId: string) {
  const account = await options.whatsApp.meta.status(businessId);
  if (
    !account ||
    account.status !== 'CONNECTED' ||
    (account.tokenExpiresAt && account.tokenExpiresAt <= new Date())
  )
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'Connect an active WhatsApp Business (Meta) account first.',
    );
  let credentials;
  try {
    credentials = await options.whatsApp.meta.credentialsFor(businessId);
  } catch {
    throw new McpDomainError('CHANNEL_UNAVAILABLE', 'Reconnect the WhatsApp Business account.');
  }
  if (
    !credentials ||
    credentials.phoneNumberId !== account.phoneNumberId ||
    credentials.wabaId !== account.wabaId
  )
    throw new McpDomainError('CHANNEL_UNAVAILABLE', 'The connected WhatsApp Business account changed.');
  return { account, credentials };
}

type MetaCredentials = Awaited<ReturnType<typeof activeMetaCredentials>>['credentials'];

export function requireStaticMarketingTemplate(raw: unknown, name: string, language: string) {
  const result = templateList.safeParse(raw);
  if (!result.success)
    throw new McpDomainError('CHANNEL_UNAVAILABLE', 'Meta did not return verifiable template data.');
  const matches = result.data.data.filter(
    (template) =>
      template.name === name &&
      template.language === language &&
      template.status === 'APPROVED' &&
      template.category === 'MARKETING',
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  const body = match?.components[0]?.text;
  if (
    !match ||
    match.components.length !== 1 ||
    match.components[0]?.type !== 'BODY' ||
    !body ||
    !body.trim() ||
    body.length > 4000 ||
    /\{\{|\}\}/.test(body)
  ) {
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Choose an approved Meta marketing template with a single static text body and no variables, headers, or buttons.',
    );
  }
  return { id: match.id, body };
}

export async function fetchApprovedMetaTemplate(
  version: string | undefined,
  credentials: MetaCredentials,
  name: string,
  language: string,
  http: NonNullable<CommunicationsOptions['fetchMeta']> = fetch,
) {
  const url = new URL(
    `https://graph.facebook.com/${graphVersion.parse(version)}/${graphId.parse(credentials.wabaId)}/message_templates`,
  );
  url.searchParams.set('name', templateName.parse(name));
  url.searchParams.set('language', templateLanguage.parse(language));
  url.searchParams.set('fields', 'id,name,language,status,category,components');
  url.searchParams.set('limit', '25');
  let raw: unknown;
  try {
    const response = await http(url, {
      headers: { Authorization: `Bearer ${credentials.accessToken}` },
      signal: AbortSignal.timeout(6_000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Template fetch failed');
    raw = await response.json();
  } catch {
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'Meta template verification failed. Check the account and template permissions.',
    );
  }
  return requireStaticMarketingTemplate(raw, name, language);
}

export async function sendApprovedMetaTemplate(
  version: string | undefined,
  credentials: MetaCredentials,
  recipient: string,
  name: string,
  language: string,
  http: NonNullable<CommunicationsOptions['fetchMeta']> = fetch,
): Promise<MetaMessageOutcome> {
  return sendMetaMessage(
    version,
    credentials,
    recipient,
    {
      type: 'template',
      template: { name: templateName.parse(name), language: { code: templateLanguage.parse(language) } },
    },
    http,
  );
}

export function sendBoundMetaText(
  version: string | undefined,
  credentials: MetaCredentials,
  recipient: string,
  body: string,
  http: NonNullable<CommunicationsOptions['fetchMeta']> = fetch,
) {
  return sendMetaMessage(
    version,
    credentials,
    recipient,
    { type: 'text', text: { preview_url: false, body } },
    http,
  );
}

export function metaGraphConfigured(version: string | undefined) {
  return graphVersion.safeParse(version).success;
}

type MetaMessageOutcome =
  { status: 'ACCEPTED'; providerMessageId: string } | { status: 'FAILED' | 'UNCERTAIN'; detail: string };

async function sendMetaMessage(
  version: string | undefined,
  credentials: MetaCredentials,
  recipient: string,
  payload: Record<string, unknown>,
  http: NonNullable<CommunicationsOptions['fetchMeta']>,
): Promise<MetaMessageOutcome> {
  const url = `https://graph.facebook.com/${graphVersion.parse(version)}/${graphId.parse(credentials.phoneNumberId)}/messages`;
  try {
    const response = await http(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credentials.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipient.replace(/^\+/, ''),
        ...payload,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok) {
      const definitiveRejection =
        response.status >= 400 && response.status < 500 && ![408, 409, 425].includes(response.status);
      return { status: definitiveRejection ? 'FAILED' : 'UNCERTAIN', detail: `meta_http_${response.status}` };
    }
    const receipt = sendReply.safeParse(await response.json());
    const providerMessageId = receipt.success ? receipt.data.messages[0]?.id : null;
    return providerMessageId
      ? { status: 'ACCEPTED', providerMessageId }
      : { status: 'UNCERTAIN', detail: 'meta_receipt_missing' };
  } catch {
    return { status: 'UNCERTAIN', detail: 'meta_receipt_unconfirmed' };
  }
}
