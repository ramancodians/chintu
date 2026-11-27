import '@/lib/chintu-core';
import axios from 'axios';
import { createHttpClient } from '@chintu/core';
import type { FeatureId } from '@shared/features';

// Post-checkout setup: backend/modules/payments/features-setup.ts (/api/billing/setup),
// backend/modules/calling/setup-router.ts (/api/calls/setup), image-maker brand kit, Google presence.
const billing = createHttpClient({ basePath: '/api/billing', auth: true });
const callingSetup = createHttpClient({ basePath: '/api/calls/setup', auth: true });
const imageMaker = createHttpClient({ basePath: '/api/image-maker', auth: true });
const presence = createHttpClient({ basePath: '/api/presence/google', auth: true });

export interface FeatureSetupItem {
  id: FeatureId;
  setupCompleted: boolean;
  ready: boolean;
}

export interface CallingSetupRequest {
  status: string;
  legalBusinessName: string;
  registrationDocumentType: string;
  requestedNumber: string | null;
  submittedAt: string;
}

export const setupApi = {
  status: () => billing.get<{ setup: FeatureSetupItem[] }>('/setup').then((r) => r.data.setup),
  complete: (feature: FeatureId, body: Record<string, unknown> = {}) =>
    billing.post<{ setup: FeatureSetupItem[] }>(`/setup/${feature}/complete`, body).then((r) => r.data.setup),
  callingRequest: () =>
    callingSetup.get<{ request: CallingSetupRequest | null }>('/').then((r) => r.data.request),
  submitCalling: (form: FormData) =>
    callingSetup.post<{ request: CallingSetupRequest }>('/', form).then((r) => r.data.request),
  saveBrandKit: (body: { name: string; colors: string[]; tone: string; tagline?: string }) =>
    imageMaker.put('/brand-kit', body).then((r) => r.data),
  /** Starts the Google owner session (cookie) for the owner console at `path`. */
  startGoogleSession: (path: string) => presence.post('/session', { path }).then(() => undefined),
};

export function setupError(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}
