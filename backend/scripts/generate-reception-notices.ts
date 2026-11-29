import { existsSync } from 'node:fs';
import { realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chintuLanguage, chintuLanguages, chintuLocales } from '../../shared/locales';
import { openRouterModels } from '../config/ai-models';
import { receptionCopy } from '../config/reception-copy';
import { AUDIO_ROOT } from '../modules/audio-maker/config';
import { synthesize } from '../modules/audio-maker/tts';

const usage =
  `Usage: bun backend/scripts/generate-reception-notices.ts --out <existing-review-directory> --lang <${chintuLanguages.join('|')}|all>`;

function isWithin(parent: string, location: string) {
  const relative = path.relative(parent, location);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function generate() {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, lang: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(usage);
    console.log('Generates draft OpenRouter WAVs for native-language playback review.');
    return;
  }
  const language = chintuLanguage(values.lang);
  const languages = values.lang === 'all' ? chintuLanguages : language ? [language] : [];
  if (!values.out || languages.length === 0) throw new Error(usage);
  const output = await realpath(values.out);
  if (!(await stat(output)).isDirectory()) throw new Error('Review output must be an existing directory.');
  const audioRoot = existsSync(AUDIO_ROOT) ? await realpath(AUDIO_ROOT) : path.resolve(AUDIO_ROOT);
  if (isWithin(audioRoot, output) || isWithin(AUDIO_ROOT, path.resolve(values.out))) {
    throw new Error('Choose a review directory outside the active call audio directory.');
  }

  const jobs = languages.map((locale) => ({
    locale,
    file: path.join(output, `recording-notice-${locale}-v1.wav`),
  }));
  for (const { file } of jobs) {
    if (existsSync(file)) throw new Error(`Draft already exists at ${file}`);
  }
  for (const { locale, file } of jobs) {
    const { wav } = await synthesize({
      text: receptionCopy[locale].recordingNotice,
      voice: openRouterModels.speech.voice,
      style: `Read the text exactly in ${chintuLocales[locale].locale}, calmly and clearly at a natural telephone pace.`,
    });
    await writeFile(file, wav, { flag: 'wx' });
    console.log(file);
  }
}

await generate();
