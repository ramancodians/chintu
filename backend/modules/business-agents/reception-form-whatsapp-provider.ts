import { createHash } from 'node:crypto';
import { z } from 'zod';
import { WHATSAPP_FORM_SCREEN } from '../../../packages/core/src/whatsapp-flow-form';
import type { FlowJson, FlowObject } from '../../../packages/core/src/whatsapp-flow-ui';
import { chintuLanguages } from '../../../shared/locales';
import { isMetaTemplateLanguage, metaTemplateLanguages } from '../../config/chintu-whatsapp-locales';
import { d10WhatsApp } from '../../config/d10-whatsapp';
import type { PrismaClient } from '../../generated/prisma/client';
import { isE164 } from '../../lib/phone';
import { stableJson } from '../mcp/contracts';
import { toWhatsAppRecipient } from '../messages/channels/whatsapp-meta';
import type { WhatsAppOnboardingService } from '../messages/channels/whatsapp-meta-accounts';
import { flowDocument, WhatsAppFlowError, WhatsAppFlowManager } from '../messages/whatsapp-flows';

const graphOrigin = 'https://graph.facebook.com';
const flowBytes = 256 * 1024;
const launchBytes = 64 * 1024;
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const providerId = z.string().regex(/^\d{1,30}$/);
const graphVersion = z.string().regex(/^v\d{1,3}\.\d{1,3}$/);
const opaqueFlowToken = z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/);
const assetScope = z.object({
  businessId: identifier,
  phoneNumberId: providerId,
  flowId: providerId,
  templateName: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
  templateLanguage: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/),
  language: z.enum(chintuLanguages),
});
const connectedAsset = assetScope.extend({
  accountId: identifier,
  wabaId: providerId,
});
const pinnedAsset = connectedAsset.extend({
  approvalFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

type AssetScope = z.infer<typeof assetScope>;
export type BusinessReceptionFormWhatsAppAsset = z.infer<typeof pinnedAsset>;
export type BusinessReceptionFormWhatsAppResolveInput = z.infer<typeof connectedAsset>;

type Blocked = { status: 'rejected' | 'unavailable' };
type Approval = Pick<
  BusinessReceptionFormWhatsAppAsset,
  'accountId' | 'phoneNumberId' | 'wabaId' | 'approvalFingerprint'
> & {
  body: string;
};
export type BusinessReceptionFormWhatsAppResolution = ({ status: 'ready' } & Approval) | Blocked;
export type BusinessReceptionFormWhatsAppDispatch =
  { status: 'accepted'; providerMessageId: string } | { status: 'unknown' } | Blocked;

const templates = z.object({
  data: z
    .array(
      z.object({
        id: providerId,
        name: z.string(),
        language: z.string(),
        status: z.string(),
        category: z.string(),
        components: z
          .array(
            z.object({
              type: z.string(),
              text: z.string().min(1).max(4096).optional(),
              format: z.string().optional(),
              buttons: z
                .array(
                  z.object({
                    type: z.string(),
                    text: z.string().min(1).max(120).optional(),
                    flow_id: z
                      .union([providerId, z.number().int().positive().max(Number.MAX_SAFE_INTEGER)])
                      .optional(),
                    flow_action: z.string().optional(),
                    navigate_screen: z.string().optional(),
                  }),
                )
                .optional(),
            }),
          )
          .max(4),
      }),
    )
    .max(25),
});
const flowAssets = z.object({
  data: z
    .array(z.object({ name: z.string(), asset_type: z.string(), download_url: z.string().max(4096) }))
    .max(10),
  paging: z.object({ next: z.string().optional() }).optional(),
});
const sendReceipt = z.object({
  messages: z.tuple([z.object({ id: z.string().regex(/^wamid\.[a-zA-Z0-9_+=/-]{1,394}$/) })]),
});
const launchPayload = z.record(z.string(), z.json());

function approvedTemplate(value: unknown, asset: AssetScope) {
  const parsed = templates.safeParse(value);
  if (!parsed.success) return null;
  const matches = parsed.data.data.filter(
    (template) => template.name === asset.templateName && template.language === asset.templateLanguage,
  );
  const [template] = matches;
  if (matches.length !== 1 || !template || template.status !== 'APPROVED' || template.category !== 'UTILITY')
    return null;
  const { components } = template;
  const body = components.find(({ type }) => type === 'BODY')?.text;
  const buttons = components.find(({ type }) => type === 'BUTTONS')?.buttons;
  const button = buttons?.[0];
  if (
    !body ||
    new Set(components.map(({ type }) => type)).size !== components.length ||
    buttons?.length !== 1 ||
    button?.type !== 'FLOW' ||
    !button.text?.trim() ||
    /\{\{|\}\}/.test(button.text) ||
    String(button.flow_id) !== asset.flowId ||
    (button.flow_action && button.flow_action.toUpperCase() !== 'NAVIGATE') ||
    (button.navigate_screen &&
      ![WHATSAPP_FORM_SCREEN, 'FIRST_ENTRY_SCREEN'].includes(button.navigate_screen)) ||
    components.some(
      ({ type, text, format }) =>
        type !== 'BUTTONS' &&
        (!['BODY', 'HEADER', 'FOOTER'].includes(type) ||
          (format && format !== 'TEXT') ||
          !text?.trim() ||
          /\{\{|\}\}/.test(text)),
    )
  )
    return null;
  return { template, body };
}

function expectedDocument(document: FlowJson) {
  const serialized = JSON.stringify(document);
  if (!serialized || Buffer.byteLength(serialized) > flowBytes) return null;
  const parsed = flowDocument.safeParse(JSON.parse(serialized));
  if (
    !parsed.success ||
    parsed.data.data_api_version !== undefined ||
    parsed.data.routing_model !== undefined
  )
    return null;
  const [screen] = parsed.data.screens;
  if (parsed.data.screens.length !== 1 || screen?.id !== WHATSAPP_FORM_SCREEN || screen.terminal !== true)
    return null;
  const data = screen.data;
  return {
    canonical: stableJson(parsed.data),
    launchKeys: new Set(data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : []),
  };
}

/** Only the bounded signed URLs returned by the authenticated Flow assets edge can be fetched. */
function flowDownloadUrl(value: string, accessToken: string) {
  try {
    const url = new URL(value);
    const allowedHost =
      url.hostname === 'mmg.whatsapp.net' || /^scontent(?:[.-][a-z0-9]+)*\.fbcdn\.net$/.test(url.hostname);
    if (
      url.protocol !== 'https:' ||
      !allowedHost ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith('/m1/v/') ||
      !url.search ||
      url.href.includes(accessToken) ||
      [...url.searchParams].some(
        ([key, value]) => key.toLowerCase() === 'access_token' || value.includes(accessToken),
      )
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

async function boundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new Error('Missing provider body');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw new Error('Provider body exceeds its limit');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Provider body exceeds its limit');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function providerRejection(status: number): boolean {
  return status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
}

/** Direct Meta transport for an owner-selected tenant asset. Durable consent and dispatch claims are caller responsibilities. */
export function createBusinessReceptionFormWhatsAppProvider(
  prisma: Pick<PrismaClient, 'whatsAppAccount'>,
  options: {
    meta: Pick<WhatsAppOnboardingService, 'status' | 'credentialsFor'>;
    graphApiVersion: string;
    http?: (url: URL, init: RequestInit) => Promise<Response>;
  },
) {
  const version = graphVersion.safeParse(options.graphApiVersion);
  const http = options.http ?? fetch;

  async function senderFor({
    businessId,
    phoneNumberId,
    accountId,
    wabaId,
  }: BusinessReceptionFormWhatsAppResolveInput) {
    const account = await options.meta.status(businessId);
    if (
      !account ||
      account.status !== 'CONNECTED' ||
      account.phoneNumberId !== phoneNumberId ||
      account.id !== accountId ||
      account.wabaId !== wabaId ||
      (account.tokenExpiresAt && account.tokenExpiresAt.getTime() <= Date.now())
    )
      return null;
    const otherTenant = await prisma.whatsAppAccount.findFirst({
      where: { wabaId: account.wabaId, businessId: { not: businessId }, status: 'CONNECTED' },
      select: { id: true },
    });
    if (otherTenant) return null;
    const credentials = await options.meta.credentialsFor(businessId);
    return credentials?.phoneNumberId === phoneNumberId &&
      credentials.wabaId === account.wabaId &&
      credentials.accessToken.trim()
      ? { accountId: account.id, wabaId: account.wabaId, phoneNumberId, accessToken: credentials.accessToken }
      : null;
  }

  async function verify(
    asset: BusinessReceptionFormWhatsAppResolveInput,
    document: ReturnType<typeof expectedDocument>,
  ): Promise<{ status: 'ready'; approval: Approval } | Blocked> {
    if (!version.success) return { status: 'unavailable' };
    if (
      !document ||
      asset.phoneNumberId === d10WhatsApp.phoneNumberId ||
      !isMetaTemplateLanguage(asset.language) ||
      !metaTemplateLanguages[asset.language].some((code) => code === asset.templateLanguage)
    )
      return { status: 'rejected' };

    try {
      const sender = await senderFor(asset);
      if (!sender) return { status: 'rejected' };
      const manager = new WhatsAppFlowManager({ ...sender, graphApiVersion: version.data, http });
      const graphUrl = (path: string) => new URL(`${graphOrigin}/${version.data}/${path}`);
      const authorization = { Authorization: `Bearer ${sender.accessToken}` };
      const get = (url: URL) =>
        http(url, {
          method: 'GET',
          headers: authorization,
          redirect: 'error',
          signal: AbortSignal.timeout(7_000),
        });
      const url = graphUrl(`${sender.wabaId}/message_templates`);
      url.searchParams.set('fields', 'id,name,language,status,category,components');
      url.searchParams.set('name', asset.templateName);
      url.searchParams.set('language', asset.templateLanguage);
      url.searchParams.set('limit', '25');
      const [flow, templateResponse] = await Promise.all([manager.get(asset.flowId), get(url)]);
      if (!templateResponse.ok)
        return { status: providerRejection(templateResponse.status) ? 'rejected' : 'unavailable' };
      const template = approvedTemplate(await boundedJson(templateResponse, flowBytes), asset);
      if (
        !template ||
        template.body.includes(sender.accessToken) ||
        flow.status !== 'PUBLISHED' ||
        flow.endpoint_uri ||
        flow.data_api_version
      )
        return { status: 'rejected' };

      const assetsUrl = graphUrl(`${asset.flowId}/assets`);
      assetsUrl.searchParams.set('fields', 'name,asset_type,download_url');
      const listing = await get(assetsUrl);
      if (!listing.ok) return { status: providerRejection(listing.status) ? 'rejected' : 'unavailable' };
      const assets = flowAssets.parse(await boundedJson(listing, 32 * 1024));
      const [source] = assets.data;
      if (
        assets.data.length !== 1 ||
        assets.paging?.next ||
        source?.name !== 'flow.json' ||
        source.asset_type !== 'FLOW_JSON'
      )
        return { status: 'rejected' };
      const download = flowDownloadUrl(source.download_url, sender.accessToken);
      if (!download) return { status: 'rejected' };
      const downloaded = await http(download, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(7_000),
      });
      if (!downloaded.ok) return { status: 'unavailable' };
      if (stableJson(await boundedJson(downloaded, flowBytes)) !== document.canonical)
        return { status: 'rejected' };

      const { accountId, wabaId, phoneNumberId } = sender;
      const approvalFingerprint = createHash('sha256')
        .update(
          stableJson({
            purpose: 'chintu-reception-form-whatsapp-v1',
            asset,
            accountId,
            wabaId,
            document: document.canonical,
            template: template.template,
          }),
        )
        .digest('hex');
      return {
        status: 'ready',
        approval: { accountId, wabaId, phoneNumberId, approvalFingerprint, body: template.body },
      };
    } catch (error) {
      return {
        status:
          error instanceof WhatsAppFlowError && providerRejection(error.status) ? 'rejected' : 'unavailable',
      };
    }
  }

  return {
    async resolve(
      input: BusinessReceptionFormWhatsAppResolveInput,
      expectedFlowDocument: FlowJson,
    ): Promise<BusinessReceptionFormWhatsAppResolution> {
      const parsed = connectedAsset.safeParse(input);
      if (!parsed.success) return { status: 'rejected' };
      const result = await verify(parsed.data, expectedDocument(expectedFlowDocument));
      return result.status === 'ready' ? { status: 'ready', ...result.approval } : result;
    },

    /** Call once for a claimed dispatch. A transport failure after POST leaves the send unknown. */
    async dispatch(input: {
      asset: BusinessReceptionFormWhatsAppAsset;
      expectedFlowDocument: FlowJson;
      to: string;
      flowToken: string;
      launchData: FlowObject;
      beforeSend?: () => Promise<boolean>;
    }): Promise<BusinessReceptionFormWhatsAppDispatch> {
      const pinned = pinnedAsset.safeParse(input.asset);
      const document = expectedDocument(input.expectedFlowDocument);
      const data = launchPayload.safeParse(input.launchData);
      if (
        !pinned.success ||
        !document ||
        !isE164(input.to) ||
        !opaqueFlowToken.safeParse(input.flowToken).success ||
        !data.success ||
        Object.keys(data.data).some((key) => !document.launchKeys.has(key)) ||
        Buffer.byteLength(JSON.stringify(data.data)) > launchBytes
      )
        return { status: 'rejected' };

      const { approvalFingerprint, ...asset } = pinned.data;
      const result = await verify(asset, document);
      if (result.status !== 'ready') return result;
      if (result.approval.approvalFingerprint !== approvalFingerprint) return { status: 'rejected' };

      const sender = await senderFor(asset).catch(() => null);
      if (!sender || !version.success) return { status: 'unavailable' };
      if (input.beforeSend && !(await input.beforeSend().catch(() => false))) return { status: 'rejected' };

      try {
        const response = await http(
          new URL(`${graphOrigin}/${version.data}/${sender.phoneNumberId}/messages`),
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${sender.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: toWhatsAppRecipient(input.to),
              type: 'template',
              template: {
                name: asset.templateName,
                language: { code: asset.templateLanguage },
                components: [
                  {
                    type: 'button',
                    sub_type: 'flow',
                    index: '0',
                    parameters: [
                      {
                        type: 'action',
                        action: {
                          flow_token: input.flowToken,
                          ...(Object.keys(data.data).length && { flow_action_data: data.data }),
                        },
                      },
                    ],
                  },
                ],
              },
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!response.ok) return { status: providerRejection(response.status) ? 'rejected' : 'unknown' };
        const receipt = sendReceipt.safeParse(await boundedJson(response, 16 * 1024));
        if (receipt.success) return { status: 'accepted', providerMessageId: receipt.data.messages[0].id };
      } catch {
        // A lost or unreadable acceptance must never authorize a second POST.
      }
      return { status: 'unknown' };
    },
  };
}
