import { useHealth } from '@/api/health';

/** Quiet marker on any non-production deployment (APP_ENV, read from /api/health). */
export function EnvBadge() {
  const env = useHealth().data?.env;
  if (!env || env === 'production') return null;
  return (
    <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-700">
      {env === 'staging' ? 'Staging' : 'Dev'}
    </span>
  );
}
