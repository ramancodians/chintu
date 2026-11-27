import '@/lib/chintu-core';
import axios from 'axios';
import { createHttpClient } from '@chintu/core';

// Typed client for backend/modules/calling/numbers-router.ts (/api/calls/number).
// Reference: D10 packages/core/src/api/callingKyc.ts `activateCallingNumber`.

const api = createHttpClient({ basePath: '/api/calls/number', auth: true });

export interface BusinessNumber {
  phoneNumber: string;
  status: 'PROVISIONING' | 'ACTIVE' | 'FAILED';
  country: string;
  numberType: string | null;
  region: string | null;
  monthlyRentalRate: string | null;
  assignedAt: string;
}

export interface NumberStatus {
  number: BusinessNumber | null;
  entitlement: {
    paid: boolean;
    planId: string | null;
    paidThrough: string | null;
    canProvisionNumber: boolean;
  };
  provisioningMode: 'company' | 'customer';
  purchasesEnabled: boolean;
}

export interface AvailableNumber {
  number: string;
  country: string;
  type: string | null;
  region: string | null;
  city: string | null;
  monthlyRentalRate: string | null;
  setupRate: string | null;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

export interface NumberSearch {
  country?: string;
  pattern?: string;
  region?: string;
}

export const phoneNumberApi = {
  status: () => api.get<NumberStatus>('/').then((r) => r.data),
  available: (search: NumberSearch = {}) =>
    api.get<{ numbers: AvailableNumber[] }>('/available', { params: search }).then((r) => r.data.numbers),
  purchase: (phoneNumber: string, country?: string) =>
    api.post<{ number: BusinessNumber }>('/', { phoneNumber, country }).then((r) => r.data.number),
};

/** The server's `{ error, code }`, or a fallback message. */
export function phoneNumberError(
  error: unknown,
  fallback = 'Something went wrong',
): { message: string; code?: string } {
  if (axios.isAxiosError(error)) {
    const data = error.response?.data as { error?: unknown; code?: unknown } | undefined;
    return {
      message: typeof data?.error === 'string' && data.error ? data.error : fallback,
      code: typeof data?.code === 'string' ? data.code : undefined,
    };
  }
  return { message: fallback };
}
