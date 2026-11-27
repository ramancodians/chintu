import { useEffect, useMemo, useState } from 'react';
import {
  Copy,
  Link2,
  MoreHorizontal,
  Pencil,
  Plus,
  ReceiptText,
  RotateCcw,
  Search,
  Trash2,
  Wallet,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import {
  PAYMENT_MODES,
  PAYMENT_STATUSES,
  apiErrorMessage,
  useDeletePayment,
  usePayments,
  useUpdatePayment,
  type Payment,
  type PaymentFilters,
  type PaymentMode,
  type PaymentStatus,
} from './api';
import CreatePaymentLinkDialog from './CreatePaymentLinkDialog';
import { MODE_LABELS, STATUS_LABELS, formatDate, formatMoney } from './format';
import ReceiptDialog from './ReceiptDialog';
import RecordPaymentDialog from './RecordPaymentDialog';
import { useIndustryLabels } from '@/lib/labels';

const ALL = 'ALL';
const modeItems = { [ALL]: 'All methods', ...MODE_LABELS };
const statusItems = { [ALL]: 'All statuses', ...STATUS_LABELS };

const STATUS_STYLES: Record<PaymentStatus, string> = {
  PAID: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  PENDING: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300',
  FAILED: 'bg-destructive/10 text-destructive',
  REFUNDED: 'bg-muted text-muted-foreground',
};

function startOfDay(value: string): string | undefined {
  if (!value) return undefined;
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).toISOString();
}

function endOfDay(value: string): string | undefined {
  if (!value) return undefined;
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, 23, 59, 59, 999).toISOString();
}

function SummaryTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card size="sm">
      <CardContent>
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{value}</p>
        {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
      </CardContent>
    </Card>
  );
}

function EmptyState({
  filtered,
  onRecord,
  onLink,
}: {
  filtered: boolean;
  onRecord: () => void;
  onLink: () => void;
}) {
  const labels = useIndustryLabels();
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <span className="flex size-12 items-center justify-center rounded-2xl bg-white text-primary shadow-sm ring-1 ring-border dark:bg-card">
        <Wallet className="size-6" aria-hidden="true" />
      </span>
      <h2 className="mt-4 text-base font-semibold">
        {filtered ? 'No matching payments' : 'No payments yet'}
      </h2>
      <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
        {filtered
          ? 'Try a different method, status or date range.'
          : `Record money you received, or send a ${labels.customer.toLowerCase()} a link to pay online.`}
      </p>
      {!filtered && (
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Button variant="outline" onClick={onLink}>
            <Link2 />
            Create payment link
          </Button>
          <Button onClick={onRecord}>
            <Plus />
            Record payment
          </Button>
        </div>
      )}
    </div>
  );
}

