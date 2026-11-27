import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { apiErrorMessage, paymentsApi } from './api';
import { MODE_LABELS, STATUS_LABELS, formatDateTime, formatMoney } from './format';

// Receipt view of GET /api/payments/:id/receipt (labdash GET /payment/receipt/:paymentId). Printed via the browser.

function Row({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div className="flex justify-between gap-4 py-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium">{value}</dd>
    </div>
  );
}

export default function ReceiptDialog({
  paymentId,
  onClose,
}: {
  paymentId: string | null;
  onClose: () => void;
}) {
  const receipt = useQuery({
    queryKey: ['payments', 'receipt', paymentId],
    queryFn: () => paymentsApi.receipt(paymentId as string),
    enabled: Boolean(paymentId),
    retry: false,
  });
  const data = receipt.data;

  return (
    <Dialog open={Boolean(paymentId)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Receipt</DialogTitle>
        </DialogHeader>
        {receipt.isPending ? (
          <div className="grid gap-2">
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : receipt.isError ? (
          <p className="text-sm text-destructive">
            {apiErrorMessage(receipt.error, 'Could not load the receipt')}
          </p>
        ) : data ? (
          <div className="grid gap-4">
            {data.business && (
              <div>
                <p className="text-base font-semibold">{data.business.name}</p>
                {data.business.address && (
                  <p className="text-xs text-muted-foreground">{data.business.address}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  {[data.business.phone, data.business.email].filter(Boolean).join(' · ')}
                </p>
                {data.business.taxNumber && (
                  <p className="text-xs text-muted-foreground">Tax no. {data.business.taxNumber}</p>
                )}
              </div>
            )}
            <div className="rounded-xl bg-muted/50 p-4 text-center">
              <p className="text-xs tracking-wide text-muted-foreground uppercase">Amount received</p>
              <p className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">
                {formatMoney(data.amount, data.currency)}
              </p>
              {data.status === 'REFUNDED' && <p className="mt-1 text-xs text-destructive">Refunded</p>}
            </div>
            <dl className="text-sm">
              <Row label="Receipt no." value={data.receiptNumber} />
              <Row label="Date" value={formatDateTime(data.issuedAt)} />
              <Row label="Received from" value={data.payer.name} />
              <Row label="Phone" value={data.payer.phone} />
              <Row label="Method" value={MODE_LABELS[data.mode]} />
              <Row label="Status" value={STATUS_LABELS[data.status]} />
              <Row label="Reference" value={data.reference} />
              <Row label="Razorpay payment" value={data.providerPaymentId} />
              <Row label="Recorded by" value={data.recordedBy} />
            </dl>
            {data.notes && (
              <>
                <Separator />
                <p className="text-sm text-muted-foreground">{data.notes}</p>
              </>
            )}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => window.print()} disabled={!data}>
            <Printer />
            Print
          </Button>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
