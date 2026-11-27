const STORAGE_KEY = 'd10:auth-return';
const MAX_AGE_MS = 20 * 60 * 1000;

/** Only same-origin app paths can be resumed; never an absolute or protocol-relative URL. */
function isSafePath(path: string): boolean {
  return (
    path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') && !path.startsWith('/login')
  );
}

export function rememberAuthReturn(path: string): boolean {
  if (!isSafePath(path) || path === '/') return false;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ path, createdAt: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

/** The remembered path (consumed on read), or null. */
export function readAuthReturn(): string | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    clearAuthReturn();
    if (!raw) return null;
    const value = JSON.parse(raw) as { path?: unknown; createdAt?: unknown };
    if (
      typeof value.path !== 'string' ||
      !isSafePath(value.path) ||
      typeof value.createdAt !== 'number' ||
      !Number.isFinite(value.createdAt) ||
      Date.now() - value.createdAt > MAX_AGE_MS ||
      value.createdAt > Date.now()
    )
      return null;
    return value.path;
  } catch {
    return null;
  }
}

export function clearAuthReturn(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* Storage may be disabled. */
  }
}
