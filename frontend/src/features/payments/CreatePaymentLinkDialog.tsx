import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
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
import { Switch } from '@/components/ui/switch';
import { apiErrorMessage, useCreatePaymentLink, type Payment } from './api';
import { formatMoney, rupeesToPaise } from './format';
import { useIndustryLabels } from '@/lib/labels';

// Razorpay payment link (labdash controllers/invoice.ts online payment, PublicInvoicePayment.tsx):
// the customer pays on Razorpay's hosted page; the webhook marks the payment PAID.

export function CopyLinkButton({ url, className }: { url: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      className={className}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(url);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          window.prompt('Copy this link', url);
        }
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? 'Copied' : 'Copy link'}
    </Button>
  );
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export default function CreatePaymentLinkDialog({ open, onOpenChange }: Props) {
  const labels = useIndustryLabels();
  const createLink = useCreatePaymentLink();
  const [amount, setAmount] = useState('');
  const [payerName, setPayerName] = useState('');
  const [payerPhone, setPayerPhone] = useState('');
  const [reference, setReference] = useState('');
  const [notifySms, setNotifySms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Payment | null>(null);

  useEffect(() => {
    if (!open) return;
    setAmount('');
    setPayerName('');
    setPayerPhone('');
    setReference('');
    setNotifySms(false);
    setError(null);
    setCreated(null);
    createLink.reset();
  }, [open]);

  const paise = rupeesToPaise(amount);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!paise || paise < 100) {
      setError('Online payments must be at least ₹1');
      return;
    }
    if (!payerName.trim()) {
      setError('Enter who should pay');
      return;
    }
    setError(null);
    createLink.mutate(
      {
        amount: paise,
        payerName: payerName.trim(),
        payerPhone: payerPhone.trim() || null,
        reference: reference.trim() || null,
        notifySms: notifySms && Boolean(payerPhone.trim()),
      },
      {
        onSuccess: setCreated,
        onError: (err) => setError(apiErrorMessage(err, 'Could not create the payment link')),
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {created?.paymentLinkUrl ? (
          <div className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Payment link ready</DialogTitle>
              <DialogDescription>
                Share this link with {created.payerName}. It is marked paid automatically once they pay{' '}
                {formatMoney(created.amount, created.currency)}.
              </DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 p-2">
              <span className="min-w-0 flex-1 truncate px-1 font-mono text-sm">{created.paymentLinkUrl}</span>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                render={<a href={created.paymentLinkUrl} target="_blank" rel="noreferrer" />}
                nativeButton={false}
              >
                <ExternalLink />
                Open
              </Button>
              <CopyLinkButton url={created.paymentLinkUrl} />
              <Button type="button" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Create a payment link</DialogTitle>
              <DialogDescription>
                The {labels.customer.toLowerCase()} pays online by UPI, card or netbanking.
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-1.5">
              <Label htmlFor="link-amount">Amount (₹)</Label>
              <Input
                id="link-amount"
                inputMode="decimal"
                placeholder="1500"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                autoFocus
              />
              <p className="text-xs text-muted-foreground">{paise ? formatMoney(paise) : ' '}</p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="link-name">{labels.customer} name</Label>
                <Input
                  id="link-name"
                  value={payerName}
                  onChange={(e) => setPayerName(e.target.value)}
                  maxLength={200}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="link-phone">Phone (optional)</Label>
                <Input
                  id="link-phone"
                  type="tel"
                  placeholder="+91 98765 43210"
                  value={payerPhone}
                  onChange={(e) => setPayerPhone(e.target.value)}
                  maxLength={32}
                />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="link-ref">Reference (optional)</Label>
              <Input
                id="link-ref"
                placeholder="Invoice no., treatment…"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                maxLength={200}
              />
            </div>

            <label className="flex items-center justify-between gap-3 text-sm">
              <span>
                Send by SMS
                <span className="block text-xs text-muted-foreground">
                  Razorpay texts the link to the phone above.
                </span>
              </span>
              <Switch checked={notifySms} onCheckedChange={setNotifySms} disabled={!payerPhone.trim()} />
            </label>

            {error && <p className="text-sm text-destructive">{error}</p>}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={createLink.isPending}>
                {createLink.isPending ? 'Creating…' : 'Create link'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
