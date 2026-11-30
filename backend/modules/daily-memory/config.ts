/** Daily Memory knobs (no env vars). The schedule is one BullMQ repeatable job for the whole platform. */
export const DAILY_MEMORY_CONFIG = {
  queueName: 'daily-memory',
  schedulerId: 'daily-memory-nightly',
  /** 03:00 every night, India time. The run summarises the previous calendar day. */
  cron: '0 3 * * *',
  timezone: 'Asia/Kolkata',
  /** The day window is the India calendar day (IST has no DST, so a fixed offset is exact). */
  dayUtcOffset: '+05:30',
  /** Businesses processed in parallel per nightly run. */
  businessConcurrency: 3,
  /** Per-business caps so one noisy business can't run up the LLM bill. */
  maxMessagesPerDay: 1_500,
  maxCallsPerDay: 300,
  maxMessageChars: 1_200,
  maxCallSummaryChars: 2_000,
  /** Transcript characters per LLM chunk; long days are split and the chunk results merged. */
  chunkChars: 24_000,
  maxChunks: 8,
  llmMaxTokens: 2_500,
  llmTimeoutMs: 60_000,
  /** Vault folder (inside the business's knowledge-base vault). */
  folder: 'memory',
  /** MEMORY.md: how many days of open items feed "What to know now", and index sizes. */
  openItemsLookbackDays: 7,
  indexDays: 30,
  indexPeople: 40,
  indexTopics: 40,
  /** Characters of MEMORY.md injected into the in-app Assistant's system prompt. */
  promptExcerptChars: 1_500,
  /** Caps on what memory_recall returns. */
  recallMaxNotes: 6,
  recallNoteChars: 6_000,
} as const;

export const memoryPaths = {
  index: `${DAILY_MEMORY_CONFIG.folder}/MEMORY.md`,
  daily: (date: string) => `${DAILY_MEMORY_CONFIG.folder}/daily/${date}.md`,
  person: (slug: string) => `${DAILY_MEMORY_CONFIG.folder}/people/${slug}.md`,
  topic: (slug: string) => `${DAILY_MEMORY_CONFIG.folder}/topics/${slug}.md`,
};
