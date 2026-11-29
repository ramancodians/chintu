/**
 * Drives the Silence Killer controller with fake call events (real timers, real filler library) and prints the
 * timeline. No phone call, no TTS.
 *
 *   ~/.bun/bin/bun backend/scripts/simulate-silence-killer.ts
 */
import { createSilenceKiller, getFillerLibrary } from '../modules/silence-killer';

const library = getFillerLibrary();
if (!library.clips.length)
  throw new Error('No filler clips. Run backend/scripts/seed-silence-killer.ts first.');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function scenario(
  name: string,
  steps: (k: ReturnType<typeof createSilenceKiller>, mark: () => void) => Promise<void>,
) {
  console.log(`\n=== ${name} ===`);
  let t0 = Date.now();
  const at = () => `${String(((Date.now() - t0) / 1000).toFixed(2)).padStart(6)}s`;
  let bytes = 0;
  const killer = createSilenceKiller({
    callId: 'simulated-call',
    provider: 'gemini-flash-lite',
    play: (audio) => {
      bytes += audio.length;
    },
    clear: () => console.log(`${at()}  [plivo] clearAudio (filler cut)`),
    onEvent: (e) => {
      if (e.event === 'filler')
        console.log(`${at()}  FILLER (${e.category}) "${e.text}" ${Math.round(bytes / 8)}ms queued`);
      else if (e.event === 'gap_end')
        console.log(`${at()}  gap end: ${e.outcome}, ${e.gapMs}ms, ${e.fillers} filler(s)`);
      bytes = 0;
    },
    log: (event, data) => console.log(`${at()}  [log] ${event} ${JSON.stringify(data)}`),
  });
  killer.onReplyAudioReady(); // the opening greeting arms the controller (never a filler before it)
  await steps(killer, () => {
    t0 = Date.now();
  });
  killer.onCallEnd();
}

const say = (label: string) => console.log(`${' '.repeat(9)}-> ${label}`);

await scenario('Turn end -> search_web tool -> reply at 3.5 s', async (k, mark) => {
  mark();
  say('caller turn end');
  k.onCallerTurnEnd();
  await wait(1_200);
  say('tool call start: search_web');
  k.onToolCallStart('search_web');
  await wait(2_300);
  say('reply audio ready');
  k.onReplyAudioReady();
});

await scenario('Barge-in stops the filler', async (k, mark) => {
  mark();
  say('caller turn end');
  k.onCallerTurnEnd();
  await wait(1_300);
  say('caller starts speaking (barge-in)');
  k.onCallerSpeechStart();
  await wait(500);
});

await scenario('Slow booking lookup (7 s) -> max 3 fillers, no repeats', async (k, mark) => {
  mark();
  say('caller turn end');
  k.onCallerTurnEnd();
  await wait(400);
  say('tool call start: check_availability');
  k.onToolCallStart('check_availability');
  await wait(6_600);
  say('reply audio ready');
  k.onReplyAudioReady();
});
