/**
 * Silence Killer: one controller per call session. Voice pipelines report events; the controller fills the processing
 * gap (caller stopped talking → reply audio ready) with pre-generated Hinglish fillers, and cuts them cleanly.
 *
 *   onCallerTurnEnd      caller finished (end-of-speech / STT final) → gap starts, first filler after ~800 ms
 *   onToolCallStart(n)   a tool started → next filler is contextual ("Calendar check kar raha hoon…")
 *   onReplyAudioReady    real reply audio is about to play → gap ends; cut the filler unless it ends within 400 ms
 *   onCallerSpeechStart  barge-in → stop the filler immediately
 *   onCallEnd            log the per-call summary
 *
 * Never fills before the first reply (the opening greeting); `suppressNextGap()` protects a fixed utterance such as
 * the press-9 opt-out confirmation or the goodbye.
 */
import { categoryForTool, silenceKillerLimits, silenceKillerTimings, type FillerCategory } from './config';
import { getFillerLibrary, type FillerClip, type FillerLibrary } from './library';

const CHUNK_BYTES = 1_600; // 200 ms of 8 kHz μ-law, same chunking as the reception reply.

export type GapOutcome = 'reply' | 'barge_in' | 'cancelled' | 'timeout' | 'call_end';

export interface SilenceKillerEvent {
  event: 'filler' | 'filler_cut' | 'gap_end';
  atMs: number;
  clipId?: string;
  text?: string;
  category?: FillerCategory;
  outcome?: GapOutcome;
  gapMs?: number;
  fillers?: number;
}

export interface SilenceKillerOptions {
  callId: string;
  /** Send 8 kHz μ-law to the caller (the pipeline's own playback path, so recording stays complete). */
  play(audio: Buffer): void;
  /** Stop audio already queued at the provider (Plivo `clearAudio`). */
  clear(): void;
  provider?: string;
  library?: FillerLibrary;
  /** Return false to stay quiet (e.g. the call moved to a language the Hinglish fillers do not fit). */
  enabled?: () => boolean;
  /** Timeline hook for tests and the simulation. */
  onEvent?: (event: SilenceKillerEvent) => void;
  log?: (event: string, data: Record<string, unknown>) => void;
  timings?: Partial<typeof silenceKillerTimings>;
  now?: () => number;
}

interface Gap {
  startedAt: number;
  fillers: number;
  /** Filler playback windows [start, end], for the dead-air figure. */
  played: Array<[number, number]>;
  timer?: ReturnType<typeof setTimeout>;
  giveUp: ReturnType<typeof setTimeout>;
  pendingCategory?: FillerCategory;
  playedCategories: Set<FillerCategory>;
  playedClips: Set<string>;
}

export interface SilenceKiller {
  onCallerTurnEnd(): void;
  onToolCallStart(toolName: string): void;
  onReplyAudioReady(): void;
  onCallerSpeechStart(): void;
  onCallEnd(): void;
  /** The turn produced no reply (empty transcript, failed turn): end the gap without new fillers. */
  /** End the current gap without a reply. `cut: true` also stops a filler that is still playing. */
  cancelGap(options?: { cut?: boolean }): void;
  /** The next reply is a fixed utterance (opt-out confirmation, goodbye): no filler before it. */
  suppressNextGap(): void;
  stats(): { gaps: number; fillers: number; gapMs: number[]; deadAirMs: number[] };
}

