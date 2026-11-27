import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { apiErrorMessage, useRecordPayment, useUpdatePayment, type Payment, type PaymentMode } from './api';
import { MODE_LABELS, formatMoney, paiseToRupeesInput, rupeesToPaise } from './format';
import { useIndustryLabels } from '@/lib/labels';

// Port of labdash client/src/UI/RecordPayment.tsx: amount, method, remark — without the invoice
// picker (lite has no invoices; the invoice number goes in `reference`). Also edits a payment.

/** ONLINE is reserved for Razorpay links. */
const MANUAL_MODES: PaymentMode[] = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'];
const modeItems = Object.fromEntries(MANUAL_MODES.map((mode) => [mode, MODE_LABELS[mode]]));

function todayInput(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function dateInputFromIso(iso: string | null): string {
  if (!iso) return todayInput();
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** A date-only input → that day at the current local time (keeps today's entries ordered). */
function paidAtFromInput(value: string): string | undefined {
  if (!value) return undefined;
  if (value === todayInput()) return new Date().toISOString();
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12).toISOString();
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When set, the dialog edits this payment instead of recording a new one. */
  payment?: Payment | null;
  onSaved?: (payment: Payment) => void;
}

export default function RecordPaymentDialog({ open, onOpenChange, payment, onSaved }: Props) {
  const labels = useIndustryLabels();
  const isEdit = Boolean(payment);
  const isOnline = Boolean(payment?.provider);
  const record = useRecordPayment();
  const update = useUpdatePayment();
  const pending = record.isPending || update.isPending;

  const [amount, setAmount] = useState('');
  const [mode, setMode] = useState<PaymentMode>('CASH');
  const [payerName, setPayerName] = useState('');
  const [payerPhone, setPayerPhone] = useState('');
  const [reference, setReference] = useState('');
  const [paidOn, setPaidOn] = useState(todayInput());
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAmount(payment ? paiseToRupeesInput(payment.amount) : '');
    setMode(payment?.mode ?? 'CASH');
    setPayerName(payment?.payerName ?? '');
    setPayerPhone(payment?.payerPhone ?? '');
    setReference(payment?.reference ?? '');
    setPaidOn(dateInputFromIso(payment?.paidAt ?? null));
    setNotes(payment?.notes ?? '');
    setError(null);
  }, [open, payment]);

  const paise = rupeesToPaise(amount);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!paise) {
      setError('Enter an amount greater than zero, e.g. 500 or 499.50');
      return;
    }
    if (!payerName.trim()) {
      setError('Enter who paid');
      return;
    }
    setError(null);
    const common = {
      payerName: payerName.trim(),
      payerPhone: payerPhone.trim() || null,
      reference: reference.trim() || null,
      notes: notes.trim() || null,
    };
    const options = {
      onSuccess: (saved: Payment) => {
        onSaved?.(saved);
        onOpenChange(false);
      },
      onError: (err: unknown) => setError(apiErrorMessage(err)),
    };
    if (payment) {
      update.mutate(
        {
          id: payment.id,
          input: isOnline ? common : { ...common, amount: paise, mode, paidAt: paidAtFromInput(paidOn) },
        },
        options,
      );
    } else {
      record.mutate({ ...common, amount: paise, mode, paidAt: paidAtFromInput(paidOn) }, options);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={onSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              {isEdit ? `Edit payment ${payment?.receiptNumber}` : 'Record a payment'}
            </DialogTitle>
            <DialogDescription>
              {isOnline
                ? 'Amount and method of an online payment are set by Razorpay.'
                : 'Money received in person: cash, UPI, card and so on.'}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="pay-amount">Amount (₹)</Label>
              <Input
                id="pay-amount"
                inputMode="decimal"
                placeholder="500"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                disabled={isOnline}
                autoFocus={!isEdit}
              />
              <p className="text-xs text-muted-foreground">{paise ? formatMoney(paise) : ' '}</p>
            </div>
            <div className="grid content-start gap-1.5">
              <Label>Method</Label>
              <Select
                items={isOnline ? { ONLINE: MODE_LABELS.ONLINE } : modeItems}
                value={mode}
                onValueChange={(value) => value && setMode(value as PaymentMode)}
                disabled={isOnline}
              >
                <SelectTrigger className="h-11 w-full sm:h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(isOnline ? (['ONLINE'] as PaymentMode[]) : MANUAL_MODES).map((value) => (
                    <SelectItem key={value} value={value}>
                      {MODE_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="pay-name">Paid by</Label>
              <Input
                id="pay-name"
                placeholder={`${labels.customer} name`}
                value={payerName}
                onChange={(e) => setPayerName(e.target.value)}
                maxLength={200}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="pay-phone">Phone (optional)</Label>
              <Input
                id="pay-phone"
                type="tel"
                placeholder="+91 98765 43210"
                value={payerPhone}
                onChange={(e) => setPayerPhone(e.target.value)}
                maxLength={32}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="pay-ref">Reference (optional)</Label>
              <Input
                id="pay-ref"
                placeholder="Invoice no., treatment…"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                maxLength={200}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="pay-date">Paid on</Label>
              <Input
                id="pay-date"
                type="date"
                value={paidOn}
                max={todayInput()}
                onChange={(e) => setPaidOn(e.target.value)}
                disabled={isOnline}
              />
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="pay-notes">Remark (optional)</Label>
            <Textarea
              id="pay-notes"
              placeholder="Type here"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={2000}
              rows={2}
            />
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? 'Saving…' : isEdit ? 'Save changes' : 'Record payment'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