export default function PaymentsPage() {
  const labels = useIndustryLabels();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<PaymentMode | typeof ALL>(ALL);
  const [status, setStatus] = useState<PaymentStatus | typeof ALL>(ALL);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const [recordOpen, setRecordOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [editing, setEditing] = useState<Payment | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const id = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);

  const filters = useMemo<PaymentFilters>(
    () => ({
      ...(mode !== ALL ? { mode } : {}),
      ...(status !== ALL ? { status } : {}),
      ...(from ? { from: startOfDay(from) } : {}),
      ...(to ? { to: endOfDay(to) } : {}),
      ...(q ? { q } : {}),
    }),
    [mode, status, from, to, q],
  );
  const filtered = Object.keys(filters).length > 0;

  const query = usePayments(filters);
  const payments = query.data?.pages.flatMap((page) => page.payments) ?? [];
  const summary = query.data?.pages[0]?.summary;

  const update = useUpdatePayment();
  const remove = useDeletePayment();

  const onError = (err: unknown) => setActionError(apiErrorMessage(err));

  const markRefunded = (payment: Payment) => {
    if (!window.confirm(`Mark ${payment.receiptNumber} (${formatMoney(payment.amount)}) as refunded?`))
      return;
    setActionError(null);
    update.mutate({ id: payment.id, input: { status: 'REFUNDED' } }, { onError });
  };

  const deletePayment = (payment: Payment) => {
    if (
      !window.confirm(
        `Delete ${payment.receiptNumber} (${formatMoney(payment.amount)})? This cannot be undone.`,
      )
    )
      return;
    setActionError(null);
    remove.mutate(payment.id, { onError });
  };

  const clearFilters = () => {
    setSearch('');
    setQ('');
    setMode(ALL);
    setStatus(ALL);
    setFrom('');
    setTo('');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Payments</h1>
          <p className="text-sm text-muted-foreground">
            Money collected from {labels.customers.toLowerCase()}.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setLinkOpen(true)}>
            <Link2 />
            Payment link
          </Button>
          <Button onClick={() => setRecordOpen(true)}>
            <Plus />
            Record payment
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {summary ? (
          <>
            <SummaryTile
              label="Collected"
              value={formatMoney(summary.paidAmount)}
              hint={`${summary.paidCount} payment${summary.paidCount === 1 ? '' : 's'}`}
            />
            <SummaryTile
              label="Awaiting online"
              value={formatMoney(summary.pendingAmount)}
              hint={`${summary.pendingCount} link${summary.pendingCount === 1 ? '' : 's'}`}
            />
            <SummaryTile label="Refunded" value={formatMoney(summary.refundedAmount)} />
            <SummaryTile
              label="Top method"
              value={(() => {
                const top = (Object.entries(summary.byMode) as [PaymentMode, number][]).sort(
                  (a, b) => b[1] - a[1],
                )[0];
                return top ? MODE_LABELS[top[0]] : '—';
              })()}
              hint={`${summary.count} total`}
            />
          </>
        ) : (
          Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[84px] rounded-[1rem]" />)
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            placeholder="Search payer, phone, receipt or reference"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search payments"
          />
        </div>
        <Select
          items={modeItems}
          value={mode}
          onValueChange={(value) => setMode((value as PaymentMode | null) ?? ALL)}
        >
          <SelectTrigger className="h-11 sm:h-9" aria-label="Filter by method">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All methods</SelectItem>
            {PAYMENT_MODES.map((value) => (
              <SelectItem key={value} value={value}>
                {MODE_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          items={statusItems}
          value={status}
          onValueChange={(value) => setStatus((value as PaymentStatus | null) ?? ALL)}
        >
          <SelectTrigger className="h-11 sm:h-9" aria-label="Filter by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All statuses</SelectItem>
            {PAYMENT_STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {STATUS_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex items-center gap-1.5">
          <Input
            type="date"
            className="w-auto"
            value={from}
            max={to || undefined}
            onChange={(e) => setFrom(e.target.value)}
            aria-label="From date"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            className="w-auto"
            value={to}
            min={from || undefined}
            onChange={(e) => setTo(e.target.value)}
            aria-label="To date"
          />
        </div>
        {filtered && (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            Clear
          </Button>
        )}
      </div>

      {actionError && <p className="text-sm text-destructive">{actionError}</p>}

      <Card className="py-0">
        {query.isPending ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : query.isError ? (
          <div className="p-6 text-sm text-destructive">
            {apiErrorMessage(query.error, 'Could not load payments')}
          </div>
        ) : payments.length === 0 ? (
          <EmptyState
            filtered={filtered}
            onRecord={() => setRecordOpen(true)}
            onLink={() => setLinkOpen(true)}
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-4">Receipt</TableHead>
                <TableHead>Paid by</TableHead>
                <TableHead className="hidden sm:table-cell">Method</TableHead>
                <TableHead className="hidden md:table-cell">Reference</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead className="w-10 pr-4">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell className="pl-4">
                    <div className="font-medium">{payment.receiptNumber}</div>
                    <div className="text-xs text-muted-foreground">
                      {formatDate(payment.paidAt ?? payment.createdAt)}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="max-w-44 truncate font-medium">{payment.payerName}</div>
                    {payment.payerPhone && (
                      <div className="text-xs text-muted-foreground">{payment.payerPhone}</div>
                    )}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">{MODE_LABELS[payment.mode]}</TableCell>
                  <TableCell className="hidden max-w-40 truncate text-muted-foreground md:table-cell">
                    {payment.reference ?? '—'}
                  </TableCell>
                  <TableCell>
                    <Badge className={cn('border-transparent', STATUS_STYLES[payment.status])}>
                      {STATUS_LABELS[payment.status]}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {formatMoney(payment.amount, payment.currency)}
                  </TableCell>
                  <TableCell className="pr-4">
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={<Button variant="ghost" size="icon-sm" aria-label="Payment actions" />}
                      >
                        <MoreHorizontal />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-48">
                        {(payment.status === 'PAID' || payment.status === 'REFUNDED') && (
                          <DropdownMenuItem onClick={() => setReceiptId(payment.id)}>
                            <ReceiptText />
                            View receipt
                          </DropdownMenuItem>
                        )}
                        {payment.paymentLinkUrl && payment.status === 'PENDING' && (
                          <DropdownMenuItem
                            onClick={() => void navigator.clipboard?.writeText(payment.paymentLinkUrl ?? '')}
                          >
                            <Copy />
                            Copy payment link
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => setEditing(payment)}>
                          <Pencil />
                          Edit
                        </DropdownMenuItem>
                        {payment.status === 'PAID' && (
                          <DropdownMenuItem onClick={() => markRefunded(payment)}>
                            <RotateCcw />
                            Mark refunded
                          </DropdownMenuItem>
                        )}
                        {!(payment.provider && payment.status === 'PAID') && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" onClick={() => deletePayment(payment)}>
                              <Trash2 />
                              Delete
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {query.hasNextPage && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}

      <RecordPaymentDialog open={recordOpen} onOpenChange={setRecordOpen} />
      <RecordPaymentDialog
        open={Boolean(editing)}
        onOpenChange={(open) => !open && setEditing(null)}
        payment={editing}
      />
      <CreatePaymentLinkDialog open={linkOpen} onOpenChange={setLinkOpen} />
      <ReceiptDialog paymentId={receiptId} onClose={() => setReceiptId(null)} />
    </div>
  );
}
