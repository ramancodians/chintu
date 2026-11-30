import { chintuLanguage, chintuLanguages, chintuLocales, type ChintuLanguage } from '../../../shared/locales';
import { openRouterModels } from '../../config/ai-models';
import type { createOpenRouterClient } from '../ai/openrouter-client';
import { synthesizeReceptionPhonePcm } from '../audio-maker/tts';
import { encodeWav } from '../audio-maker/wav';
import { callerAudioToPcm } from './reception-live-audio';

type Client = ReturnType<typeof createOpenRouterClient>;
const transcriptionSampleRate = 16_000;
const languageNames = new Intl.DisplayNames('en', { type: 'language' });

function speechLanguage(value: unknown, text: string): ChintuLanguage | undefined {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const detected =
    chintuLanguage(value) ?? chintuLanguages.find((code) => languageNames.of(code)?.toLowerCase() === name);
  if (detected && (detected !== 'en' || text.split(/\s+/).length > 2)) return detected;
  if (/[\p{Script=Kannada}]/u.test(text)) return 'kn';
  if (/[\p{Script=Tamil}]/u.test(text)) return 'ta';
  if (/[\p{Script=Telugu}]/u.test(text)) return 'te';
  if (/[\p{Script=Malayalam}]/u.test(text)) return 'ml';
  if (/[\p{Script=Gujarati}]/u.test(text)) return 'gu';
  if (/[\p{Script=Gurmukhi}]/u.test(text)) return 'pa';
  if (/[\p{Script=Oriya}]/u.test(text)) return 'or';
  if (/[ৰৱ]/u.test(text)) return 'as';
  if (/[ٹڈڑںےھ]/u.test(text)) return 'ur';
}

function samples16(pcm: Buffer): Int16Array {
  const samples = new Int16Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2);
  return samples;
}

export function createOpenRouterReceptionVoice(client: Client) {
  return {
    async transcribe(audio: Buffer, signal: AbortSignal, language?: ChintuLanguage) {
      const data = encodeWav({
        sampleRate: transcriptionSampleRate,
        samples: samples16(callerAudioToPcm(audio)),
      });
      const response = await client.post(
        'audio/transcriptions',
        {
          model: openRouterModels.receptionTranscription,
          input_audio: { data: data.toString('base64'), format: 'wav' },
          ...(language ? { language } : {}),
          temperature: 0,
        },
        { signal, timeoutMs: 10_000 },
      );
      if (!response.ok) throw new Error('OpenRouter live transcription failed');
      const result = (await response.json()) as { text?: unknown; language?: unknown };
      if (typeof result.text !== 'string') throw new Error('OpenRouter live transcription returned no text');
      const text = result.text.trim().slice(0, 2_000);
      return /[\p{L}\p{N}]/u.test(text) ? { text, language: speechLanguage(result.language, text) } : null;
    },

    async speak(text: string, signal: AbortSignal, language?: ChintuLanguage): Promise<Int16Array> {
      const pronunciation = language ?? speechLanguage(undefined, text);
      const { samples } = await synthesizeReceptionPhonePcm(
        {
          text,
          voice: openRouterModels.speech.voice,
          signal,
          style: [
            'Read naturally and warmly with a clear Indian accent.',
            pronunciation
              ? `Use ${languageNames.of(pronunciation)} pronunciation for the main text (${chintuLocales[pronunciation].locale}).`
              : 'Follow the language and script of the input.',
          ].join(' '),
        },
        { client, timeoutMs: 13_000 },
      );
      return samples;
    },
  };
}
