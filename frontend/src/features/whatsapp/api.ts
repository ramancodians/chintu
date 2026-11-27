import '@/lib/chintu-core';
import axios from 'axios';
import { createHttpClient } from '@chintu/core';

// Typed client for backend/modules/messages/whatsapp-router.ts. Ported from D10's
// packages/core/src/api/whatsapp-web.ts and packages/core/src/api/whatsappAccounts.ts.

const api = createHttpClient({ basePath: '/api/messages/whatsapp', auth: true });

export type WhatsAppWebStatus = {
  status: 'idle' | 'awaiting_scan' | 'connected' | 'disconnected' | 'error';
  qrDataUrl: string | null;
  connectedAt: string | null;
  error: string | null;
};

export interface WhatsAppAccount {
  id: string;
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  status: string;
  connectedAt: string | null;
  disconnectedAt: string | null;
  tokenExpiresAt: string | null;
}

export const whatsAppWebApi = {
  start: () => api.post<WhatsAppWebStatus>('/web/start').then((response) => response.data),
  status: () => api.get<WhatsAppWebStatus>('/web/status').then((response) => response.data),
  disconnect: () => api.post('/web/disconnect').then(() => undefined),
};

export const whatsappAccountsApi = {
  getSignupUrl: (timezone: string) =>
    api
      .get<{ url: string; state: string; expiresInSeconds: number }>('/meta/signup-url', {
        params: { timezone },
      })
      .then((response) => response.data),
  getStatus: () =>
    api.get<{ account: WhatsAppAccount | null }>('/meta/status').then((response) => response.data),
  disconnect: () => api.post<{ disconnected: number }>('/meta/disconnect').then((response) => response.data),
};

export function getWhatsAppApiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof message === 'string') return message;
  }
  return error instanceof Error ? error.message : 'The WhatsApp request failed.';
}
