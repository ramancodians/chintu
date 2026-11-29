export const chintuLocales = {
  hi: { locale: 'hi-IN', label: 'हिन्दी', direction: 'ltr' },
  kn: { locale: 'kn-IN', label: 'ಕನ್ನಡ', direction: 'ltr' },
  ta: { locale: 'ta-IN', label: 'தமிழ்', direction: 'ltr' },
  te: { locale: 'te-IN', label: 'తెలుగు', direction: 'ltr' },
  ml: { locale: 'ml-IN', label: 'മലയാളം', direction: 'ltr' },
  mr: { locale: 'mr-IN', label: 'मराठी', direction: 'ltr' },
  bn: { locale: 'bn-IN', label: 'বাংলা', direction: 'ltr' },
  gu: { locale: 'gu-IN', label: 'ગુજરાતી', direction: 'ltr' },
  pa: { locale: 'pa-IN', label: 'ਪੰਜਾਬੀ', direction: 'ltr' },
  or: { locale: 'or-IN', label: 'ଓଡ଼ିଆ', direction: 'ltr' },
  as: { locale: 'as-IN', label: 'অসমীয়া', direction: 'ltr' },
  ur: { locale: 'ur-IN', label: 'اردو', direction: 'rtl' },
  en: { locale: 'en-IN', label: 'English (India)', direction: 'ltr' },
} as const;

export type ChintuLanguage = keyof typeof chintuLocales;
export const chintuLanguages = Object.keys(chintuLocales) as ChintuLanguage[];

export function chintuLanguage(value: unknown): ChintuLanguage | undefined {
  const language = typeof value === 'string' ? value.trim().toLowerCase().split('-')[0] : undefined;
  return language && Object.hasOwn(chintuLocales, language) ? (language as ChintuLanguage) : undefined;
}
