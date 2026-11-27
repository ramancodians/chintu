import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, Check, ShieldCheck } from 'lucide-react';
import BrandMark from '@/components/BrandMark';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/contexts/AuthContext';
import { clearAuthReturn, rememberAuthReturn } from '@/lib/auth-return';
import { mcpApi, mcpErrorMessage, type McpConsentRequest } from './api';

const REQUEST_ID = /^[A-Za-z0-9_-]{16,256}$/;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** `/mcp/authorize?request=...` — OAuth consent for an external AI client (port of D10 McpConsent). */
export default function ConsentPage() {
  const [params] = useSearchParams();
  const requestId = params.get('request') ?? '';
  const { user, token, isLoading, logout } = useAuth();
  const navigate = useNavigate();
  const [request, setRequest] = useState<McpConsentRequest | null>(null);
  const [businessId, setBusinessId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const returnPath = `/mcp/authorize?request=${encodeURIComponent(requestId)}`;

  useEffect(() => {
    if (isLoading) return;
    setRequest(null);
    setBusinessId('');
    setError('');
    if (!REQUEST_ID.test(requestId)) {
      setError('This connection link is invalid. Return to your AI assistant and connect again.');
      return;
    }
    if (!user || !token) {
      if (!rememberAuthReturn(returnPath)) {
        setError('Allow session storage in your browser, then try connecting again.');
        return;
      }
      navigate('/login', { replace: true });
      return;
    }
    clearAuthReturn();
    let active = true;
    mcpApi
      .consent(requestId)
      .then((value) => {
        if (!active) return;
        setRequest(value);
        // An explicit choice avoids silently connecting the wrong business.
        setBusinessId(value.businesses.length === 1 ? value.businesses[0]!.id : '');
      })
      .catch((cause: unknown) => {
        if (active)
          setError(
            mcpErrorMessage(
              cause,
              'Unable to load this connection request. Return to your AI assistant and connect again.',
            ),
          );
      });
    return () => {
      active = false;
    };
  }, [requestId, user?.id, token, isLoading, navigate, reload]);

  async function decide(decision: 'approve' | 'deny') {
    if (!request || busy || (decision === 'approve' && !businessId)) return;
    setBusy(true);
    setError('');
    try {
      const { redirectUrl } = await mcpApi.decide(requestId, {
        decision,
        consentNonce: request.consentNonce,
        ...(decision === 'approve' ? { businessId } : {}),
      });
      // Only the authenticated server response supplies the registered redirect.
      const target = new URL(redirectUrl);
      if (
        target.protocol !== 'https:' &&
        !(target.protocol === 'http:' && LOOPBACK.includes(target.hostname))
      ) {
        throw new Error('Unsupported connection return address.');
      }
      window.location.assign(target.href);
    } catch (cause) {
      setError(mcpErrorMessage(cause, 'Could not complete this request. Reload and try again.'));
      setBusy(false);
    }
  }

  function switchAccount() {
    if (!rememberAuthReturn(returnPath)) {
      setError('Allow session storage in your browser before switching accounts.');
      return;
    }
    logout();
    navigate('/login', { replace: true });
  }

  const allowed = request?.businesses.find((business) => business.id === businessId)?.scopes;
  const scopes = request?.scopes.filter((scope) => !allowed || allowed.includes(scope.name)) ?? [];

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="mx-auto flex w-full max-w-5xl items-center px-6 py-5">
        <Link to="/" className="flex items-center gap-2.5">
          <BrandMark size={32} />
          <span className="text-base font-semibold tracking-tight">D10 Lite</span>
        </Link>
      </header>

      <main className="flex flex-1 items-start justify-center px-4 pb-16 sm:items-center sm:px-6">
        <section
          aria-labelledby="consent-title"
          className="w-full max-w-lg rounded-2xl border border-border bg-white p-6 shadow-sm sm:p-8 dark:bg-card"
        >
          <span className="flex size-11 items-center justify-center rounded-xl bg-white text-primary shadow-sm ring-1 ring-border dark:bg-card">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <h1 id="consent-title" className="mt-5 text-2xl font-semibold tracking-tight">
            Connect your AI assistant
          </h1>
          {user && (
            <p className="mt-1.5 text-sm break-words text-muted-foreground">Signed in as {user.email}</p>
          )}

          {error && (
            <div
              role="alert"
              className="mt-6 flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
          {!request && !error && (
            <p role="status" className="mt-6 text-sm text-muted-foreground">
              Loading connection request…
            </p>
          )}

          {request && (
            <>
              <p className="mt-6 text-sm leading-6 break-words">
                <strong>{request.client.name}</strong> wants to access D10 Lite on your behalf. You will
                return to <span className="font-medium">{request.redirectHost}</span> afterwards.
              </p>
              <p className="mt-1 text-xs break-all text-muted-foreground">Client ID: {request.client.id}</p>

              <div className="mt-6 space-y-2">
                <Label htmlFor="mcp-business">Business</Label>
                {request.businesses.length > 1 ? (
                  <select
                    id="mcp-business"
                    value={businessId}
                    disabled={busy}
                    onChange={(event) => setBusinessId(event.target.value)}
                    className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <option value="">Choose a business</option>
                    {request.businesses.map((business) => (
                      <option key={business.id} value={business.id}>
                        {business.name} · {business.timezone}
                      </option>
                    ))}
                  </select>
                ) : request.businesses.length === 1 ? (
                  <p id="mcp-business" className="rounded-xl border border-border px-3 py-2.5 text-sm">
                    {request.businesses[0]!.name}{' '}
                    <span className="text-muted-foreground">· {request.businesses[0]!.timezone}</span>
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    This account has no business that can grant these permissions. Set up your business in D10
                    Lite, then connect again from your assistant.
                  </p>
                )}
                <p className="text-xs text-muted-foreground">One connection authorizes one business.</p>
              </div>

              <h2 className="mt-6 text-sm font-semibold">It will be able to</h2>
              <ul className="mt-2 space-y-2">
                {scopes.map((scope) => (
                  <li key={scope.name} className="flex items-start gap-2 text-sm leading-5">
                    <Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                    <span>
                      {scope.description}
                      <span className="block text-xs text-muted-foreground">{scope.name}</span>
                    </span>
                  </li>
                ))}
              </ul>

              <p className="mt-5 text-xs leading-5 text-muted-foreground">
                Your assistant and its provider can receive business data covered by these permissions. Writes
                are previewed before they happen. Only connect an assistant you trust. You can revoke access
                at any time from <span className="font-medium">AI connections</span>.
              </p>

              <div className="mt-6 flex flex-col-reverse gap-3 border-t border-border pt-5 sm:flex-row sm:justify-end">
                <Button variant="outline" disabled={busy} onClick={() => void decide('deny')}>
                  Deny
                </Button>
                <Button disabled={busy || !businessId} onClick={() => void decide('approve')}>
                  {busy ? 'Returning to your assistant…' : 'Allow access'}
                </Button>
              </div>
            </>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-4 text-sm">
            {user && (
              <button
                type="button"
                disabled={busy}
                className="text-primary underline-offset-4 hover:underline"
                onClick={switchAccount}
              >
                Use another account
              </button>
            )}
            {error && REQUEST_ID.test(requestId) && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setReload((value) => value + 1)}
              >
                Try again
              </Button>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
