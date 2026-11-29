import { chintuLanguage, chintuLanguages, chintuLocales, type ChintuLanguage } from '../shared/locales';

interface LandingCopy {
  title: string;
  language: string;
  call: string;
  contact: string;
}

const copy = {
  hi: { title: 'चिंटू', language: 'भाषा', call: 'चिंटू को कॉल करें', contact: 'चिंटू से संपर्क करें' },
  kn: { title: 'ಚಿಂಟು', language: 'ಭಾಷೆ', call: 'ಚಿಂಟುವಿಗೆ ಕರೆ ಮಾಡಿ', contact: 'ಚಿಂಟುವನ್ನು ಸಂಪರ್ಕಿಸಿ' },
  ta: { title: 'சிண்டு', language: 'மொழி', call: 'சிண்டுவை அழைக்கவும்', contact: 'சிண்டுவைத் தொடர்புகொள்ளவும்' },
  te: { title: 'చింటూ', language: 'భాష', call: 'చింటూకి కాల్ చేయండి', contact: 'చింటూని సంప్రదించండి' },
  ml: { title: 'ചിന്റു', language: 'ഭാഷ', call: 'ചിന്റുവിനെ വിളിക്കുക', contact: 'ചിന്റുവുമായി ബന്ധപ്പെടുക' },
  mr: { title: 'चिंटू', language: 'भाषा', call: 'चिंटूला कॉल करा', contact: 'चिंटूशी संपर्क साधा' },
  bn: { title: 'চিন্টু', language: 'ভাষা', call: 'চিন্টুকে ফোন করুন', contact: 'চিন্টুর সঙ্গে যোগাযোগ করুন' },
  gu: { title: 'ચિન્ટુ', language: 'ભાષા', call: 'ચિન્ટુને ફોન કરો', contact: 'ચિન્ટુનો સંપર્ક કરો' },
  pa: { title: 'ਚਿੰਟੂ', language: 'ਭਾਸ਼ਾ', call: 'ਚਿੰਟੂ ਨੂੰ ਫ਼ੋਨ ਕਰੋ', contact: 'ਚਿੰਟੂ ਨਾਲ ਸੰਪਰਕ ਕਰੋ' },
  or: { title: 'ଚିଣ୍ଟୁ', language: 'ଭାଷା', call: 'ଚିଣ୍ଟୁଙ୍କୁ ଫୋନ୍ କରନ୍ତୁ', contact: 'ଚିଣ୍ଟୁଙ୍କ ସହ ଯୋଗାଯୋଗ କରନ୍ତୁ' },
  as: { title: 'চিন্টু', language: 'ভাষা', call: 'চিন্টুক ফোন কৰক', contact: 'চিন্টুৰ সৈতে যোগাযোগ কৰক' },
  ur: { title: 'چنٹو', language: 'زبان', call: 'چنٹو کو فون کریں', contact: 'چنٹو سے رابطہ کریں' },
  en: { title: 'Chintu', language: 'Language', call: 'Call Chintu', contact: 'Contact Chintu' },
} satisfies Record<ChintuLanguage, LandingCopy>;

const preferenceKey = 'chintu-language';
const select = document.querySelector<HTMLSelectElement>('#landing-language')!;
const picker = document.querySelector<HTMLElement>('#locale-picker')!;
const languageLabel = document.querySelector('#language-label')!;
const callLabel = document.querySelector('#call-label')!;
const contactLabel = document.querySelector('#contact-label')!;

function preferredLanguage(): ChintuLanguage {
  const fromLink = chintuLanguage(new URL(window.location.href).searchParams.get('lang'));
  if (fromLink) return fromLink;
  try {
    const saved = chintuLanguage(window.localStorage.getItem(preferenceKey));
    if (saved) return saved;
  } catch {
    // A browser may decline storage in a private or restricted context.
  }
  return navigator.languages.map(chintuLanguage).find((language) => language !== undefined) ?? 'en';
}

function renderLanguage(language: ChintuLanguage) {
  const { locale, direction } = chintuLocales[language];
  document.documentElement.lang = locale;
  document.documentElement.dir = direction;
  document.title = copy[language].title;
  languageLabel.textContent = copy[language].language;
  callLabel.textContent = copy[language].call;
  contactLabel.textContent = copy[language].contact;
  select.value = language;
}

for (const language of chintuLanguages) {
  const { label, locale, direction } = chintuLocales[language];
  const option = new Option(label, language);
  option.lang = locale;
  option.dir = direction;
  select.add(option);
}

select.addEventListener('change', () => {
  const language = chintuLanguage(select.value);
  if (!language) return;
  renderLanguage(language);
  const current = new URL(window.location.href);
  current.searchParams.set('lang', language);
  window.history.replaceState(window.history.state, '', current);
  try {
    window.localStorage.setItem(preferenceKey, language);
  } catch {
    // Rendering and the language link still work without storage.
  }
});

renderLanguage(preferredLanguage());
picker.hidden = false;
