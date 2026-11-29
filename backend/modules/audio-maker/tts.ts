/**
 * Gemini TTS over the Interactions API (`POST /v1beta/interactions`, model gemini-3.8-flash-tts). The key goes in
 * the `x-goog-api-key` header; errors are sanitized (no provider bodies, no prompt text).
 */
import { OUTPUT_SAMPLE_RATE, TTS_ENDPOINT, TTS_MODEL, TTS_TIMEOUT_MS } from './config';
import { durationMs, encodeWav, parseWav, resample } from './wav';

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
  return Boolean(env.GEMINI_API_KEY?.trim());
}

export interface TtsResult {
  /** 8 kHz 16-bit mono WAV, ready for Plivo <Play>. */
  wav: Buffer;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
}

export async function synthesize(input: {
  text: string;
  voice: string;
  style?: string;
  signal?: AbortSignal;
  ephemeral?: boolean;
}): Promise<TtsResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new TtsError('Gemini TTS is not configured', 'not_configured');
  const timeout = AbortSignal.timeout(TTS_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetch(TTS_ENDPOINT, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: TTS_MODEL,
        ...(input.ephemeral ? { store: false } : {}),
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text: input.text,
                ...(input.style ? { annotations: [{ type: 'speech_metadata', style: input.style }] } : {}),
              },
            ],
          },
        ],
        response_format: { type: 'audio', mime_type: 'audio/wav' },
        generation_config: { speech_config: [{ voice: input.voice }] },
      }),
      signal,
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
      throw new TtsError('Speech generation timed out', 'timeout');
    throw new TtsError('Speech generation failed', 'transport_error');
  }
  if (!response.ok) throw new TtsError('Speech generation failed', 'provider_http_error', response.status);

  let data: any;
  try {
    data = await response.json();
  } catch {
    throw new TtsError('Speech generation returned an invalid response', 'invalid_response');
  }
  const audio = (Array.isArray(data?.steps) ? data.steps : [])
    .flatMap((step: any) => (Array.isArray(step?.content) ? step.content : []))
    .find((part: any) => part?.type === 'audio' && typeof part.data === 'string');
  if (!audio) throw new TtsError('Speech generation returned no audio', 'no_audio');

  let pcm;
  try {
    pcm = resample(parseWav(Buffer.from(audio.data, 'base64')), OUTPUT_SAMPLE_RATE);
  } catch {
    throw new TtsError('Speech generation returned unreadable audio', 'bad_audio');
  }
  return {
    wav: encodeWav(pcm),
    durationMs: durationMs(pcm),
    inputTokens: Number(data?.usage?.total_input_tokens) || 0,
    outputTokens: Number(data?.usage?.total_output_tokens) || 0,
  };
}

/** Ephemeral phone audio. Do not save the caller's reply as a reusable IVR clip. */
export async function synthesizeReceptionSpeech(text: string, signal: AbortSignal): Promise<Int16Array> {
  const { wav } = await synthesize({
    text,
    voice: 'Charon',
    style: 'A warm, conversational Indian man speaking clearly on a phone call.',
    signal,
    ephemeral: true,
  });
  return parseWav(wav).samples;
}
