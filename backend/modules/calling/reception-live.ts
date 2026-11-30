import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import { GoogleGenAI, Modality, Type, type LiveConnectParameters, type Session } from '@google/genai';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  chintuLanguage as languageCode,
  chintuLanguages as LANGUAGES,
  type ChintuLanguage as Language,
} from '../../../shared/locales';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import { createOpenRouterClient, openRouterApiKey } from '../ai/openrouter-client';
import { withBusinessRecordingConsent } from '../business-agents/post-call-consent';
import type { BusinessReceptionCallSession } from '../business-agents/post-call-media';
import type { BusinessReceptionRoute } from '../business-agents/reception-route';
import type { BusinessAgentUseFence } from '../business-agents/runtime-demand';
import {
  ASK_KEYPAD_DESCRIPTION,
  ASK_KEYPAD_PARAMETERS,
  bindCallKeypad,
  createClipAudio,
  createStreamKeypad,
  isKeypadActive,
  onKeypadActivity,
  toFormSpec,
  toToolResult,
  type KeypadAudio,
} from '../ivr-agent';
import { callAgentInstructions } from './agent-prompt';
import { getPreferredCallerLanguage, setCallerLanguage } from './caller-language';
import {
  createReceptionConversation,
  GEMINI_RECEPTION_MODEL,
  type ReceptionDialogue,
  type SpeakReceptionText,
} from './reception-conversation';
import { openReceptionIntake, type QueueReceptionDetailsForm } from './reception-intake';
import { callerAudioToPcm, createAssistantAudioEncoder, phonePcmToMuLaw } from './reception-live-audio';
import { createReceptionOpeningAudio } from './reception-opening-audio';
import { pickReceptionFiller, warmReceptionFillers } from './reception-fillers';
import { createOpenRouterReceptionVoice } from './reception-openrouter';
import { receptionProfiles } from './reception-profile';
import { createReceptionUtteranceDetector } from './reception-utterance';
import { createSilenceKiller, silenceKillerLimits } from '../silence-killer';

const STREAM_PATH = '/api/calls/ivr/reception-stream';
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MIME = 'audio/x-mulaw';
const RATE = 8_000;
const CALL_LIMIT = 8;
const CALL_SECONDS = 600;
const MAX_TRANSCRIPTIONS_PER_CALL = 80;
const TICKET_MILLISECONDS = 30_000;
const SALUTATIONS: Record<Language, string> = {
  hi: 'नमस्ते',
  kn: 'ನಮಸ್ಕಾರ',
  ta: 'வணக்கம்',
  te: 'నమస్కారం',
  ml: 'നമസ്കാരം',
  mr: 'नमस्कार',
  bn: 'নমস্কার',
  gu: 'નમસ્તે',
  pa: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ',
  or: 'ନମସ୍କାର',
  as: 'নমস্কাৰ',
  ur: 'آداب',
  en: 'Hello',
};
const GREETINGS: Record<Language, string> = {
  hi: 'नमस्ते, मैं चिंटू हूँ, आपका एआई सहायक। मैं आपकी कैसे मदद करूँ?',
  kn: 'ನಮಸ್ಕಾರ, ನಾನು ಚಿಂಟು, ನಿಮ್ಮ ಎಐ ಸಹಾಯಕ. ನಿಮಗೆ ಹೇಗೆ ಸಹಾಯ ಮಾಡಲಿ?',
  ta: 'வணக்கம், நான் சின்டு, உங்கள் ஏஐ உதவியாளர். உங்களுக்கு எப்படி உதவலாம்?',
  te: 'నమస్కారం, నేను చింటూ, మీ ఏఐ సహాయకుడిని. మీకు ఎలా సహాయం చేయగలను?',
  ml: 'നമസ്കാരം, ഞാൻ ചിന്റു, നിങ്ങളുടെ എഐ സഹായി. എങ്ങനെ സഹായിക്കാം?',
  mr: 'नमस्कार, मी चिंटू, तुमचा एआय सहाय्यक. मी तुम्हाला कशी मदत करू?',
  bn: 'নমস্কার, আমি চিন্টু, আপনার এআই সহকারী। কীভাবে সাহায্য করতে পারি?',
  gu: 'નમસ્તે, હું ચિંટુ, તમારો એઆઈ સહાયક. હું તમને કેવી રીતે મદદ કરી શકું?',
  pa: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਮੈਂ ਚਿੰਟੂ ਹਾਂ, ਤੁਹਾਡਾ ਏਆਈ ਸਹਾਇਕ। ਮੈਂ ਤੁਹਾਡੀ ਕਿਵੇਂ ਮਦਦ ਕਰਾਂ?',
  or: 'ନମସ୍କାର, ମୁଁ ଚିଣ୍ଟୁ, ଆପଣଙ୍କ ଏଆଇ ସହାୟକ। ମୁଁ କିପରି ସାହାଯ୍ୟ କରିପାରିବି?',
  as: 'নমস্কাৰ, মই চিন্টু, আপোনাৰ এআই সহায়ক। মই আপোনাক কেনেকৈ সহায় কৰিব পাৰোঁ?',
  ur: 'آداب، میں چنٹو ہوں، آپ کا اے آئی معاون۔ میں آپ کی کیسے مدد کروں؟',
  en: 'Hello, I’m Chintu, your AI assistant. How can I help?',
};

