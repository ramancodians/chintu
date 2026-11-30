import type { ChintuLanguage } from '../../shared/locales';

/** Reminder text references an item without copying private call content into the inbox. */
export const receptionFollowUpCopy = {
  hi: {
    title: 'कॉल के बाद का अनुस्मारक',
    openItem: 'कॉल {callId} के सारांश में कार्रवाई संख्या {number} देखें।',
  },
  kn: {
    title: 'ಕರೆ ನಂತರದ ಜ್ಞಾಪನೆ',
    openItem: 'ಕರೆ {callId} ಸಾರಾಂಶದಲ್ಲಿರುವ ಕ್ರಮ ಸಂಖ್ಯೆ {number} ನೋಡಿ.',
  },
  ta: {
    title: 'அழைப்புக்குப் பிந்தைய நினைவூட்டல்',
    openItem: 'அழைப்பு {callId} சுருக்கத்தில் நடவடிக்கை எண் {number} ஐப் பார்க்கவும்.',
  },
  te: {
    title: 'కాల్ తర్వాతి గుర్తుచూపు',
    openItem: 'కాల్ {callId} సారాంశంలో చర్య సంఖ్య {number} చూడండి.',
  },
  ml: {
    title: 'കോളിന് ശേഷമുള്ള ഓർമ്മപ്പെടുത്തൽ',
    openItem: 'കോൾ {callId} സംഗ്രഹത്തിലെ നടപടി നമ്പർ {number} കാണുക.',
  },
  mr: {
    title: 'कॉलनंतरची आठवण',
    openItem: 'कॉल {callId} च्या सारांशात कृती क्रमांक {number} पाहा.',
  },
  bn: {
    title: 'কলের পরের কাজের অনুস্মারক',
    openItem: 'কল {callId} এর সারাংশে করণীয় নম্বর {number} দেখুন।',
  },
  gu: {
    title: 'કૉલ પછીના કામની યાદ',
    openItem: 'કૉલ {callId} ના સારાંશમાં કાર્યવાહી નંબર {number} જુઓ.',
  },
  pa: {
    title: 'ਕਾਲ ਤੋਂ ਬਾਅਦ ਦੀ ਯਾਦ',
    openItem: 'ਕਾਲ {callId} ਦੇ ਸਾਰ ਵਿੱਚ ਕਾਰਵਾਈ ਨੰਬਰ {number} ਵੇਖੋ।',
  },
  or: {
    title: 'କଲ୍ ପରବର୍ତ୍ତୀ ସ୍ମରଣ',
    openItem: 'କଲ୍ {callId} ସାରାଂଶରେ କାର୍ଯ୍ୟ ସଂଖ୍ୟା {number} ଦେଖନ୍ତୁ।',
  },
  as: {
    title: 'ফোনৰ পিছৰ সোঁৱৰণী',
    openItem: 'ফোন {callId}ৰ সাৰাংশত কৰিবলগীয়া কাম নম্বৰ {number} চাওক।',
  },
  ur: {
    title: 'کال کے بعد کی یاد دہانی',
    openItem: 'کال {callId} کے خلاصے میں کام نمبر {number} دیکھیں۔',
  },
  en: {
    title: 'Call follow-up',
    openItem: 'Review follow-up {number} in the summary for call {callId}.',
  },
} as const satisfies Record<ChintuLanguage, { title: string; openItem: string }>;
