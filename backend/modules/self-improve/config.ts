/**
 * Self-Improving Agent configuration. Hardcoded on purpose (no env sprawl): the only env it reads is the existing
 * REDIS_URL (same as the Organiser) and OPENROUTER_API_KEY (offline: no Opus call, no edits).
 */
export const SELF_IMPROVE_CONFIG = {
  queue: 'self-improve',
  /** Nightly at 04:00 IST, one hour after the daily-memory job (03:00 IST). */
  cron: '0 4 * * *',
  timezone: 'Asia/Kolkata',
  /** Look-back window for "active" businesses and their inputs. */
  activityWindowHours: 24,
  /** Per-business runs processed at once. */
  concurrency: 2,
  /** At most this many businesses per nightly sweep (newest activity first). */
  maxBusinessesPerSweep: 50,

  // ── Opus cost caps ─────────────────────────────────────────────────────────
  /** One Opus call per business per run. The input bundle is trimmed to this many (estimated) tokens. */
  maxInputTokensPerBusiness: 30_000,
  /** max_tokens for the single Opus call (includes reasoning). */
  maxOutputTokensPerBusiness: 6_000,
  /** Worst case per business ≈ 30k × $4/M + 6k × $20/M ≈ $0.24. Sweep stops once today's (IST) spend passes this. */
  dailyBudgetUsd: 10,
  /** Manual triggers (REST / script) per business: at most one per this many hours. */
  manualCooldownHours: 6,
  /** Opus call timeout. */
  modelTimeoutMs: 180_000,

  // ── edit limits ────────────────────────────────────────────────────────────
  maxChangesPerRun: 8,
  maxBusinessDescriptionChars: 1_200,
  maxFaqChars: 2_000,
  /** A change identical to one the owner rejected or reverted within this many days is dropped. */
  rejectedMemoryDays: 90,

  // ── input limits ───────────────────────────────────────────────────────────
  maxMessages: 250,
  maxMessageChars: 600,
  maxNoteChars: 12_000,
  maxMemoryNotes: 12,
  maxFaqEntries: 40,
} as const;

/** Vault paths (per business, inside the knowledge-base vault). */
export const SELF_IMPROVE_PATHS = {
  /** Chintu's per-business skills / instructions, owned by this agent; read into the Assistant prompt. */
  skills: 'skills/SKILLS.md',
  /** The agent's own notes: what worked, what the owner reverted or rejected. Read first on every run. */
  learnings: 'self-improve/LEARNINGS.md',
  /** Written by the daily-memory module (branch feat/daily-conversation-memory). Optional. */
  memoryIndex: 'memory/MEMORY.md',
  memoryDaily: 'memory/daily/',
  // MEMORY.md is rebuilt whole by daily-memory at 03:00, so edits there would be lost; read-only here.
  memoryEditable: ['memory/people/', 'memory/topics/'],
} as const;

/** INTERNAL thread the post-run note goes to (excluded from activity so the note never triggers another run). */
export const SELF_IMPROVE_THREAD_PREFIX = 'self-improve:';

/** Agent identity on audit rows (BusinessKnowledgeRevision.actorId etc.). */
export const SELF_IMPROVE_ACTOR = 'agent:self-improve';
