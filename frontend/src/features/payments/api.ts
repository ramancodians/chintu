import '@/lib/chintu-core';
import axios from 'axios';
import { createHttpClient } from '@chintu/core';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';

// Typed client for backend/modules/payments (port of labdash client/src/clientAPI/paymentsAPI.ts).

const api = createHttpClient({ basePath: '/api/payments', auth: true });

export const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'OTHER'] as const;
export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface Payment {
  id: string;
  businessId: string;
  /** Paise. */
  amount: number;
  currency: string;
  mode: PaymentMode;
  status: PaymentStatus;
  payerName: string;
  payerPhone: string | null;
  reference: string | null;
  notes: string | null;
  receiptNumber: string;
  receiptSeq: number;
  provider: string | null;
  providerOrderId: string | null;
  providerPaymentId: string | null;
  paymentLinkUrl: string | null;
  createdByUserId: string;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentsSummary {
  count: number;
  paidAmount: number;
  paidCount: number;
  pendingAmount: number;
  pendingCount: number;
  refundedAmount: number;
  failedCount: number;
  byMode: Partial<Record<PaymentMode, number>>;
}

export interface PaymentsPage {
  payments: Payment[];
  nextCursor: string | null;
  summary: PaymentsSummary;
}

export interface PaymentFilters {
  mode?: PaymentMode;
  status?: PaymentStatus;
  /** ISO date-time. */
  from?: string;
  to?: string;
  q?: string;
}

export interface RecordPaymentInput {
  amount: number;
  mode: PaymentMode;
  payerName: string;
  payerPhone?: string | null;
  reference?: string | null;
  notes?: string | null;
  paidAt?: string;
}

export type UpdatePaymentInput = Partial<RecordPaymentInput> & { status?: PaymentStatus };

export interface CreatePaymentLinkInput {
  amount: number;
  payerName: string;
  payerPhone?: string | null;
  reference?: string | null;
  notes?: string | null;
  description?: string | null;
  notifySms?: boolean;
}

export interface PaymentReceipt {
  paymentId: string;
  receiptNumber: string;
  issuedAt: string;
  amount: number;
  currency: string;
  mode: PaymentMode;
  status: PaymentStatus;
  payer: { name: string; phone: string | null };
  reference: string | null;
  notes: string | null;
  provider: string | null;
  providerPaymentId: string | null;
  business: {
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    taxNumber: string | null;
    registrationNumber: string | null;
  } | null;
  recordedBy: string | null;
}

export const paymentsApi = {
  list: (filters: PaymentFilters & { cursor?: string; limit?: number } = {}) =>
    api.get<PaymentsPage>('/', { params: filters }).then((r) => r.data),
  get: (id: string) => api.get<{ payment: Payment }>(`/${id}`).then((r) => r.data.payment),
  record: (input: RecordPaymentInput) =>
    api.post<{ payment: Payment }>('/', input).then((r) => r.data.payment),
  update: (id: string, input: UpdatePaymentInput) =>
    api.put<{ payment: Payment }>(`/${id}`, input).then((r) => r.data.payment),
  remove: (id: string) => api.delete<{ success: true }>(`/${id}`).then((r) => r.data),
  createLink: (input: CreatePaymentLinkInput) =>
    api.post<{ payment: Payment }>('/links', input).then((r) => r.data.payment),
  receipt: (id: string) => api.get<{ receipt: PaymentReceipt }>(`/${id}/receipt`).then((r) => r.data.receipt),
};

/** The server's `{ error }` message, or a fallback. */
export function apiErrorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

const paymentsKey = ['payments'] as const;

export function usePayments(filters: PaymentFilters) {
  return useInfiniteQuery({
    queryKey: [...paymentsKey, 'list', filters],
    queryFn: ({ pageParam }) => paymentsApi.list({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

function useInvalidatingMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: paymentsKey }),
  });
}

export const useRecordPayment = () => useInvalidatingMutation(paymentsApi.record);
export const useCreatePaymentLink = () => useInvalidatingMutation(paymentsApi.createLink);
export const useUpdatePayment = () =>
  useInvalidatingMutation(({ id, input }: { id: string; input: UpdatePaymentInput }) =>
    paymentsApi.update(id, input),
  );
export const useDeletePayment = () => useInvalidatingMutation(paymentsApi.remove);
