/**
 * Small shared cache: an in-process LRU in front of Redis (the same REDIS_URL / ioredis the Organiser uses).
 *
 * - getJson / setJson / getOrSet with a TTL in seconds; del() to invalidate.
 * - The in-process layer answers hot keys with no network hop (capped at CACHE_CONFIG.memoryTtlCapSeconds so
 *   other processes' invalidations are seen quickly).
 * - Fails open: if Redis is down, slow or misconfigured, every call falls through to the loader. Nothing here
 *   ever throws into the caller (the call path must not break on a cache).
 * - Disabled under `bun test` (NODE_ENV=test) so tests always see their own fakes.
 * No env vars of its own: TTLs live in CACHE_TTL, tuning in CACHE_CONFIG.
 */
import IORedis from 'ioredis';

export const CACHE_CONFIG = {
  prefix: 'chintu:cache:',
  memoryMaxEntries: 500,
  /** Longest an entry lives in process memory, whatever its Redis TTL. */
  memoryTtlCapSeconds: 60,
  /** A Redis read/write slower than this is treated as a miss. */
  redisTimeoutMs: 150,
  connectTimeoutMs: 1_000,
  /** Values larger than this stay in memory only. */
  maxRedisValueBytes: 256 * 1024,
} as const;

/** Every cached key family and its TTL (seconds). */
export const CACHE_TTL = {
  /** `call:number:<E.164>` → { businessId, status } | null (IVR answer webhook). */
  callNumberRoute: 300,
  /** `call:business-exists:<businessId>` → boolean (IVR digits webhook). */
  businessExists: 600,
  /** `call:live-ivr:<businessId>` → live IVR menu with clip URLs | null. */
  liveIvr: 600,
  /** `call:opening-audio:<sha256(language, text)>` → base64 PCM of the returning-caller greeting. */
  openingGreetingAudio: 86_400,
} as const;

export const cacheKeys = {
  callNumberRoute: (phoneNumber: string) => `call:number:${phoneNumber}`,
  businessExists: (businessId: string) => `call:business-exists:${businessId}`,
  liveIvr: (businessId: string) => `call:live-ivr:${businessId}`,
  openingGreetingAudio: (hash: string) => `call:opening-audio:${hash}`,
};

const disabled = process.env.NODE_ENV === 'test';
const memory = new Map<string, { value: unknown; expires: number }>();
const inflight = new Map<string, Promise<unknown>>();
let redis: IORedis | null | undefined;
let lastError = 0;

function client(): IORedis | null {
  if (redis !== undefined) return redis;
  try {
    redis = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: CACHE_CONFIG.connectTimeoutMs,
      retryStrategy: (attempt) => Math.min(attempt * 1_000, 30_000),
    });
    redis.on('error', (error: Error) => {
      if (Date.now() - lastError > 60_000) console.warn('[cache] redis unavailable, using memory only', error.message);
      lastError = Date.now();
    });
  } catch {
    redis = null;
  }
  return redis;
}

function ready(): IORedis | null {
  const c = client();
  return c && c.status === 'ready' ? c : null;
}

function withTimeout<T>(work: Promise<T>): Promise<T | undefined> {
  return Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, CACHE_CONFIG.redisTimeoutMs).unref?.()),
  ]);
}

function remember(key: string, value: unknown, ttlSeconds: number) {
  memory.delete(key);
  memory.set(key, {
    value,
    expires: Date.now() + Math.min(ttlSeconds, CACHE_CONFIG.memoryTtlCapSeconds) * 1_000,
  });
  if (memory.size > CACHE_CONFIG.memoryMaxEntries) memory.delete(memory.keys().next().value!);
}

type Hit<T> = { hit: true; value: T } | { hit: false };

async function lookup<T>(key: string): Promise<Hit<T>> {
  if (disabled) return { hit: false };
  const local = memory.get(key);
  if (local) {
    if (local.expires > Date.now()) {
      memory.delete(key);
      memory.set(key, local); // LRU: most recent last
      return { hit: true, value: local.value as T };
    }
    memory.delete(key);
  }
  const c = ready();
  if (!c) return { hit: false };
  const raw = await withTimeout(c.get(CACHE_CONFIG.prefix + key));
  if (typeof raw !== 'string') return { hit: false };
  try {
    const { v, t } = JSON.parse(raw) as { v: T; t: number };
    remember(key, v, t);
    return { hit: true, value: v };
  } catch {
    return { hit: false };
  }
}

/** Cached value or undefined. `null` is a valid cached value (e.g. "no such number"). */
export async function getJson<T>(key: string): Promise<T | undefined> {
  const found = await lookup<T>(key);
  return found.hit ? found.value : undefined;
}

export async function setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (disabled || value === undefined) return;
  remember(key, value, ttlSeconds);
  const c = ready();
  if (!c) return;
  const raw = JSON.stringify({ v: value, t: ttlSeconds });
  if (raw.length > CACHE_CONFIG.maxRedisValueBytes) return;
  await withTimeout(c.set(CACHE_CONFIG.prefix + key, raw, 'EX', ttlSeconds));
}

/** Read through: cached value, or run the loader once (concurrent callers share it) and cache its result. */
export async function getOrSet<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  if (disabled) return load();
  const found = await lookup<T>(key);
  if (found.hit) return found.value;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const work = load().then((value) => {
    void setJson(key, value, ttlSeconds);
    return value;
  });
  inflight.set(key, work);
  try {
    return await work;
  } finally {
    inflight.delete(key);
  }
}

/** Invalidate keys in this process and in Redis. Never throws. */
export async function del(...keys: string[]): Promise<void> {
  for (const key of keys) memory.delete(key);
  const c = ready();
  if (!c || !keys.length) return;
  await withTimeout(c.del(...keys.map((key) => CACHE_CONFIG.prefix + key)));
}

/** Open the Redis connection early (boot) so the first call doesn't pay for it. */
export function warmCache(): void {
  if (!disabled) client();
}
