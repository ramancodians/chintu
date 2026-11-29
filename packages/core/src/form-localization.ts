import { chintuLocales, type ChintuLanguage } from '../../../shared/locales';
import {
  defineForm,
  isFormChoiceSource,
  type FormChoice,
  type FormChoiceLists,
  type FormDefinition,
} from './form-definition';
import type { WhatsAppFormCopy } from './whatsapp-flow-form';

type ChoiceLabels = Readonly<Record<string, string>>;

export interface FormFieldTranslation {
  readonly label: string;
  readonly prompt?: string;
  /** Choice labels by ID, including preview choices for a dynamic field. */
  readonly choices?: ChoiceLabels;
}

export interface FormTranslation {
  readonly title: string;
  readonly description?: string;
  readonly fields: Readonly<Record<string, FormFieldTranslation>>;
  /** Launched choices by source ID and then by choice ID. */
  readonly choiceLists?: Readonly<Record<string, ChoiceLabels>>;
}

export type FormTranslations = Readonly<Partial<Record<ChintuLanguage, FormTranslation>>>;

export const whatsAppFormCopy = {
  hi: { submit: 'जमा करें', wholeNumberHint: 'पूर्ण संख्या दर्ज करें।' },
  kn: { submit: 'ಸಲ್ಲಿಸಿ', wholeNumberHint: 'ಪೂರ್ಣ ಸಂಖ್ಯೆಯನ್ನು ನಮೂದಿಸಿ.' },
  ta: { submit: 'சமர்ப்பிக்கவும்', wholeNumberHint: 'முழு எண்ணை உள்ளிடவும்.' },
  te: { submit: 'సమర్పించండి', wholeNumberHint: 'పూర్ణ సంఖ్యను నమోదు చేయండి.' },
  ml: { submit: 'സമർപ്പിക്കുക', wholeNumberHint: 'ഒരു പൂർണ്ണസംഖ്യ നൽകുക.' },
  mr: { submit: 'सादर करा', wholeNumberHint: 'पूर्ण संख्या प्रविष्ट करा.' },
  bn: { submit: 'জমা দিন', wholeNumberHint: 'একটি পূর্ণ সংখ্যা লিখুন।' },
  gu: { submit: 'સબમિટ કરો', wholeNumberHint: 'પૂર્ણ સંખ્યા દાખલ કરો.' },
  pa: { submit: 'ਜਮ੍ਹਾਂ ਕਰੋ', wholeNumberHint: 'ਇੱਕ ਪੂਰਨ ਅੰਕ ਦਰਜ ਕਰੋ।' },
  or: { submit: 'ଦାଖଲ କରନ୍ତୁ', wholeNumberHint: 'ଏକ ପୂର୍ଣ୍ଣ ସଂଖ୍ୟା ଲେଖନ୍ତୁ।' },
  as: { submit: 'দাখিল কৰক', wholeNumberHint: 'এটা পূৰ্ণ সংখ্যা লিখক।' },
  ur: { submit: 'جمع کریں', wholeNumberHint: 'مکمل عدد درج کریں۔' },
  en: { submit: 'Submit', wholeNumberHint: 'Enter a whole number.' },
} as const satisfies Record<ChintuLanguage, WhatsAppFormCopy>;

function property<Value>(record: Readonly<Record<string, Value>> | undefined, key: string) {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function translated(value: string | undefined, key: string, language: ChintuLanguage): string {
  if (!value?.trim()) throw new Error(`Missing ${language} form translation for ${key}.`);
  return value;
}

function localizeChoices(
  choices: readonly FormChoice[],
  labels: ChoiceLabels | undefined,
  key: string,
  language: ChintuLanguage,
) {
  return choices.map((choice) => ({
    ...choice,
    label: translated(property(labels, choice.id), `${key}.${choice.id}`, language),
  }));
}

/** Localise copy while preserving the form version, field and option IDs, and validation rules. */
export function localizeForm(
  definition: FormDefinition,
  language: ChintuLanguage,
  translations: FormTranslations,
  choiceLists: FormChoiceLists = {},
) {
  const translation = property(translations, language);
  if (!translation) throw new Error(`No ${language} translation for form ${definition.id}.`);
  const { locale, direction } = chintuLocales[language];

  return {
    language,
    locale,
    direction,
    whatsAppCopy: whatsAppFormCopy[language],
    definition: defineForm({
      ...definition,
      title: translated(translation.title, 'title', language),
      ...(definition.description !== undefined && {
        description: translated(translation.description, 'description', language),
      }),
      fields: definition.fields.map((field) => {
        const copy = property(translation.fields, field.id);
        const text = {
          label: translated(copy?.label, `${field.id}.label`, language),
          ...(field.prompt !== undefined && {
            prompt: translated(copy?.prompt, `${field.id}.prompt`, language),
          }),
        };
        if (field.kind !== 'select' && field.kind !== 'multiSelect') return { ...field, ...text };
        const { choices } = field;
        const labels = copy?.choices;
        const key = `${field.id}.choices`;
        return {
          ...field,
          ...text,
          choices: isFormChoiceSource(choices)
            ? { ...choices, preview: localizeChoices(choices.preview, labels, key, language) }
            : localizeChoices(choices, labels, key, language),
        };
      }),
    }),
    choiceLists: Object.fromEntries(
      Object.entries(choiceLists).map(([source, choices]) => [
        source,
        localizeChoices(
          choices,
          property(translation.choiceLists, source),
          `choiceLists.${source}`,
          language,
        ),
      ]),
    ),
  };
}
