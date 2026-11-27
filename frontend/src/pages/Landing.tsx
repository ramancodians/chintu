import { Link } from 'react-router-dom';
import { EnvBadge } from '@/components/layout/EnvBadge';
import {
  ArrowRight,
  Bot,
  CalendarCheck,
  CreditCard,
  Globe,
  LayoutGrid,
  LogIn,
  MessageSquare,
  Plug,
  Users,
} from 'lucide-react';
import { INDUSTRIES } from '@shared/industries';
import BrandMark from '@/components/BrandMark';
import GoogleSignInButton from '@/components/GoogleSignInButton';
import { useAuth } from '@/contexts/AuthContext';
import { IndustryIcon } from '@/features/business';

const steps = [
  { icon: LogIn, title: 'Sign in with Google', body: 'One click. No forms, no passwords.' },
  {
    icon: LayoutGrid,
    title: 'Pick your industry',
    body: 'Hours, services and your website are set up for you.',
  },
  {
    icon: Plug,
    title: 'Connect Claude or ChatGPT',
    body: 'Paste one URL and your assistant runs the business with you.',
  },
];

const features = [
  {
    icon: CalendarCheck,
    title: 'Bookings',
    body: 'Online booking with your hours, services and team calendars.',
  },
  { icon: Users, title: 'Customers', body: 'Every customer, visit and note in one place.' },
  {
    icon: MessageSquare,
    title: 'Messages & calls',
    body: 'Reminders, follow-ups and call history without the busywork.',
  },
  { icon: CreditCard, title: 'Payments', body: 'Record payments, send UPI links and share receipts.' },
  { icon: Globe, title: 'Website', body: 'A clean, bookable site published the moment you sign up.' },
  {
    icon: Bot,
    title: 'MCP + WebMCP',
    body: 'Remote MCP for Claude, ChatGPT and Codex — or tools right in your browser.',
  },
];

export default function Landing() {
  const { user } = useAuth();

  const cta = user ? (
    <Link
      to="/home"
      className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-6 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
    >
      Open dashboard
      <ArrowRight className="size-4" aria-hidden="true" />
    </Link>
  ) : (
    <div className="w-full max-w-xs">
      <GoogleSignInButton
        label="Login with Google"
        className="h-12 border-border text-base shadow-sm hover:bg-muted"
      />
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col bg-white text-foreground">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-5">
        <Link to="/" className="flex items-center gap-2.5">
          <BrandMark size={32} />
          <span className="text-base font-semibold tracking-tight">D10 Lite</span>
          <EnvBadge />
        </Link>
        <Link
          to={user ? '/home' : '/login'}
          className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          {user ? 'Open dashboard' : 'Sign in'}
        </Link>
      </header>

      <main className="flex flex-1 flex-col">
        <section className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 pt-20 pb-20 text-center sm:pt-28">
          <span className="rounded-full border border-border px-3 py-1 text-xs font-medium text-muted-foreground">
            For any service business
          </span>
          <h1 className="mt-6 text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Your business, run by AI.
            <span className="block text-primary">Business MCP ready in 5 minutes.</span>
          </h1>
          <p className="mt-5 max-w-xl text-base text-pretty text-muted-foreground sm:text-lg">
            Bookings, customers, payments and your website — in one place your AI assistant can use. Connect
            Claude, ChatGPT or Codex and just ask.
          </p>
          <div className="mt-9 flex w-full justify-center">{cta}</div>
        </section>

        <section className="border-t border-border bg-background">
          <div className="mx-auto w-full max-w-5xl px-6 py-16">
            <h2 className="text-center text-sm font-semibold tracking-wide text-muted-foreground uppercase">
              How it works
            </h2>
            <ol className="mt-8 grid gap-6 sm:grid-cols-3">
              {steps.map(({ icon: Icon, title, body }, i) => (
                <li key={title} className="rounded-2xl border border-border bg-white p-5">
                  <div className="flex items-center gap-3">
                    <span className="flex size-8 items-center justify-center rounded-full bg-primary text-sm font-semibold text-primary-foreground">
                      {i + 1}
                    </span>
                    <Icon className="size-5 text-primary" aria-hidden="true" />
                  </div>
                  <h3 className="mt-4 text-base font-semibold">{title}</h3>
                  <p className="mt-1.5 text-sm text-muted-foreground">{body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="mx-auto w-full max-w-5xl px-6 py-16 text-center">
          <h2 className="text-2xl font-semibold tracking-tight">Templates for your industry</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            The right words, services and hours from day one — “Patients” for a clinic, “Clients” for a salon.
          </p>
          <div className="mt-8 flex flex-wrap justify-center gap-2">
            {INDUSTRIES.map((t) => (
              <span
                key={t.id}
                title={t.description}
                className="inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm font-medium"
              >
                <IndustryIcon name={t.icon} className="size-4 text-primary" />
                {t.name}
              </span>
            ))}
          </div>
        </section>

        <section className="border-t border-border bg-background">
          <div className="mx-auto grid w-full max-w-5xl gap-10 px-6 py-16 sm:grid-cols-2 lg:grid-cols-3">
            {features.map(({ icon: Icon, title, body }) => (
              <div key={title}>
                <span className="flex size-10 items-center justify-center rounded-xl bg-white text-primary shadow-sm ring-1 ring-border">
                  <Icon className="size-5" aria-hidden="true" />
                </span>
                <h3 className="mt-4 text-base font-semibold">{title}</h3>
                <p className="mt-1.5 text-sm text-muted-foreground">{body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 py-16 text-center">
          <h2 className="text-2xl font-semibold tracking-tight">Ready in 5 minutes</h2>
          <p className="mt-2 mb-7 text-sm text-muted-foreground">
            Free to start. Sign in and follow the steps.
          </p>
          {cta}
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-6 text-xs text-muted-foreground">
          <span>© {new Date().getFullYear()} D10 Lite · Business MCP</span>
          <Link to={user ? '/home' : '/login'} className="hover:text-foreground">
            {user ? 'Dashboard' : 'Sign in'}
          </Link>
        </div>
      </footer>
    </div>
  );
}
