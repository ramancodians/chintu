import { chintuLanguage, type ChintuLanguage } from '../../../shared/locales';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import type { DetailsFormStatus, createReceptionProfileStore } from './reception-profile';

export type QueueReceptionDetailsForm = (input: {
  callerNumber: string;
  callId: string;
  intakeId: string;
  language?: ChintuLanguage;
}) => Promise<DetailsFormStatus>;

type Stage = 'name' | 'confirmName' | 'location' | 'confirmLocation' | 'permission' | 'done';
type ConfirmationStage = 'confirmName' | 'confirmLocation' | 'permission';

function isConfirmation(stage: Stage): stage is ConfirmationStage {
  return stage === 'confirmName' || stage === 'confirmLocation' || stage === 'permission';
}

export interface IntakeResponse {
  action: 'provide' | 'yes' | 'no' | 'skip' | 'help' | 'unclear';
  evidence?: string;
  language?: string;
}

export type ReadIntakeResponse = (
  stage: Exclude<Stage, 'done'>,
  transcript: string,
  signal: AbortSignal,
) => Promise<IntakeResponse>;

export interface IntakeSpeech {
  en: string;
  hi: string;
  language: string;
  confirmation?: ConfirmationStage;
  confirmationValue?: string;
}

interface Options {
  callerNumber: string | null;
  callId: string;
  language?: string;
  languages: readonly string[];
  store: ReturnType<typeof createReceptionProfileStore>;
  queueDetailsForm?: QueueReceptionDetailsForm;
}

