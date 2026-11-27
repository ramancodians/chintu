import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { getFeature } from '@shared/features';
import { setupApi } from '@/features/onboarding/setupApi';
import { ArrowRight, Bot, CheckCircle2, Circle, CreditCard, Globe, Plug, Sparkles } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { displayName } from '@/components/layout/AppLayout';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  CopyField,
  IndustryIcon,
  useActiveConnections,
  useBusiness,
  useMcpUrl,
  type BusinessChecklist,
} from '@/features/business';

function greeting(): string {
  const hour = new Date().getHours();
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

function McpCard() {
  const mcpUrl = useMcpUrl();
  const { active, isLoading } = useActiveConnections();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plug className="size-4 text-primary" aria-hidden="true" />
          Business MCP
        </CardTitle>
        <CardDescription>Let Claude, ChatGPT or Codex run your business with you.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {isLoading ? null : active.length > 0 ? (
            <>
              <Badge className="bg-emerald-600">Connected</Badge>
              <span className="text-muted-foreground">
                {active
                  .map((c) => c.client.name)
                  .filter((n, i, all) => all.indexOf(n) === i)
                  .join(', ')}
              </span>
            </>
          ) : (
            <Badge variant="outline">No assistant connected yet</Badge>
          )}
        </div>
        <CopyField value={mcpUrl} label="Copy URL" />
        <div className="flex flex-wrap gap-4 text-sm font-medium">
          <Link to="/connections" className="text-primary hover:underline">
            Manage connections
          </Link>
          <Link to="/onboarding?step=5" className="text-primary hover:underline">
            How to connect
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}

function Checklist() {
  const { profile, labels } = useBusiness();
  const checklist = profile?.checklist;
  if (!checklist) return null;
  const items: { key: keyof BusinessChecklist; title: string; to: string }[] = [
    { key: 'profile', title: `${labels.business} details`, to: '/onboarding?step=1' },
    { key: 'hours', title: 'Opening hours', to: '/onboarding?step=2' },
    { key: 'services', title: `Add ${labels.services.toLowerCase()}`, to: '/onboarding?step=2' },
    { key: 'staff', title: `Add ${labels.staffPlural.toLowerCase()}`, to: '/assistant-tools' },
    { key: 'website', title: 'Publish your website', to: '/website' },
    { key: 'assistantConnected', title: 'Connect an AI assistant', to: '/onboarding?step=5' },
  ];
  const done = items.filter((i) => checklist[i.key]).length;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="size-4 text-primary" aria-hidden="true" />
          Setup checklist
        </CardTitle>
        <CardDescription>
          {done} of {items.length} done
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {items.map((item) => {
            const complete = checklist[item.key];
            return (
              <li key={item.key}>
                <Link
                  to={item.to}
                  className="group flex items-center gap-3 py-2.5 text-sm transition-colors hover:text-primary"
                >
                  {complete ? (
                    <CheckCircle2 className="size-4.5 text-emerald-600" aria-label="Done" />
                  ) : (
                    <Circle className="size-4.5 text-muted-foreground" aria-label="To do" />
                  )}
                  <span className={complete ? 'text-muted-foreground line-through' : 'font-medium'}>
                    {item.title}
                  </span>
                  <ArrowRight className="ml-auto size-4 opacity-0 transition-opacity group-hover:opacity-100" />
                </Link>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

/** Paid features whose setup step was left for later; links back into the setup sequence. */
function PendingSetup() {
  const setup = useQuery({ queryKey: ['billing', 'setup'], queryFn: setupApi.status, retry: false });
  const pending = (setup.data ?? []).filter((item) => !item.setupCompleted);
  if (!pending.length) return null;
  return (
    <Link
      to={`/onboarding?step=4&feature=${pending[0]!.id}`}
      className="flex items-center justify-between gap-3 rounded-2xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm transition-colors hover:bg-primary/10"
    >
      <span>
        <span className="font-semibold">Finish setting up </span>
        {pending.map((item) => getFeature(item.id)?.name).join(', ')}
      </span>
      <ArrowRight className="size-4 shrink-0 text-primary" aria-hidden="true" />
    </Link>
  );
}

export default function Home() {
  const { user } = useAuth();
  const { profile, industry, labels, modules } = useBusiness();
  const name = user ? user.firstName?.trim() || displayName(user) : null;
  const business = profile?.business;

  const quickLinks = [
    {
      to: '/assistant-tools',
      icon: Bot,
      title: 'Assistant',
      body: `Ask about ${labels.bookings.toLowerCase()}, ${labels.customers.toLowerCase()} and more.`,
    },
    modules.includes('payments') && {
      to: '/payments',
      icon: CreditCard,
      title: 'Payments',
      body: 'Record payments and send payment links.',
    },
    modules.includes('website') && {
      to: '/website',
      icon: Globe,
      title: 'Website',
      body: 'Edit your page, hours and booking.',
    },
    {
      to: '/connections',
      icon: Plug,
      title: 'AI connections',
      body: 'See which assistants can access your business.',
    },
  ].filter((l): l is Exclude<typeof l, false> => !!l);

  return (
    <div className="space-y-8">
      <div className="flex items-center gap-4">
        <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <IndustryIcon name={industry.icon} className="size-6" />
        </span>
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">
            {greeting()}
            {name ? `, ${name}` : ''}
          </h1>
          <p className="truncate text-sm text-muted-foreground">
            {business ? `${business.name} · ${industry.name}` : industry.name}
          </p>
        </div>
      </div>

      <PendingSetup />

      <div className="grid gap-6 lg:grid-cols-2">
        <McpCard />
        <Checklist />
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-muted-foreground">Quick links</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {quickLinks.map(({ to, icon: Icon, title, body }) => (
            <Link
              key={to}
              to={to}
              className="rounded-2xl border border-border bg-card p-4 transition-colors hover:border-primary/40 hover:bg-primary/5"
            >
              <Icon className="size-5 text-primary" aria-hidden="true" />
              <p className="mt-3 text-sm font-semibold">{title}</p>
              <p className="mt-1 text-xs text-muted-foreground">{body}</p>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
