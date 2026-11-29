import { z } from 'zod';
import { d10WhatsApp } from '../../../config/d10-whatsapp';
import { isE164 } from '../../../lib/phone';

type FlowAssets = { flowId: string; templateName: string; templateLanguage: string };
type DispatchInput = { requestId: string; to: string } & (
  | { kind: 'text'; body: string }
  | (FlowAssets & { kind: 'flow'; flowToken: string; consent: 'voice_confirmed' })
);
type DispatchOutcome = { status: 'accepted'; providerMessageId: string } | { status: 'rejected' | 'unknown' };

const checkedForm = z.object({ body: z.string().trim().min(1).max(4096) });
const acceptedMessage = z.object({ providerMessageId: z.string().startsWith('wamid.').max(400) });
const checkedWindow = z.object({ canReply: z.boolean() });

export class D10WhatsAppSendUnconfirmed extends Error {
  constructor() {
    super('WhatsApp send was not confirmed. Check the delivery status before sending again.');
  }
}

export function createD10WhatsAppSender(
  env = process.env,
  http: (url: URL, options: RequestInit) => Promise<Response> = fetch,
) {
  const key = env.CHINTU_D10_WHATSAPP_KEY?.trim();
  if (!key) return;
  const businessId = env.CHINTU_WHATSAPP_BUSINESS_ID?.trim();
  if (!/^[a-zA-Z0-9_-]{32,256}$/.test(key) || !businessId || !/^[a-zA-Z0-9_-]{1,64}$/.test(businessId)) {
    throw new Error('Invalid Chintu D10 WhatsApp bridge configuration.');
  }

  function post(
    path: 'form' | 'dispatch' | 'window',
    payload: FlowAssets | DispatchInput | { to: string },
    timeoutMs: number,
  ) {
    return http(new URL(`/api/internal/chintu/whatsapp/${path}`, d10WhatsApp.origin), {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, businessId }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return {
    businessId,
    phoneNumberId: d10WhatsApp.phoneNumberId,
    sender: d10WhatsApp.sender,
    async canReply(to: string): Promise<boolean> {
      if (!isE164(to)) return false;
      const response = await post('window', { to }, 5_000);
      if (!response.ok) return false;
      const result = checkedWindow.safeParse(await response.json());
      return result.success && result.data.canReply;
    },
    async checkForm(assets: FlowAssets): Promise<string | undefined> {
      const response = await post('form', assets, 10_000);
      if (response.status === 429 || response.status >= 500) throw new Error('d10_form_check_unavailable');
      if (!response.ok) return;
      const result = checkedForm.safeParse(await response.json());
      return result.success ? result.data.body : undefined;
    },
    async send(input: DispatchInput): Promise<DispatchOutcome> {
      if (!isE164(input.to)) return { status: 'rejected' };
      try {
        const response = await post('dispatch', input, 20_000);
        if (response.ok) {
          const result = acceptedMessage.safeParse(await response.json());
          if (result.success) return { status: 'accepted', providerMessageId: result.data.providerMessageId };
        } else if (
          response.status >= 400 &&
          response.status < 500 &&
          ![408, 409, 425].includes(response.status)
        ) {
          return { status: 'rejected' };
        }
      } catch {
        // The gateway may have already dispatched this request. Never retry based on a transport error.
      }
      return { status: 'unknown' };
    },
  };
}

export type D10WhatsAppSender = NonNullable<ReturnType<typeof createD10WhatsAppSender>>;