type LiveSession = Pick<Session, 'close' | 'sendRealtimeInput' | 'sendToolResponse'>;

interface Recorder {
  appendCaller(audio: Uint8Array, timestampMs?: number): void;
  appendAssistant(audio: Uint8Array): void;
  clearAssistant(): void;
  finish(): Promise<void>;
  decline(): Promise<void>;
}

interface Options {
  env?: NodeJS.ProcessEnv;
  recording?: { open(callId: string): Promise<Recorder | undefined> };
  speak?: SpeakReceptionText;
  queueDetailsForm?: QueueReceptionDetailsForm;
  intakeProfiles?: typeof receptionProfiles;
  callerLanguage?: {
    getPreferredCallerLanguage: typeof getPreferredCallerLanguage;
    setCallerLanguage: typeof setCallerLanguage;
  };
  connectGemini?: (params: LiveConnectParameters) => Promise<LiveSession>;
  businessReception?: (
    route: BusinessReceptionRoute,
    callId: string,
    use?: BusinessAgentUseFence,
    client?: ReturnType<typeof createOpenRouterClient>,
    callerNumber?: string,
  ) => Promise<ReceptionDialogue | null>;
  businessUse?: {
    activate(use: BusinessAgentUseFence): Promise<boolean>;
    release(use: BusinessAgentUseFence): Promise<unknown>;
  };
  businessPostCall?: (input: {
    route: BusinessReceptionRoute;
    use: BusinessAgentUseFence;
    callId: string;
    callerNumber?: string;
    startedAt: Date;
  }) => Promise<BusinessReceptionCallSession | undefined>;
  /** IVR Agent prompt audio (defaults to the shared content-addressed clip cache). */
  keypadAudio?: KeypadAudio;
}

interface CallTicket {
  callId: string;
  callerNumber: string | null;
  greetedByIvr: boolean;
  expires: number;
  businessRoute?: BusinessReceptionRoute;
  businessUse?: BusinessAgentUseFence;
}

type RecordingFrame =
  | { track: 'caller'; audio: Buffer; timestamp?: number }
  | { track: 'assistant'; audio: Buffer }
  | { track: 'clear' };

interface PlivoFrame {
  event?: string;
  streamId?: string;
  name?: string;
  start?: {
    callId?: string;
    streamId?: string;
    accountId?: string;
    mediaFormat?: { encoding?: string; sampleRate?: number | string };
  };
  media?: { track?: string; payload?: string; timestamp?: string | number };
  dtmf?: { digit?: string };
}


function asFrame(data: RawData): PlivoFrame | null {
  try {
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as PlivoFrame) : null;
  } catch {
    return null;
  }
}

function validatePlivoStart(start: PlivoFrame['start'], callId: string, authId: string) {
  if (!start || typeof start.callId !== 'string' || start.callId.toLowerCase() !== callId) {
    return { ok: false, field: 'call_id' } as const;
  }
  // Plivo can report its internal account number here. The signed, single-use ticket binds the call.
  const numericAccount = typeof start.accountId === 'string' && /^\d{1,20}$/.test(start.accountId);
  if (start.accountId !== authId && !numericAccount) return { ok: false, field: 'account_id' } as const;
  if (typeof start.streamId !== 'string' || !UUID.test(start.streamId)) {
    return { ok: false, field: 'stream_id' } as const;
  }
  if (start.mediaFormat?.encoding !== MIME) return { ok: false, field: 'encoding' } as const;
  if (Number(start.mediaFormat.sampleRate) !== RATE) return { ok: false, field: 'sample_rate' } as const;
  return {
    ok: true,
    streamId: start.streamId,
    accountFormat: numericAccount ? 'numeric' : 'auth_id',
  } as const;
}

