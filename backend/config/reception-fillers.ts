import type { ChintuLanguage } from '../../shared/locales';

/**
 * "Thinking" fillers for phone calls: the voice equivalent of a loading shimmer. Chintu speaks as a man
 * (masculine first person). `first` plays when a reply is late; `still` plays if the wait drags on.
 * Editing a phrase regenerates its clip (file names carry a hash of the text). Native-speaker review
 * pending for every language except hi and en; untranslated languages fall back to Hindi.
 */
export const receptionFillers: Partial<Record<ChintuLanguage, { first: string[]; still: string[] }>> = {
  hi: {
    first: ['जी, एक सेकंड…', 'हम्म, देखता हूँ…', 'अच्छा, एक पल…', 'जी, बस देख रहा हूँ…'],
    still: ['बस एक पल और…', 'जी, लगभग हो गया…'],
  },
  en: {
    first: ['Okay, one second…', 'Hmm, let me check…', 'Right, let me think…', 'Just a moment…'],
    still: ['Almost there…', 'Just a moment more…'],
  },
  kn: { first: ['ಸರಿ, ಒಂದು ಕ್ಷಣ…', 'ಹಾಂ, ನೋಡ್ತೀನಿ…'], still: ['ಇನ್ನೊಂದು ಕ್ಷಣ…'] },
  ta: { first: ['சரி, ஒரு நிமிஷம்…', 'ம்ம், பார்க்கிறேன்…'], still: ['இன்னும் ஒரு நொடி…'] },
  te: { first: ['సరే, ఒక్క నిమిషం…', 'హ్మ్, చూస్తాను…'], still: ['ఇంకొక్క క్షణం…'] },
  mr: { first: ['हो, एक मिनिट…', 'हम्म, बघतो…'], still: ['अजून एक क्षण…'] },
  bn: { first: ['আচ্ছা, এক মিনিট…', 'হুম, দেখছি…'], still: ['আর এক মুহূর্ত…'] },
  gu: { first: ['હા, એક મિનિટ…', 'હમ્મ, જોઉં છું…'], still: ['બસ એક પળ…'] },
};

/** Silence after the caller stops before the first filler plays. VAD already adds ~0.5 s. */
export const FILLER_DELAY_MS = 700;
/** Gap after a filler ends before the "still working" filler plays. */
export const FILLER_REPEAT_GAP_MS = 1_200;
/** Most fillers in one turn; after that the caller hears the reply or nothing. */
export const MAX_FILLERS_PER_TURN = 3;
