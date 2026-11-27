import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { WebMcpStatus } from '@/features/webmcp';
import { LogOut, Sparkles } from 'lucide-react';
import { useBusiness } from '@/features/business';
import { EnvBadge } from './EnvBadge';
import { BusinessPhoneBadge } from './BusinessPhoneBadge';
import { useAuth } from '@/contexts/AuthContext';
import type { AuthUser } from '@/api/auth';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export function displayName(user: AuthUser): string {
  const full = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  return full || user.name?.trim() || user.email;
}

function initials(user: AuthUser): string {
  const name = displayName(user);
  const parts = name.includes('@') ? [name] : name.split(/\s+/);
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function UserMenu() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  if (!user) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex items-center gap-2 rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        aria-label="Account menu"
      >
        <Avatar>
          {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" referrerPolicy="no-referrer" />}
          <AvatarFallback>{initials(user)}</AvatarFallback>
        </Avatar>
        <span className="hidden max-w-48 truncate text-sm text-muted-foreground sm:inline">{user.email}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <div className="truncate text-sm font-medium text-foreground">{displayName(user)}</div>
            <div className="truncate text-xs font-normal">{user.email}</div>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => {
            logout();
            navigate('/login', { replace: true });
          }}
        >
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Generic nav; module-gated items hide when the business's template switches the module off. */
function useNav() {
  const { modules } = useBusiness();
  return [
    { to: '/home', label: 'Home' },
    modules.includes('payments') && { to: '/payments', label: 'Payments' },
    modules.includes('website') && { to: '/website', label: 'Website' },
    modules.includes('messages') && { to: '/whatsapp', label: 'WhatsApp' },
    { to: '/assistant-tools', label: 'Assistant' },
    { to: '/connections', label: 'AI connections' },
  ].filter((item): item is { to: string; label: string } => !!item);
}

export default function AppLayout() {
  const { profile, labels, setupComplete } = useBusiness();
  const nav = useNav();
  const businessName = profile?.business?.name;
  return (
    <div className="flex min-h-svh flex-col bg-background text-foreground">
      <header className="border-b bg-card">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center gap-3 px-4">
          <Link to="/home" className="flex items-center gap-2 font-semibold">
            <img src="/logo.png" alt="" className="size-7" />
            <span>D10 Lite</span>
          </Link>
          <EnvBadge />
          {businessName && (
            <span
              className="hidden max-w-40 truncate border-l border-border pl-3 text-sm text-muted-foreground md:inline"
              title={`${labels.business}: ${businessName}`}
            >
              {businessName}
            </span>
          )}
          <nav className="ml-3 flex items-center gap-1 overflow-x-auto text-sm">
            {nav.map(({ to, label }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) =>
                  `rounded-md px-3 py-1.5 font-medium transition-colors ${
                    isActive ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'
                  }`
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            {profile && !setupComplete && (
              <Link
                to="/onboarding"
                className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary transition-colors hover:bg-primary/15"
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                Setup
              </Link>
            )}
            <BusinessPhoneBadge />
            <WebMcpStatus />
            <UserMenu />
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8">
        <Outlet />
      </main>
    </div>
  );
}