export function createReceptionLive(
  publicBaseUrl: string,
  {
    env = process.env,
    recording,
    speak,
    queueDetailsForm,
    intakeProfiles = receptionProfiles,
    callerLanguage = { getPreferredCallerLanguage, setCallerLanguage },
    connectGemini,
    businessReception,
    businessUse,
    businessPostCall,
    keypadAudio,
  }: Options = {},
) {
  if (env.CHINTU_LIVE_ENABLED !== 'true') return;
  const apiKey = env.GEMINI_API_KEY?.trim();
  const routerKey = openRouterApiKey(env);
  const signingKey = env.PLIVO_AUTH_TOKEN?.trim();
  const accountId = env.PLIVO_AUTH_ID?.trim();
  const provider = env.CHINTU_LIVE_PROVIDER?.trim() || (routerKey ? 'openrouter' : 'gemini-live');
  const usesOpenRouter = provider === 'openrouter';
  const deepSeek = provider === 'deepseek-flash';
  const geminiFlashLite = provider === 'gemini-flash-lite';
  const usesTranscription = deepSeek || geminiFlashLite;
  const conversationKey = deepSeek ? env.DEEPSEEK_API_KEY?.trim() : apiKey;
  if (
    (usesOpenRouter ? !routerKey : !apiKey) ||
    !signingKey ||
    !accountId ||
    (provider !== 'gemini-live' && !usesTranscription && !usesOpenRouter) ||
    (usesTranscription && (!conversationKey || !speak)) ||
    !publicBaseUrl.startsWith('https://') ||
    !URL.canParse(publicBaseUrl)
  ) {
    console.warn('[chintu:live] unavailable_configuration');
    return;
  }

  if (usesTranscription || usesOpenRouter) void warmReceptionFillers();
  const stream = new URL(STREAM_PATH, publicBaseUrl);
  stream.protocol = 'wss:';
  const model = usesTranscription
    ? 'gemini-3.5-transcribe-live'
    : env.CHINTU_LIVE_MODEL?.trim() || 'gemini-3.8-live';
  const gateway = usesOpenRouter && routerKey ? createOpenRouterClient({ apiKey: routerKey }) : undefined;
  const routerVoice = gateway ? createOpenRouterReceptionVoice(gateway) : undefined;
  const businessGateway =
    businessReception && routerKey ? (gateway ?? createOpenRouterClient({ apiKey: routerKey })) : undefined;
  const businessVoice = businessGateway ? createOpenRouterReceptionVoice(businessGateway) : undefined;
  const openingAudio = routerVoice
    ? createReceptionOpeningAudio(publicBaseUrl, signingKey, routerVoice.speak)
    : undefined;
  const ai =
    apiKey && !usesOpenRouter
      ? new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } })
      : undefined;
  const keypadClips = keypadAudio ?? createClipAudio({ publicBaseUrl });
  const tickets = new Map<string, CallTicket>();
  const active = new Map<string, () => void>();
  const callFinalizers = new Set<Promise<unknown>>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024, perMessageDeflate: false });
  let closed = false;

  function signature(nonce: string, ticket: CallTicket): Buffer {
    const mac = createHmac('sha256', signingKey!).update(
      `chintu-reception-stream\n${ticket.callId}\n${ticket.expires}\n${nonce}`,
    );
    if (ticket.businessRoute)
      mac.update(`\nbusiness\n${JSON.stringify([ticket.businessRoute, ticket.callerNumber])}`);
    if (ticket.businessUse) mac.update(`\nuse\n${JSON.stringify(ticket.businessUse)}`);
    return mac.digest();
  }

  async function openingGreeting(callId: string, callerNumber: string): Promise<string | undefined> {
    if (!UUID.test(callId) || env.CHINTU_RECEPTION_INTAKE_ENABLED === 'false') return;
    const number = normalizePlivoCallerNumber(callerNumber);
    if (!number) return;
    // Both are local reads; run them together.
    const [profile, preferred] = await Promise.all([
      intakeProfiles.get(number),
      callerLanguage.getPreferredCallerLanguage(number).catch(() => null),
    ]);
    const name = profile?.name;
    if (!name) return;
    const language = languageCode(preferred) ?? 'hi';
    if (openingAudio) {
      const url = await openingAudio.issue(
        callId.toLowerCase(),
        `${SALUTATIONS[language]}, ${name}.`,
        language,
      );
      if (url) return `<Play>${xmlEscape(url)}</Play>`;
      return;
    }
    const english = language === 'en';
    const greeting = english ? `Hello, ${name}.` : `नमस्ते, ${name}।`;
    return `<Speak voice="Polly.Aditi" language="${english ? 'en-IN' : 'hi-IN'}">${xmlEscape(greeting)}</Speak>`;
  }

  function issueStreamUrl(
    callId: string,
    callerNumber: string,
    greetedByIvr = false,
    businessRoute?: BusinessReceptionRoute,
    use?: BusinessAgentUseFence,
  ): string | null {
    if (closed || !UUID.test(callId) || active.size >= CALL_LIMIT) return null;
    const now = Date.now();
    for (const [id, ticket] of tickets) if (ticket.expires <= now) tickets.delete(id);
    if (tickets.size >= 64) return null;
    const ticket: CallTicket = {
      callId: callId.toLowerCase(),
      callerNumber: normalizePlivoCallerNumber(callerNumber),
      greetedByIvr,
      expires: now + TICKET_MILLISECONDS,
      ...(businessRoute ? { businessRoute: { ...businessRoute } } : {}),
      ...(use ? { businessUse: { ...use } } : {}),
    };
    const nonce = randomBytes(18).toString('base64url');
    tickets.set(nonce, ticket);
    const url = new URL(stream);
    url.searchParams.set('ticket', `${nonce}.${signature(nonce, ticket).toString('base64url')}`);
    return url.toString();
  }

  function accept(ws: WebSocket, ticket: CallTicket) {
    const businessRoute = ticket.businessRoute;
    const use = ticket.businessUse;
    const voice = businessRoute ? businessVoice : routerVoice;
    let businessUseActive = false;
    let session: LiveSession | undefined;
    let conversation: ReturnType<typeof createReceptionConversation> | undefined;
    let initialLanguage: Language | undefined;
    let transcriptionLanguage: Language | undefined;
    let streamId: string | undefined;
    let recorder: Recorder | undefined;
    let businessCallPending: Promise<BusinessReceptionCallSession | undefined> | undefined;
    let businessCall: BusinessReceptionCallSession | undefined;
    let businessDialogue: ReceptionDialogue | undefined;
    let businessRecordingConsent: ReturnType<typeof withBusinessRecordingConsent> | undefined;
    let recordingStarting = false;
    let declined = false;
    let setupComplete = false;
    let speaking = false;
    let ended = false;
    let inputFrames = 0;
    let outputFrames = 0;
    let inputRemainder: Buffer | undefined;
    let detector: ReturnType<typeof createReceptionUtteranceDetector> | undefined;
    let vad: ReturnType<typeof createReceptionUtteranceDetector> | undefined;
    let transcription: AbortController | undefined;
    let transcriptionCount = 0;
    let transcriptionErrors = 0;
    const startedAt = Date.now();
    const encoder = createAssistantAudioEncoder();
    const queued: Buffer[] = [];
    const earlyRecording: RecordingFrame[] = [];
    // Fills the gap between the caller's turn and the reply with pre-generated Hinglish fillers.
    const silence = createSilenceKiller({
      callId: ticket.callId,
      provider,
      play: playAudio,
      clear: clearAudio,
      // Quiet while an IVR Agent keypad form is prompting or waiting (checked at gap start and before each filler).
      enabled: () =>
        !isKeypadActive(ticket.callId) &&
        (!transcriptionLanguage || silenceKillerLimits.languages.includes(transcriptionLanguage)),
    });
    // A keypad prompt starting mid-gap cuts the current filler so it never talks over the form.
    const callKey = ticket.callId.toLowerCase();
    const unbindKeypadActivity = onKeypadActivity((event) => {
      if (event.callId === callKey && event.active && event.phase === 'prompting') silence.cancelGap({ cut: true });
    });
    const send = (message: object) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 512 * 1024) finish('plivo_backpressure');
      else ws.send(JSON.stringify(message));
    };
    const log = (event: string, extra: Record<string, string | number> = {}) =>
      console.info('[chintu:live]', JSON.stringify({ callUuid: ticket.callId, event, ...extra }));
    // IVR Agent: keypad forms play over this stream and take the call's dtmf frames while active.
    const keypad = createStreamKeypad({
      callId: ticket.callId,
      io: {
        async play(segments, signal) {
          const parts = await Promise.all(segments.map((segment) => keypadClips.pcm(segment, signal)));
          signal.throwIfAborted();
          let bytes = 0;
          for (const part of parts) {
            const audio = phonePcmToMuLaw(part);
            bytes += audio.length;
            for (let offset = 0; offset < audio.length; offset += 1_600)
              playAudio(audio.subarray(offset, offset + 1_600));
          }
          return bytes / 8;
        },
        stop: () => clearAudio(),
      },
    });
    const unbindKeypad = bindCallKeypad(ticket.callId, keypad);

    function trackFinalizer(operation: Promise<unknown>, errorEvent: string) {
      const tracked = operation.catch(() => log(errorEvent)).finally(() => callFinalizers.delete(tracked));
      callFinalizers.add(tracked);
    }

    async function releaseBusinessUse() {
      if (!businessUseActive || !use || !businessUse) return;
      businessUseActive = false;
      await businessUse.release(use);
    }

    function record(frame: RecordingFrame) {
      if (declined) return;
      if (businessCall) {
        if (frame.track === 'caller') businessCall.appendCaller(frame.audio, frame.timestamp);
        else if (frame.track === 'assistant') businessCall.appendAssistant(frame.audio);
        else businessCall.clearAssistant();
        return;
      }
      if (!recorder) {
        if (recordingStarting && earlyRecording.length < 150) earlyRecording.push(frame);
        return;
      }
      if (frame.track === 'caller') recorder.appendCaller(frame.audio, frame.timestamp);
      else if (frame.track === 'assistant') recorder.appendAssistant(frame.audio);
      else recorder.clearAssistant();
    }

    function finish(reason: string, details: Record<string, string | number> = {}) {
      if (ended) return;
      ended = true;
      clearTimeout(startTimeout);
      clearTimeout(callTimeout);
      active.delete(ticket.callId);
      keypad.close();
      unbindKeypad();
      unbindKeypadActivity();
      silence.onCallEnd();
      if (recorder) trackFinalizer(recorder.finish(), 'recording_finish_failed');
      const callEnd =
        reason === 'plivo_closed' || reason === 'plivo_stopped'
          ? 'remote'
          : reason === 'call_timeout' || reason === 'start_timeout'
            ? 'timeout'
            : reason === 'server_shutdown'
              ? 'shutdown'
              : 'failed';
      if (businessCallPending)
        trackFinalizer(
          businessCallPending.then((call) => call?.finish(callEnd)).finally(releaseBusinessUse),
          'business_call_finish_failed',
        );
      else trackFinalizer(releaseBusinessUse(), 'business_use_release_failed');
      transcription?.abort();
      businessDialogue?.close?.();
      conversation?.close();
      try {
        session?.close();
      } catch {
        log('gemini_close_failed');
      }
      if (ws.readyState === WebSocket.OPEN) {
        const forceClose = setTimeout(() => ws.terminate(), 1_000);
        forceClose.unref();
        ws.once('close', () => clearTimeout(forceClose));
        ws.close();
      }
      log(reason, { ...details, inputFrames, outputFrames });
    }

    const startTimeout = setTimeout(
      () => finish('start_timeout'),
      businessRoute || usesTranscription || usesOpenRouter ? 15_000 : 8_000,
    );
    const callTimeout = setTimeout(() => finish('call_timeout'), CALL_SECONDS * 1_000);
    active.set(ticket.callId, () => {
      finish('server_shutdown');
      ws.terminate();
    });

    function beginSpeech() {
      if ((!session && !detector) || !setupComplete || speaking || ended) return;
      speaking = true;
      if (conversation) conversation.greet(GREETINGS[initialLanguage ?? 'hi'], ticket.greetedByIvr);
      else
        session?.sendRealtimeInput({
          text: ticket.greetedByIvr
            ? 'The caller has already heard a greeting. Introduce yourself and ask how you can help in the starting language.'
            : 'Start the call now. Greet the caller once in the starting language and ask how you can help.',
        });
      for (const audio of queued.splice(0)) deliverAudio(audio);
    }

    function deliverAudio(audio: Buffer) {
      if (detector) detector.push(audio);
      else {
        vad?.push(audio);
        toGemini(audio);
      }
    }

    function toGemini(audio: Buffer) {
      // Group ~20 ms Plivo frames for the selected Gemini input cadence.
      if (inputRemainder) audio = Buffer.concat([inputRemainder, audio]);
      if (audio.length < (usesTranscription ? 800 : 320)) {
        inputRemainder = audio;
        return;
      }
      inputRemainder = undefined;
      session?.sendRealtimeInput({
        audio: { mimeType: 'audio/pcm;rate=16000', data: callerAudioToPcm(audio).toString('base64') },
      });
    }

    function playAudio(audio: Buffer) {
      if (ended || !audio.length) return;
      if (++outputFrames === 1) {
        clearTimeout(startTimeout);
        log('first_assistant_audio', { latencyMs: Date.now() - startedAt });
      }
      record({ track: 'assistant', audio });
      send({
        event: 'playAudio',
        media: { contentType: MIME, sampleRate: RATE, payload: audio.toString('base64') },
      });
    }

    function clearAudio() {
      encoder.reset();
      record({ track: 'clear' });
      send({ event: 'clearAudio', streamId });
    }

    function transcribe(audio: Buffer) {
      if (!voice || ended || !conversation) return;
      if (++transcriptionCount > MAX_TRANSCRIPTIONS_PER_CALL) {
        finish('transcription_turn_limit');
        return;
      }
      const request = new AbortController();
      transcription = request;
      void voice
        .transcribe(audio, request.signal, transcriptionLanguage)
        .then((result) => {
          if (ended || request.signal.aborted) return;
          transcriptionErrors = 0;
          // Speech heard while a keypad form waits must not interrupt it.
          if (result && !keypad.active()) conversation?.onTranscript(result.text, result.language);
          else silence.cancelGap();
        })
        .catch(() => {
          if (ended || request.signal.aborted) return;
          silence.cancelGap();
          log('openrouter_transcription_failed');
          if (++transcriptionErrors >= 3) finish('openrouter_transcription_unavailable');
        })
        .finally(() => {
          if (transcription === request) transcription = undefined;
        });
    }

    function beginOpenRouterSpeech() {
      detector = createReceptionUtteranceDetector({
        onStart: () => {
          silence.onCallerSpeechStart();
          transcription?.abort();
          conversation?.interrupt();
        },
        onUtterance: (audio) => {
          silence.onCallerTurnEnd();
          transcribe(audio);
        },
      });
      setupComplete = true;
      beginSpeech();
    }

    async function connect() {
      if (businessRoute) {
        if (businessUse) {
          if (!use) return finish('business_use_unavailable');
          const activation = businessUse.activate(use).then(async (activated) => {
            if (!activated) return false;
            if (ended) {
              await businessUse.release(use);
              return false;
            }
            businessUseActive = true;
            return true;
          });
          trackFinalizer(activation, 'business_use_activation_failed');
          if (!(await activation) || ended) return finish('business_use_unavailable');
        }
        if (use && businessPostCall) {
          businessCallPending = businessPostCall({
            route: businessRoute,
            use,
            callId: ticket.callId,
            callerNumber: ticket.callerNumber ?? undefined,
            startedAt: new Date(startedAt),
          }).catch(() => {
            log('business_call_log_unavailable');
            return undefined;
          });
        }
        const dialogue = await businessReception?.(
          businessRoute,
          ticket.callId,
          use,
          businessGateway,
          ticket.callerNumber ?? undefined,
        );
        if (ended) {
          dialogue?.close?.();
          return;
        }
        businessDialogue = dialogue ?? undefined;
        if (!dialogue || !businessGateway || !businessVoice) return finish('business_reception_unavailable');
        businessCall = await businessCallPending;
        if (ended) return;
        if (businessCall) {
          businessRecordingConsent = withBusinessRecordingConsent(dialogue, businessCall);
          if (declined) {
            businessRecordingConsent.stopOffering();
            trackFinalizer(businessCall.decline(), 'business_recording_decline_failed');
          }
        }
        conversation = createReceptionConversation({
          openRouter: businessGateway,
          system: '',
          languages: LANGUAGES,
          language: 'hi',
          selectLanguage: (language) => {
            transcriptionLanguage = language;
          },
          respondToTranscript: businessRecordingConsent?.respond ?? dialogue,
          speak: businessVoice.speak,
          play: (audio) => {
            silence.onReplyAudioReady();
            playAudio(audio);
          },
          checkpoint: (name) => send({ event: 'checkpoint', streamId, name }),
          clearAudio,
          fail: () => {
            silence.cancelGap();
            finish('business_reception_turn_failed');
          },
          filler: (language, kind) =>
            !language || silenceKillerLimits.languages.includes(language) || isKeypadActive(ticket.callId)
              ? undefined
              : pickReceptionFiller(language, kind),
        });
        beginOpenRouterSpeech();
        return;
      }
      const number = ticket.callerNumber;
      const preferred = number
        ? await callerLanguage.getPreferredCallerLanguage(number).catch(() => null)
        : null;
      if (ended) return;
      initialLanguage = languageCode(preferred);
      transcriptionLanguage = initialLanguage;
      const rememberLanguage = async (value: unknown) => {
        const language = languageCode(value);
        if (!number || !language) return false;
        return callerLanguage.setCallerLanguage(number, language).then(
          () => true,
          () => false,
        );
      };
      const speakReply = routerVoice?.speak ?? speak;
      if ((usesTranscription || gateway) && speakReply) {
        const intake =
          env.CHINTU_RECEPTION_INTAKE_ENABLED !== 'false'
            ? await openReceptionIntake({
                callerNumber: number,
                callId: ticket.callId,
                language: initialLanguage,
                languages: LANGUAGES,
                store: intakeProfiles,
                queueDetailsForm,
              }).catch(() => {
                log('intake_profile_unavailable');
                return undefined;
              })
            : undefined;
        if (ended) return;
        conversation = createReceptionConversation({
          ...(gateway
            ? { openRouter: gateway }
            : { apiKey: conversationKey!, model: geminiFlashLite ? GEMINI_RECEPTION_MODEL : undefined }),
          system: callAgentInstructions(initialLanguage, { detectsLanguage: usesOpenRouter, keypad: true }),
          askKeypad: (args, signal) =>
            keypad.ask(toFormSpec(args), signal).then((result) => {
              // Keypad 9 (opt out): the agent's confirmation must not get a filler in front of it.
              if (result.reserved === 'opt_out') silence.suppressNextGap();
              return toToolResult(result);
            }),
          keypadTool: { description: ASK_KEYPAD_DESCRIPTION, parameters: ASK_KEYPAD_PARAMETERS },
          languages: LANGUAGES,
          language: initialLanguage ?? 'hi',
          preferredLanguage: gateway ? initialLanguage : undefined,
          selectLanguage: gateway
            ? (language) => {
                transcriptionLanguage = language;
              }
            : undefined,
          rememberLanguage: number ? rememberLanguage : undefined,
          intake,
          speak: speakReply,
          play: (audio) => {
            silence.onReplyAudioReady();
            playAudio(audio);
          },
          onToolCall: (name) => silence.onToolCallStart(name),
          checkpoint: (name) => send({ event: 'checkpoint', streamId, name }),
          clearAudio,
          fail: (failure) => {
            silence.cancelGap();
            log('conversation_turn_failed', { ...failure, inputFrames, outputFrames });
          },
          onReply: (kind, latencyMs) => log('conversation_reply_audio', { kind, latencyMs }),
          // Silence Killer owns hi/en/ur; these clips cover the other languages it stays quiet for.
          filler: (language, kind) =>
            !language || silenceKillerLimits.languages.includes(language) || isKeypadActive(ticket.callId)
              ? undefined
              : pickReceptionFiller(language, kind),
        });
      }
      if (gateway) {
        beginOpenRouterSpeech();
        return;
      }
      // Gemini Live finds turns itself; a local VAD only tells the Silence Killer when the caller stops or starts.
      if (!conversation)
        vad = createReceptionUtteranceDetector({
          onStart: () => silence.onCallerSpeechStart(),
          onUtterance: () => silence.onCallerTurnEnd(),
        });
      const params: LiveConnectParameters = {
        model,
        config: conversation
          ? {
              responseModalities: [Modality.TEXT],
              inputAudioTranscription: { languageCodes: [] },
              realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 600 } },
            }
          : {
              responseModalities: [Modality.AUDIO],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } } },
              systemInstruction: callAgentInstructions(initialLanguage),
              realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 600 } },
              ...(number
                ? {
                    tools: [
                      {
                        functionDeclarations: [
                          {
                            name: 'remember_language',
                            description:
                              'Save the caller’s preferred language only when they explicitly ask to remember it for future calls.',
                            parameters: {
                              type: Type.OBJECT,
                              required: ['language'],
                              properties: { language: { type: Type.STRING, enum: [...LANGUAGES] } },
                            },
                          },
                        ],
                      },
                    ],
                  }
                : {}),
            },
        callbacks: {
          onopen: () => log('gemini_connected'),
          onmessage: (message) => {
            if (ended) return;
            try {
              if (message.setupComplete) {
                setupComplete = true;
                beginSpeech();
              }
              const content = message.serverContent;
              if (conversation) {
                if (content?.interimInputTranscription?.text?.trim()) {
                  silence.onCallerSpeechStart();
                  conversation.interrupt();
                }
                if (content?.inputTranscription?.text) {
                  silence.onCallerTurnEnd();
                  conversation.onTranscript(content.inputTranscription.text);
                }
                return;
              }
              for (const call of message.toolCall?.functionCalls ?? []) {
                if (!call.id) continue;
                if (call.name) silence.onToolCallStart(call.name);
                const saved =
                  call.name === 'remember_language'
                    ? rememberLanguage(call.args?.language)
                    : Promise.resolve(false);
                void saved
                  .then((ok) => {
                    if (!ended)
                      session?.sendToolResponse({
                        functionResponses: [{ id: call.id, name: call.name, response: { saved: ok } }],
                      });
                  })
                  .catch(() => finish('gemini_tool_reply_failed'));
              }
              if (content?.interrupted) {
                silence.onCallerSpeechStart();
                clearAudio();
                return;
              }
              for (const part of content?.modelTurn?.parts ?? []) {
                const blob = part.inlineData;
                if (part.thought || !blob?.data || !blob.mimeType?.startsWith('audio/pcm')) continue;
                silence.onReplyAudioReady();
                playAudio(encoder.encode(Buffer.from(blob.data, 'base64')));
              }
            } catch {
              finish('gemini_message_failed');
            }
          },
          onerror: () => finish('gemini_error'),
          onclose: () => finish('gemini_closed'),
        },
      };
      const connected = await (connectGemini ? connectGemini(params) : ai!.live.connect(params));
      if (ended) return connected.close();
      session = connected;
      beginSpeech();
    }

    ws.on('message', (raw) => {
      const frame = asFrame(raw);
      if (ended || !frame) return;
      try {
        if (!streamId) {
          if (frame.event !== 'start') return;
          const start = validatePlivoStart(frame.start, ticket.callId, accountId!);
          if (!start.ok) {
            finish('plivo_start_rejected', { field: start.field });
            return;
          }
          streamId = start.streamId;
          log('stream_started', { accountFormat: start.accountFormat });
          if (recording && !businessRoute) {
            recordingStarting = true;
            trackFinalizer(
              recording
                .open(ticket.callId)
                .then(async (opened) => {
                  recordingStarting = false;
                  if (declined) await opened?.decline();
                  else {
                    recorder = opened;
                    for (const early of earlyRecording) record(early);
                    if (ended) await opened?.finish();
                  }
                })
                .finally(() => {
                  recordingStarting = false;
                  earlyRecording.length = 0;
                }),
              'recording_open_failed',
            );
          }
          void connect().catch(() =>
            finish(
              businessRoute
                ? 'business_reception_setup_failed'
                : usesOpenRouter
                  ? 'openrouter_setup_failed'
                  : 'gemini_connect_failed',
            ),
          );
          return;
        }
        if (frame.streamId && frame.streamId !== streamId) return;
        if (frame.event === 'stop') return finish('plivo_stopped');
        if (
          (frame.event === 'playedStream' || frame.event === 'played') &&
          frame.streamId === streamId &&
          typeof frame.name === 'string'
        ) {
          conversation?.onPlayedCheckpoint(frame.name);
          return;
        }
        // A running keypad form owns the keypad; the recording opt-out (2) only applies outside forms.
        if (frame.event === 'dtmf' && typeof frame.dtmf?.digit === 'string' && keypad.pushDigit(frame.dtmf.digit))
          return;
        if (frame.event === 'dtmf' && frame.dtmf?.digit === '2' && !declined) {
          declined = true;
          earlyRecording.length = 0;
          if (recorder) trackFinalizer(recorder.decline(), 'recording_decline_failed');
          recorder = undefined;
          if (businessCall) {
            trackFinalizer(businessCall.decline(), 'business_recording_decline_failed');
            if (businessRecordingConsent?.wantsDecision()) conversation?.onTranscript('no');
            else businessRecordingConsent?.stopOffering();
          }
        }
        if (
          frame.event === 'dtmf' &&
          frame.streamId === streamId &&
          frame.dtmf?.digit === '1' &&
          !declined &&
          businessRecordingConsent?.wantsDecision()
        )
          conversation?.onTranscript('yes');
        const payload = frame.media?.payload;
        if (
          frame.event !== 'media' ||
          frame.media?.track !== 'inbound' ||
          typeof payload !== 'string' ||
          payload.length > 4_096 ||
          !BASE64.test(payload)
        )
          return;
        const audio = Buffer.from(payload, 'base64');
        inputFrames++;
        const timestamp = Number(frame.media.timestamp);
        record({ track: 'caller', audio, timestamp: Number.isFinite(timestamp) ? timestamp : undefined });
        if (speaking && !keypad.active()) deliverAudio(audio);
        else if (queued.length < 50) queued.push(audio);
      } catch {
        finish('plivo_media_failed');
      }
    });
    ws.on('error', () => finish('plivo_socket_error'));
    ws.once('close', () => finish('plivo_closed'));
  }

  function attach(server: Server) {
    server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', publicBaseUrl);
      if (url.pathname !== STREAM_PATH) {
        if (server.listenerCount('upgrade') === 1) socket.destroy();
        return;
      }
      const query = url.searchParams.get('ticket')?.match(/^([A-Za-z\d_-]{24})\.([A-Za-z\d_-]{43})$/);
      const nonce = query?.[1];
      const ticket = nonce ? tickets.get(nonce) : undefined;
      const mac = query?.[2] ? Buffer.from(query[2], 'base64url') : Buffer.alloc(0);
      if (
        closed ||
        !ticket ||
        !nonce ||
        ticket.expires <= Date.now() ||
        active.size >= CALL_LIMIT ||
        active.has(ticket.callId) ||
        mac.length !== 32 ||
        !timingSafeEqual(mac, signature(nonce, ticket))
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      tickets.delete(nonce);
      wss.handleUpgrade(request, socket, head, (ws) => accept(ws, ticket));
    });
  }

  async function close() {
    closed = true;
    openingAudio?.close();
    tickets.clear();
    for (const finish of active.values()) finish();
    for (const client of wss.clients) client.terminate();
    wss.close();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(callFinalizers),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 3_000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }

  return {
    openingGreeting,
    getOpeningAudio: (token: string) => openingAudio?.read(token),
    issueStreamUrl,
    businessMediaAvailable: Boolean(businessVoice),
    businessStreamXml(
      route: BusinessReceptionRoute,
      callId: string,
      use?: BusinessAgentUseFence,
      callerNumber?: string | null,
    ) {
      if (
        !businessVoice ||
        (businessUse && (!use || use.businessId !== route.businessId || use.generation !== route.generation))
      )
        return undefined;
      const bound = use ? { ...route, runtimeLeaseToken: use.runtimeLeaseToken } : route;
      const url = issueStreamUrl(callId, callerNumber ?? '', false, bound, use);
      return url ? streamXml(url) : undefined;
    },
    attach,
    close,
  };
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function streamXml(url: string): string {
  return `<Stream bidirectional="true" keepCallAlive="true" audioTrack="inbound" contentType="${MIME};rate=${RATE}" streamTimeout="${CALL_SECONDS}">${xmlEscape(url)}</Stream>`;
}

export function receptionReplyXml({
  live,
  callId,
  callerNumber,
  publicBaseUrl,
  greetedByIvr,
}: {
  live?: ReturnType<typeof createReceptionLive>;
  callId: string;
  callerNumber: string;
  publicBaseUrl: string;
  greetedByIvr?: boolean;
}): string {
  const url = live?.issueStreamUrl(callId, callerNumber, greetedByIvr);
  if (url) return `${streamXml(url)}<Hangup/>`;
  const greeting = `${publicBaseUrl}/api/audio/chintu-reception/hello-hi-v1.wav`;
  return `<Play>${xmlEscape(greeting)}</Play><Hangup/>`;
}
