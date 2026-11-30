import { openRouterModels } from '../../config/ai-models';
import { createOpenRouterClient, openRouterApiKey } from '../ai/openrouter-client';
import { OUTPUT_SAMPLE_RATE, TTS_MODEL, TTS_TIMEOUT_MS } from './config';
import { durationMs, encodeWav, resample, type Pcm16 } from './wav';

export class TtsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}

export function ttsConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(openRouterApiKey(env));
}

export interface TtsResult {
  /** 8 kHz 16-bit mono WAV, ready for Plivo <Play>. */
  wav: Buffer;
  durationMs: number;
}

interface SpeechInput {
  text: string;
  voice: string;
  style?: string;
  signal?: AbortSignal;
}

interface SynthesisOptions {
  client?: ReturnType<typeof createOpenRouterClient>;
  timeoutMs?: number;
}

type SpeechRoute = { model: string; provider: string };

const maxSpeechBytes = 3_000_000;

export async function synthesizePhonePcm(
  input: SpeechInput,
  options: SynthesisOptions & { route?: SpeechRoute } = {},
): Promise<Pcm16> {
  let client = options.client;
  if (!client) {
    const apiKey = openRouterApiKey();
    if (!apiKey) throw new TtsError('Speech generation is not configured', 'not_configured');
    client = createOpenRouterClient({ apiKey });
  }

  let response: Response;
  try {
    response = await client.post(
      'audio/speech',
      {
        model: options.route?.model ?? TTS_MODEL,
        input: input.text,
        voice: input.voice,
        response_format: 'pcm',
        ...(options.route ? { provider: { only: [options.route.provider] } } : {}),
        instructions: [
          'Read only the supplied text. Preserve its language, code-switching, and proper names.',
          input.style,
        ]
          .filter(Boolean)
          .join(' '),
      },
      { signal: input.signal, timeoutMs: options.timeoutMs ?? TTS_TIMEOUT_MS },
    );
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
      throw new TtsError('Speech generation timed out', 'timeout');
    throw new TtsError('Speech generation failed', 'transport_error');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new TtsError('Speech generation failed', 'provider_http_error', response.status);
  }
  const type = response.headers.get('content-type') ?? '';
  if (!/^audio\/pcm(?:\s*;|$)/i.test(type)) {
    void response.body?.cancel().catch(() => undefined);
    throw new TtsError('Speech generation returned an invalid response', 'invalid_response');
  }
  const sampleRate = Number(type.match(/;\s*rate\s*=\s*(\d+)/i)?.[1] ?? openRouterModels.speech.pcmSampleRate);
  const channels = Number(type.match(/;\s*channels\s*=\s*(\d+)/i)?.[1] ?? 1);
  if (sampleRate < OUTPUT_SAMPLE_RATE || sampleRate > 48_000 || channels !== 1) {
    void response.body?.cancel().catch(() => undefined);
    throw new TtsError('Speech generation returned unreadable audio', 'bad_audio');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new TtsError('Speech generation returned no audio', 'no_audio');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.length;
      if (totalBytes > maxSpeechBytes) {
        await reader.cancel().catch(() => undefined);
        throw new TtsError('Speech generation exceeded the audio limit', 'invalid_response');
      }
      chunks.push(next.value);
    }
  } catch (error) {
    if (error instanceof TtsError) throw error;
    throw new TtsError('Speech generation returned an invalid response', 'invalid_response');
  } finally {
    reader.releaseLock();
  }
  if (!totalBytes) throw new TtsError('Speech generation returned no audio', 'no_audio');
  if (totalBytes % 2 !== 0) throw new TtsError('Speech generation returned unreadable audio', 'bad_audio');
  const bytes = Buffer.concat(chunks, totalBytes);
  const samples = new Int16Array(totalBytes / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
  const pcm = resample({ sampleRate, samples }, OUTPUT_SAMPLE_RATE);
  if (!pcm.samples.length) throw new TtsError('Speech generation returned no audio', 'no_audio');
  return pcm;
}

export async function synthesize(input: SpeechInput): Promise<TtsResult> {
  const pcm = await synthesizePhonePcm(input);
  return {
    wav: encodeWav(pcm),
    durationMs: durationMs(pcm),
  };
}

export async function synthesizeReceptionPhonePcm(
  input: SpeechInput,
  options: SynthesisOptions = {},
): Promise<Pcm16> {
  try {
    return await synthesizePhonePcm(input, options);
  } catch (error) {
    if (!(error instanceof TtsError) || !error.status || ![402, 429, 502, 503, 504].includes(error.status))
      throw error;
    input.signal?.throwIfAborted();
    console.info('[chintu:tts] reception_fallback', JSON.stringify({ status: error.status }));
    return synthesizePhonePcm(input, { ...options, route: openRouterModels.receptionSpeechFallback });
  }
}

/** Ephemeral phone audio. Do not save the caller's reply as a reusable IVR clip. */
export async function synthesizeReceptionSpeech(text: string, signal: AbortSignal): Promise<Int16Array> {
  const { samples } = await synthesizeReceptionPhonePcm({
    text,
    voice: openRouterModels.speech.voice,
    style: 'A warm, conversational Indian man speaking clearly on a phone call.',
    signal,
  });
  return samples;
}
