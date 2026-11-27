import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CircleAlert } from 'lucide-react';
import { readAuthReturn } from '@/lib/auth-return';
import { readGoogleHandoff } from '@/lib/google-sign-in';
import { authApi } from '@/api/auth';
import { useAuth } from '@/contexts/AuthContext';
import BrandMark from '@/components/BrandMark';

function getAuthErrorMessage(error: unknown) {
  if (typeof error === 'object' && error !== null && 'response' in error) {
    const response = (error as { response?: { data?: { error?: unknown } } }).response;
    if (typeof response?.data?.error === 'string') return response.data.error;
  }
  if (error instanceof Error) return error.message;
  return 'Unable to finish Google sign-in.';
}

export default function AuthCallback() {
  const navigate = useNavigate();
  const { login } = useAuth();
  const called = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (called.current) return;
    called.current = true;

    async function handle() {
      // The backend redirects here with ?error= when Google sign-in failed upstream.
      const upstreamError = new URLSearchParams(window.location.search).get('error');
      if (upstreamError) {
        try {
          readGoogleHandoff();
        } catch {
          /* Clears the stored verifier and strips the query string. */
        }
        navigate(`/login?error=${encodeURIComponent(upstreamError)}`, { replace: true });
        return;
      }

      try {
        const handoff = readGoogleHandoff();
        const result = await authApi.loginWithGoogle(handoff);
        login(result.token, result.user);
        navigate(readAuthReturn() ?? '/home', { replace: true });
      } catch (error) {
        setError(getAuthErrorMessage(error));
      }
    }

    handle();
  }, []);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f8ff] px-4 py-8">
      <div className="flex w-full max-w-sm flex-col items-center gap-5 rounded-[1.5rem] border border-[#e4e8f1] bg-white px-6 py-10 text-center shadow-[0_8px_28px_rgba(32,42,67,0.05)]">
        <BrandMark size={56} />
        {error ? (
          <span className="flex size-11 items-center justify-center rounded-full bg-[#eef2ff] text-primary">
            <CircleAlert size={20} aria-hidden="true" />
          </span>
        ) : (
          <span className="size-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        )}
        <p className="text-sm text-[#66718a]">{error ?? 'Signing you in with Google…'}</p>
        {error && (
          <Link
            to="/login"
            className="inline-flex min-h-11 items-center justify-center rounded-xl bg-primary px-5 text-sm font-semibold text-white hover:bg-[#304bd2]"
          >
            Back to sign in
          </Link>
        )}
      </div>
    </div>
  );
}
