import { useCallback, useEffect, useRef, useState } from 'react';
import { Building2, CheckCircle2, LoaderCircle, MessageCircleMore, QrCode } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  getWhatsAppApiError,
  whatsAppWebApi,
  whatsappAccountsApi,
  type WhatsAppAccount,
  type WhatsAppWebStatus,
} from './api';

// Ported from D10's frontend/src/pages/WhatsAppConnect.tsx (WhatsAppConnectNextStep). D10 splits the
// two methods across a choose → connect wizard; here both are shown side by side, since a business
// may connect either or both. Health checks and the D10 step chrome are not ported.

function CardHeading({
  icon,
  title,
  subtitle,
  badge,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  badge?: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white text-primary shadow-sm ring-1 ring-border dark:bg-card">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">{title}</h2>
          {badge && <Badge variant="secondary">{badge}</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">{subtitle}</p>
      </div>
    </div>
  );
}

function Connected({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="flex items-start gap-3 rounded-xl bg-emerald-50 p-3 text-emerald-800 dark:bg-emerald-400/10 dark:text-emerald-300">
      <CheckCircle2 className="mt-0.5 size-5 shrink-0" />
      <span className="text-sm">
        <strong>{title}</strong>
        <br />
        {detail}
      </span>
    </div>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  return message ? (
    <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{message}</p>
  ) : null;
}

export function MetaBusinessCard() {
  const [account, setAccount] = useState<WhatsAppAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    const result = await whatsappAccountsApi.getStatus();
    setAccount(result.account);
    return result.account;
  }, []);

  useEffect(() => {
    void refresh()
      .catch((requestError) => setError(getWhatsAppApiError(requestError)))
      .finally(() => setLoading(false));
    // The callback page posts this when Meta finishes; it only triggers a status refresh.
    const onMessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === 'd10:whatsapp-connected') {
        setError(null);
        void refresh();
      } else if (event.data?.type === 'd10:whatsapp-error') {
        setError('Meta could not complete the connection. Please try again.');
      } else return;
      setStarting(false);
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
    };
  }, [refresh]);

  async function connect() {
    setStarting(true);
    setError(null);
    const popup = window.open('', 'd10-meta-whatsapp', 'popup=yes,width=720,height=760');
    if (!popup) {
      setError('Allow pop-ups for this site, then try again.');
      setStarting(false);
      return;
    }
    popupRef.current = popup;
    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const { url } = await whatsappAccountsApi.getSignupUrl(timezone);
      popup.location.replace(url);
      popup.focus();
      pollTimerRef.current = window.setInterval(() => {
        void refresh()
          .then((next) => {
            if (next?.status === 'CONNECTED' || popupRef.current?.closed) {
              if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
              setStarting(false);
            }
          })
          .catch(() => undefined);
      }, 2_500);
    } catch (requestError) {
      popup.close();
      setError(getWhatsAppApiError(requestError));
      setStarting(false);
    }
  }

  async function disconnect() {
    setStarting(true);
    setError(null);
    try {
      await whatsappAccountsApi.disconnect();
      await refresh();
    } catch (requestError) {
      setError(getWhatsAppApiError(requestError));
    } finally {
      setStarting(false);
    }
  }

  const connected = account?.status === 'CONNECTED';
  return (
    <Card>
      <CardContent className="space-y-4">
        <CardHeading
          icon={<Building2 className="size-5" aria-hidden="true" />}
          title="WhatsApp Business"
          subtitle="Official Meta WhatsApp Business Platform. Choose the business account and number in Meta's window."
          badge="Recommended"
        />
        {connected && (
          <Connected
            title={`${account.verifiedName || 'WhatsApp Business'} is connected.`}
            detail={`${account.displayPhoneNumber || 'Your number'} is ready for conversations.`}
          />
        )}
        <ErrorLine message={error} />
        <div className="flex flex-wrap gap-2">
          {!connected && (
            <Button onClick={() => void connect()} disabled={starting || loading}>
              {starting || loading ? <LoaderCircle className="animate-spin" /> : <MessageCircleMore />}
              {starting ? 'Waiting for Meta…' : loading ? 'Checking…' : 'Continue with Meta'}
            </Button>
          )}
          {connected && (
            <Button variant="outline" onClick={() => void disconnect()} disabled={starting}>
              Disconnect
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function WhatsAppWebCard() {
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const refresh = () =>
      whatsAppWebApi
        .status()
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => undefined);
    void refresh();
    const timer = window.setInterval(refresh, 2_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  async function start() {
    setStarting(true);
    setError(null);
    try {
      setStatus(await whatsAppWebApi.start());
    } catch (requestError) {
      setError(getWhatsAppApiError(requestError));
    } finally {
      setStarting(false);
    }
  }

  async function disconnect() {
    setError(null);
    try {
      await whatsAppWebApi.disconnect();
      setStatus({ status: 'disconnected', qrDataUrl: null, connectedAt: null, error: null });
    } catch (requestError) {
      setError(getWhatsAppApiError(requestError));
    }
  }

  const connected = status?.status === 'connected';
  return (
    <Card>
      <CardContent className="space-y-4">
        <CardHeading
          icon={<QrCode className="size-5" aria-hidden="true" />}
          title="WhatsApp Web"
          subtitle="Pair a number already on a phone: WhatsApp → Linked devices → scan the QR code."
        />
        {connected && (
          <Connected title="WhatsApp connected." detail="The paired number can now send and receive." />
        )}
        {status?.qrDataUrl && (
          <div className="rounded-xl bg-muted p-4 text-center">
            <img
              src={status.qrDataUrl}
              alt="WhatsApp Web pairing QR code"
              className="mx-auto size-56 rounded-lg bg-white p-2"
            />
            <p className="mt-3 text-sm font-medium">Scan in WhatsApp → Linked devices</p>
            <p className="text-xs text-muted-foreground">The code refreshes automatically.</p>
          </div>
        )}
        <ErrorLine message={error ?? (connected ? null : (status?.error ?? null))} />
        <div className="flex flex-wrap gap-2">
          {!connected && (
            <Button onClick={() => void start()} disabled={starting}>
              {starting ? <LoaderCircle className="animate-spin" /> : <QrCode />}
              {status?.qrDataUrl ? 'Refresh QR code' : 'Generate QR code'}
            </Button>
          )}
          {connected && (
            <Button variant="outline" onClick={() => void disconnect()}>
              Disconnect
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export default function WhatsAppPage() {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">WhatsApp</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Connect one or both. You can disconnect at any time.
        </p>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <MetaBusinessCard />
        <WhatsAppWebCard />
      </div>
    </div>
  );
}
