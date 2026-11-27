import { Link, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft } from 'lucide-react';
import BrandMark from '@/components/BrandMark';
import GoogleSignInButton from '@/components/GoogleSignInButton';

const ERROR_MESSAGES: Record<string, string> = {
  google_sign_in_failed: 'Google sign-in failed. Please try again.',
};

/** Sign in. Google is the only method. */
export default function Login() {
  const [searchParams] = useSearchParams();
  const errorCode = searchParams.get('error');
  const error = errorCode ? (ERROR_MESSAGES[errorCode] ?? 'Sign-in failed. Please try again.') : null;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="mx-auto flex w-full max-w-5xl items-center px-6 py-5">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back
        </Link>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 pb-24">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-white px-8 py-10 text-center shadow-sm">
          <BrandMark size={44} className="mx-auto" />
          <h1 className="mt-6 text-2xl font-semibold tracking-tight">Sign in to D10 Lite</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Run your business with AI. Use your Google account to continue.
          </p>

          {error && (
            <div
              role="alert"
              className="mt-6 flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-left text-sm text-destructive"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div className="mt-8">
            <GoogleSignInButton />
          </div>

          <p className="mt-8 text-xs text-muted-foreground">
            New here? Signing in with Google creates your account, then you pick a template for your business.
          </p>
        </div>
      </main>
    </div>
  );
}
