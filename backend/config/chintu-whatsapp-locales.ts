import type { ChintuLanguage } from '../../shared/locales';

// https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/supported-languages
export const metaTemplateLanguages = {
  en: ['en_IN', 'en', 'en_US'],
  hi: ['hi'],
  kn: ['kn'],
  ta: ['ta'],
  te: ['te'],
  ml: ['ml'],
  mr: ['mr'],
  bn: ['bn_IN', 'bn'],
  gu: ['gu'],
  pa: ['pa'],
  ur: ['ur'],
} as const satisfies Partial<Record<ChintuLanguage, readonly string[]>>;

type MetaTemplateLanguage = keyof typeof metaTemplateLanguages;

export type ChintuWhatsAppLocaleRoutes = {
  readonly [Language in MetaTemplateLanguage]?: {
    readonly flowId: string;
    readonly templateName: string;
    readonly templateLanguage: (typeof metaTemplateLanguages)[Language][number];
  };
};

// Add each locale only when its Flow is published and its linked template is approved.
export const chintuWhatsAppLocaleRoutes: ChintuWhatsAppLocaleRoutes = {};

export function isMetaTemplateLanguage(language: ChintuLanguage): language is MetaTemplateLanguage {
  return Object.hasOwn(metaTemplateLanguages, language);
}