function normalized(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The caller heard a yes/no question. Require an unmistakable spoken opt-in as well as the model classification.
const WHATSAPP_AFFIRMATIONS = new Set(
  [
    'yes',
    'yes please',
    'yes send it',
    'yes please send it',
    'please send it',
    'please send the form',
    'go ahead',
    'हाँ',
    'हां',
    'हाँ जी',
    'जी हाँ',
    'जी हां',
    'हाँ भेज दीजिए',
    'हां भेज दीजिए',
    'हाँ भेज दो',
    'भेज दीजिए',
    'haan',
    'ha',
    'ji haan',
    'ಹೌದು',
    'ಹೌದು ಕಳುಹಿಸಿ',
    'ಹೌದು ದಯವಿಟ್ಟು ಕಳುಹಿಸಿ',
    'ஆம்',
    'ஆமாம்',
    'ஆம் அனுப்புங்கள்',
    'అవును',
    'అవును పంపండి',
    'അതെ',
    'അതെ അയക്കൂ',
    'हो',
    'हो पाठवा',
    'হ্যাঁ',
    'হ্যাঁ পাঠান',
    'હા',
    'હા મોકલો',
    'ਹਾਂ',
    'ਹਾਂ ਜੀ',
    'ਹਾਂ ਭੇਜੋ',
    'ହଁ',
    'ହଁ ପଠାନ୍ତୁ',
    'হয়',
    'হয় পঠিয়াওক',
    'ہاں',
    'جی ہاں',
    'ہاں بھیج دیں',
  ].map(normalized),
);

function quotedEvidence(evidence: unknown, transcript: string): string | undefined {
  if (typeof evidence !== 'string') return;
  const candidate = evidence.trim().normalize('NFC');
  const exactWords = normalized(candidate);
  if (exactWords && ` ${normalized(transcript)} `.includes(` ${exactWords} `)) return candidate;
}

function detail(evidence: string | undefined, maximum: number) {
  if (!evidence || evidence.length > maximum || !/^[\p{L}\p{M}\d .,'’-]+$/u.test(evidence)) return;
  return evidence;
}

export async function openReceptionIntake(options: Options) {
  const { callId, store, queueDetailsForm } = options;
  const callerNumber = options.callerNumber ? normalizePlivoCallerNumber(options.callerNumber) : null;
  let profile = callerNumber ? await store.get(callerNumber) : undefined;
  let stage: Stage;
  let candidate: string | undefined;
  let playedConfirmation: ConfirmationStage | undefined;
  let permissionLanguage: ChintuLanguage | undefined;
  let language = options.language ?? 'hi';

  function prompt(en: string, hi: string): IntakeSpeech {
    return { en, hi, language };
  }

  function nextStage(): Stage {
    if (!profile?.name) return 'name';
    if (!profile.location) return 'location';
    return callerNumber && queueDetailsForm && (!profile.handoff || profile.handoff.status === 'unavailable')
      ? 'permission'
      : 'done';
  }

  stage = nextStage();

  function question() {
    playedConfirmation = undefined;
    switch (stage) {
      case 'name':
        return prompt('What is your name?', 'आपका नाम क्या है?');
      case 'confirmName':
        return {
          ...prompt(`I heard ${candidate}. Is that your name?`, `मैंने ${candidate} सुना। क्या यही आपका नाम है?`),
          confirmation: stage,
          confirmationValue: candidate,
        };
      case 'location':
        return prompt('Which city or area are you calling from?', 'आप किस शहर या इलाके से फ़ोन कर रहे हैं?');
      case 'confirmLocation':
        return {
          ...prompt(
            `I heard ${candidate}. Is that where you are calling from?`,
            `मैंने ${candidate} सुना। क्या आप वहीं से फ़ोन कर रहे हैं?`,
          ),
          confirmation: stage,
          confirmationValue: candidate,
        };
      case 'permission':
        permissionLanguage = chintuLanguage(language);
        return {
          ...prompt(
            'May I send a short details form on WhatsApp to the number you are calling from? Please say yes or no.',
            'क्या मैं इसी फ़ोन नंबर पर WhatsApp से जानकारी का एक छोटा फ़ॉर्म भेज सकता हूँ? कृपया हाँ या ना कहें।',
          ),
          confirmation: stage,
        };
      case 'done':
        return prompt('How can I help?', 'मैं आपकी कैसे मदद करूँ?');
    }
  }

  function greeting(greetedByIvr = false) {
    const next = question();
    if (greetedByIvr) {
      return {
        ...next,
        en: `I’m Chintu, your AI assistant. ${next.en}`,
        hi: `मैं चिंटू हूँ, आपका एआई सहायक। ${next.hi}`,
      };
    }
    if (profile?.name) {
      return {
        ...next,
        en: `Hello, ${profile.name}. I’m Chintu, your AI assistant. Welcome back. ${next.en}`,
        hi: `नमस्ते, ${profile.name}। मैं चिंटू हूँ, आपका एआई सहायक। आपका फिर से स्वागत है। ${next.hi}`,
      };
    }
    return prompt(
      `Hello, I’m Chintu, an AI assistant. ${next.en}`,
      `नमस्ते, मैं चिंटू हूँ, आपका एआई सहायक। ${next.hi}`,
    );
  }

  async function saveDetail(field: 'name' | 'location', value: string, signal: AbortSignal) {
    if (callerNumber) {
      profile = await store.update(callerNumber, (current) => {
        signal.throwIfAborted();
        return current[field] ? current : { ...current, [field]: value };
      });
    } else {
      profile = { intakeId: '', ...profile, [field]: value };
    }
    candidate = undefined;
    stage = nextStage();
  }

  async function confirmHandoff(
    allowed: boolean,
    signal: AbortSignal,
  ): Promise<DetailsFormStatus | 'declined'> {
    if (!callerNumber || !queueDetailsForm) return 'unavailable';
    let claimed = false;
    profile = await store.update(callerNumber, (current) => {
      signal.throwIfAborted();
      if (!current.name || !current.location || (current.handoff && current.handoff.status !== 'unavailable'))
        return current;
      claimed = allowed;
      return {
        ...current,
        handoff: { status: allowed ? 'claimed' : 'declined', callId, recordedAt: new Date().toISOString() },
      };
    });
    if (!claimed)
      return profile.handoff?.status === 'claimed' ? 'unknown' : (profile.handoff?.status ?? 'unavailable');

    const intakeId = profile.intakeId;
    const outcome = await queueDetailsForm({
      callerNumber,
      callId,
      intakeId,
      ...(permissionLanguage && { language: permissionLanguage }),
    }).catch(() => 'unknown' as const);
    await store.update(callerNumber, (current) => {
      const handoff = current.handoff;
      return handoff?.status === 'claimed' && handoff.callId === callId
        ? { ...current, handoff: { ...handoff, status: outcome } }
        : current;
    });
    return outcome;
  }

  return {
    greeting,
    active: () => stage !== 'done',
    language: () => language,
    onConfirmationPlayed(confirmation: ConfirmationStage) {
      if (stage === confirmation) playedConfirmation = confirmation;
    },
    async respond(
      transcript: string,
      read: ReadIntakeResponse,
      signal: AbortSignal,
    ): Promise<IntakeSpeech | null> {
      if (stage === 'done') return null;
      if (isConfirmation(stage) && playedConfirmation !== stage) return question();
      const result = await read(stage, transcript, signal);
      signal.throwIfAborted();
      if (result.language && options.languages.includes(result.language)) language = result.language;
      const evidence = quotedEvidence(result.evidence, transcript);

      if (result.action === 'help' && evidence) {
        stage = 'done';
        return null;
      }
      if (result.action === 'skip' && evidence && stage !== 'permission') {
        stage = 'done';
        return question();
      }
      if (stage === 'name' || stage === 'location') {
        if (result.action === 'provide') {
          candidate = detail(evidence, stage === 'name' ? 80 : 120);
          if (candidate) stage = stage === 'name' ? 'confirmName' : 'confirmLocation';
        }
        return question();
      }
      if (stage === 'confirmName' || stage === 'confirmLocation') {
        const field = stage === 'confirmName' ? 'name' : 'location';
        if (result.action === 'yes' && evidence && candidate) {
          await saveDetail(field, candidate, signal);
          if (field === 'location' && callerNumber && nextStage() === 'done') {
            return prompt(
              'I’ve saved your signup details. How can I help?',
              'मैंने आपकी साइन-अप जानकारी सहेज ली है। मैं आपकी कैसे मदद करूँ?',
            );
          }
        } else if (result.action === 'no' && evidence) {
          candidate = undefined;
          stage = field;
        }
        return question();
      }
      const spoken = normalized(transcript);
      const agrees =
        result.action === 'yes' &&
        evidence &&
        normalized(evidence) === spoken &&
        WHATSAPP_AFFIRMATIONS.has(spoken);
      const refuses = (result.action === 'no' || result.action === 'skip') && evidence;
      if (agrees || refuses) {
        stage = 'done';
        const outcome = await confirmHandoff(Boolean(agrees), signal);
        switch (outcome) {
          case 'sent':
            return prompt(
              'I sent the form on WhatsApp. How can I help?',
              'मैंने फ़ॉर्म WhatsApp पर भेज दिया है। मैं आपकी कैसे मदद करूँ?',
            );
          case 'queued':
            return prompt(
              'I’ve requested the WhatsApp form. How can I help?',
              'मैंने WhatsApp फ़ॉर्म भेजने का अनुरोध कर दिया है। मैं आपकी कैसे मदद करूँ?',
            );
          case 'unavailable':
            return prompt(
              'I couldn’t send the form right now. How can I help?',
              'मैं अभी फ़ॉर्म नहीं भेज सका। मैं आपकी कैसे मदद करूँ?',
            );
          case 'unknown':
            return prompt(
              'I couldn’t confirm that the WhatsApp form was sent. How can I help?',
              'मैं पुष्टि नहीं कर सका कि WhatsApp फ़ॉर्म भेजा गया है। मैं आपकी कैसे मदद करूँ?',
            );
          case 'declined':
            return question();
        }
      }
      return question();
    },
  };
}