export function createSilenceKiller(options: SilenceKillerOptions): SilenceKiller {
  const timings = { ...silenceKillerTimings, ...options.timings };
  const library = options.library ?? getFillerLibrary();
  const now = options.now ?? Date.now;
  const maxFillers =
    silenceKillerLimits.providers[options.provider ?? '']?.maxFillersPerGap ??
    silenceKillerLimits.maxFillersPerGap;
  const callStart = now();
  const useCount = new Map<string, number>();
  const gapMs: number[] = [];
  const deadAirMs: number[] = [];
  let totalFillers = 0;
  let armed = false;
  let suppressed = false;
  let ended = false;
  let lastClipId: string | undefined;
  let playingUntil = 0;
  let gap: Gap | undefined;

  const emit = (event: Omit<SilenceKillerEvent, 'atMs'>) =>
    options.onEvent?.({ ...event, atMs: now() - callStart });

  function pick(category: FillerCategory, g: Gap): FillerClip | undefined {
    const stage = category === 'generic' ? (g.fillers === 0 ? 'first' : 'hold') : undefined;
    let pool = library.byCategory(category, stage);
    if (!pool.length && category === 'generic') pool = library.byCategory('generic');
    const fresh = pool.filter((c) => c.id !== lastClipId && !g.playedClips.has(c.id));
    const candidates = fresh.length ? fresh : pool.filter((c) => c.id !== lastClipId);
    if (!candidates.length) return;
    const least = Math.min(...candidates.map((c) => useCount.get(c.id) ?? 0));
    const rotation = candidates.filter((c) => (useCount.get(c.id) ?? 0) === least);
    return rotation[Math.floor(Math.random() * rotation.length)];
  }

  function schedule(g: Gap, delayMs: number) {
    clearTimeout(g.timer);
    g.timer = setTimeout(() => fire(g), Math.max(0, delayMs));
  }

  function fire(g: Gap) {
    if (gap !== g || ended || g.fillers >= maxFillers) return;
    // Paused (e.g. an IVR Agent keypad form took over the call): no more fillers in this gap.
    if (options.enabled && !options.enabled()) return;
    const t = now();
    if (t < playingUntil) return schedule(g, playingUntil - t + timings.betweenFillersMs);
    const category = g.pendingCategory ?? 'generic';
    const clip = pick(category, g) ?? (category !== 'generic' ? pick('generic', g) : undefined);
    g.pendingCategory = undefined;
    if (!clip) return;
    for (let offset = 0; offset < clip.audio.length; offset += CHUNK_BYTES)
      options.play(clip.audio.subarray(offset, offset + CHUNK_BYTES));
    g.fillers++;
    g.played.push([t, t + clip.durationMs]);
    totalFillers++;
    g.playedClips.add(clip.id);
    if (clip.category !== 'generic') g.playedCategories.add(clip.category);
    useCount.set(clip.id, (useCount.get(clip.id) ?? 0) + 1);
    lastClipId = clip.id;
    playingUntil = t + clip.durationMs;
    emit({ event: 'filler', clipId: clip.id, text: clip.text, category: clip.category });
    if (g.fillers < maxFillers)
      schedule(g, Math.max(timings.repeatAfterMs, clip.durationMs + timings.betweenFillersMs));
  }

  function endGap(outcome: GapOutcome, cut: boolean) {
    const g = gap;
    if (!g) return;
    gap = undefined;
    clearTimeout(g.timer);
    clearTimeout(g.giveUp);
    const t = now();
    if (cut && playingUntil > t) {
      options.clear();
      emit({ event: 'filler_cut', outcome });
    }
    if (cut) playingUntil = 0;
    const duration = t - g.startedAt;
    gapMs.push(duration);
    const covered = g.played.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(end, t) - start), 0);
    deadAirMs.push(Math.max(0, duration - covered));
    emit({ event: 'gap_end', outcome, gapMs: duration, fillers: g.fillers });
  }

  return {
    onCallerTurnEnd() {
      if (ended || !armed || gap) return;
      if (suppressed) {
        suppressed = false;
        return;
      }
      if (options.enabled && !options.enabled()) return;
      if (!library.clips.length) return;
      const g: Gap = {
        startedAt: now(),
        fillers: 0,
        played: [],
        playedCategories: new Set(),
        playedClips: new Set(),
        giveUp: setTimeout(() => endGap('timeout', false), timings.maxGapMs),
      };
      gap = g;
      schedule(g, timings.firstFillerMs);
    },
    onToolCallStart(toolName) {
      const g = gap;
      if (!g || ended) return;
      const category = categoryForTool(toolName);
      if (category === 'generic' || g.playedCategories.has(category) || g.fillers >= maxFillers) return;
      g.pendingCategory = category;
      // Before the first filler the 800 ms timer picks it up; afterwards play it as soon as the current one ends.
      if (g.fillers > 0) schedule(g, Math.max(0, playingUntil - now()) + timings.betweenFillersMs);
    },
    onReplyAudioReady() {
      armed = true;
      if (!gap) return;
      // Don't talk over the reply: a filler about to end may finish (Plivo queues the reply behind it).
      endGap('reply', playingUntil - now() > timings.tailGraceMs);
    },
    onCallerSpeechStart() {
      endGap('barge_in', true);
    },
    cancelGap(cancel) {
      endGap('cancelled', Boolean(cancel?.cut));
    },
    suppressNextGap() {
      // Mid-gap: the protected reply belongs to this gap, so just stop filling. Otherwise skip the next gap.
      if (gap) endGap('cancelled', true);
      else suppressed = true;
    },
    onCallEnd() {
      if (ended) return;
      endGap('call_end', false);
      ended = true;
      const total = gapMs.reduce((a, b) => a + b, 0);
      const dead = deadAirMs.reduce((a, b) => a + b, 0);
      (
        options.log ?? ((event, data) => console.info('[silence-killer]', JSON.stringify({ event, ...data })))
      )('call_summary', {
        callUuid: options.callId,
        provider: options.provider ?? null,
        gaps: gapMs.length,
        fillers: totalFillers,
        avgGapMs: gapMs.length ? Math.round(total / gapMs.length) : 0,
        maxGapMs: gapMs.length ? Math.max(...gapMs) : 0,
        deadAirMs: dead,
        gapMs,
      });
    },
    stats: () => ({
      gaps: gapMs.length,
      fillers: totalFillers,
      gapMs: [...gapMs],
      deadAirMs: [...deadAirMs],
    }),
  };
}
