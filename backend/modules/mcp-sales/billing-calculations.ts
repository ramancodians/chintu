import type { Payment } from '../../generated/prisma/client';

export type PaymentValue = Pick<Payment, 'amount' | 'status' | 'provider' | 'providerPaymentId'>;

function payerKey(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function paymentPayerMatches(
  payment: Pick<Payment, 'payerName' | 'payerPhone'>,
  contact: { name: string; phone?: string | null },
) {
  return contact.phone && payment.payerPhone
    ? contact.phone === payment.payerPhone
    : payerKey(contact.name) === payerKey(payment.payerName);
}

export function paymentEvidence(payment: Pick<Payment, 'status' | 'provider' | 'providerPaymentId'>) {
  if (!payment.provider) return 'MANUAL_ENTRY';
  if (payment.status === 'PAID' && payment.providerPaymentId) return 'PROVIDER_CONFIRMED';
  return 'PROVIDER_RECORD';
}

export function invoiceTotals(amount: number, payments: PaymentValue[]) {
  let collected = 0;
  let manual = 0;
  let providerConfirmed = 0;
  let requested = 0;
  for (const payment of payments) {
    if (payment.status === 'PAID') {
      collected += payment.amount;
      if (paymentEvidence(payment) === 'MANUAL_ENTRY') manual += payment.amount;
      if (paymentEvidence(payment) === 'PROVIDER_CONFIRMED') providerConfirmed += payment.amount;
    }
    if (payment.status === 'PENDING' && payment.provider) requested += payment.amount;
  }
  return {
    amount_minor: amount,
    collected_minor: collected,
    manual_entries_minor: manual,
    provider_confirmed_minor: providerConfirmed,
    pending_requests_minor: requested,
    outstanding_minor: Math.max(0, amount - collected),
    overpaid_minor: Math.max(0, collected - amount),
  };
}

type CsvCell = string | number | null;

export function accountingCsv(rows: CsvCell[][]) {
  return (
    rows
      .map((row) =>
        row
          .map((cell) => {
            if (cell == null) return '';
            if (typeof cell === 'number') return String(cell);
            // Spreadsheet formula introducers, even after whitespace, must be treated as plain text.
            const text = /^[\t\r\n]|^\s*[=+@\uFF1D\uFF0B\uFF0D\uFF20-]/u.test(cell) ? `'${cell}` : cell;
            return `"${text.replaceAll('"', '""')}"`;
          })
          .join(','),
      )
      .join('\r\n') + '\r\n'
  );
}
