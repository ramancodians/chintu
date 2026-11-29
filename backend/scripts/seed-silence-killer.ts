/**
 * Generates the Silence Killer filler library (Gemini TTS via OpenRouter, the reception line's Charon voice) into
 * backend/modules/silence-killer/clips/. Clips are content-addressed, so existing WAVs are reused for free and only
 * new or changed lines cost a TTS call. Commit the result: the clips ship with the image.
 *
 *   ~/.bun/bin/bun --env-file=backend/.env backend/scripts/seed-silence-killer.ts [--dry-run] [--prune]
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TTS_MODEL } from '../modules/audio-maker/config';
import { synthesize, ttsConfigured } from '../modules/audio-maker/tts';
import { FILLER_LIBRARY_DIR, fillerStyle, fillerVoice } from '../modules/silence-killer/config';
import { MANIFEST_FILE, plannedFillers, type FillerManifestEntry } from '../modules/silence-killer/library';
import { durationMs, parseWav } from '../modules/audio-maker/wav';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, prune: { type: 'boolean' } } });
const planned = plannedFillers();
await mkdir(FILLER_LIBRARY_DIR, { recursive: true });

const manifest: FillerManifestEntry[] = [];
let created = 0;
let reused = 0;
for (const line of planned) {
  const file = path.join(FILLER_LIBRARY_DIR, `${line.id}.wav`);
  const base = { ...line, voice: fillerVoice, style: fillerStyle, model: TTS_MODEL };
  if (existsSync(file)) {
    reused++;
    manifest.push({ ...base, durationMs: durationMs(parseWav(readFileSync(file))) });
    continue;
  }
  if (values['dry-run']) {
    console.log(`would generate ${line.category}/${line.stage}: ${line.text}`);
    continue;
  }
  if (!ttsConfigured()) throw new Error('OPENROUTER_API_KEY is not set; use --dry-run to list the lines.');
  const clip = await synthesize({ text: line.text, voice: fillerVoice, style: fillerStyle });
  await writeFile(file, clip.wav);
  manifest.push({ ...base, durationMs: clip.durationMs });
  created++;
  console.log(`generated ${line.id} ${line.category}/${line.stage} ${clip.durationMs}ms  ${line.text}`);
}

if (!values['dry-run']) {
  await writeFile(path.join(FILLER_LIBRARY_DIR, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');
  if (values.prune) {
    const keep = new Set(planned.map((p) => `${p.id}.wav`));
    for (const name of await readdir(FILLER_LIBRARY_DIR))
      if (name.endsWith('.wav') && !keep.has(name)) await rm(path.join(FILLER_LIBRARY_DIR, name));
  }
}
console.log(JSON.stringify({ planned: planned.length, created, reused, dir: FILLER_LIBRARY_DIR }));
