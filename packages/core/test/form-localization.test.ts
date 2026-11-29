import { describe, expect, it } from 'bun:test';
import { chintuLanguages, chintuLocales } from '../../../shared/locales';
import { localizeChintuDetailsForm } from '../src/chintu-details-form';
import { defineForm, validateFormAnswers } from '../src/form-definition';
import { localizeForm, type FormTranslations } from '../src/form-localization';
import { compileWhatsAppForm, whatsappFormLaunchData } from '../src/whatsapp-flow-form';

const definition = defineForm({
  id: 'booking',
  version: 2,
  title: 'Book an appointment',
  fields: [
    { id: 'visitors', kind: 'number', label: 'Visitors' },
    { id: 'contact', kind: 'select', label: 'Contact', choices: [{ id: 'yes', label: 'Yes' }] },
    {
      id: 'location',
      kind: 'select',
      label: 'Location',
      prompt: 'Choose a location',
      required: true,
      visibleWhen: { fieldId: 'contact', equals: 'yes' },
      choices: { source: 'branches', preview: [{ id: 'example', label: 'Example' }] },
    },
  ],
});
const choiceLists = {
  branches: [
    { id: 'west', label: 'West' },
    { id: 'east', label: 'East', enabled: false },
  ],
};
const translations = {
  ur: {
    title: 'ملاقات کا وقت لیں',
    fields: {
      visitors: { label: 'آنے والے افراد' },
      contact: { label: 'رابطہ', choices: { yes: 'ہاں' } },
      location: { label: 'مقام', prompt: 'مقام منتخب کریں', choices: { example: 'مثال' } },
    },
    choiceLists: { branches: { west: 'مغرب', east: 'مشرق' } },
  },
} satisfies FormTranslations;

describe('localised forms', () => {
  it('keeps conditions, options, runtime data, and accepted answers stable', () => {
    const presentation = localizeForm(definition, 'ur', translations, choiceLists);
    expect(presentation.locale).toBe('ur-IN');
    expect(presentation.direction).toBe('rtl');
    expect(presentation.definition.version).toBe(2);
    expect(presentation.definition.fields[2]).toMatchObject({
      id: 'location',
      prompt: 'مقام منتخب کریں',
      visibleWhen: { fieldId: 'contact', equals: 'yes' },
      choices: { source: 'branches', preview: [{ id: 'example', label: 'مثال' }] },
    });
    const { definition: localized, whatsAppCopy } = presentation;
    const flow = compileWhatsAppForm(localized, whatsAppCopy);
    const components = flow.screens[0].layout.children;
    expect(components.find(({ name }) => name === 'visitors')?.['helper-text']).toBe('مکمل عدد درج کریں۔');
    expect(components.at(-1)?.label).toBe('جمع کریں');
    expect(whatsappFormLaunchData(localized, presentation.choiceLists)).toEqual({
      choices_location: [
        { id: 'west', title: 'مغرب', enabled: true },
        { id: 'east', title: 'مشرق', enabled: false },
      ],
    });
    expect(
      validateFormAnswers(localized, { contact: 'yes', location: 'west' }, presentation.choiceLists),
    ).toEqual({
      answers: { contact: 'yes', location: 'west' },
      issues: [],
    });
  });

  it('fails closed when a locale, field, prompt, or runtime choice has no translation', () => {
    expect(() => localizeForm(definition, 'kn', translations)).toThrow('No kn translation');
    const { ur } = translations;
    expect(() => localizeForm(definition, 'ur', { ur: { ...ur, fields: {} } })).toThrow('visitors.label');
    expect(() =>
      localizeForm(definition, 'ur', {
        ur: { ...ur, fields: { ...ur.fields, location: { ...ur.fields.location, prompt: '  ' } } },
      }),
    ).toThrow('location.prompt');
    expect(() =>
      localizeForm(
        definition,
        'ur',
        { ur: { ...ur, choiceLists: { branches: { west: 'مغرب' } } } },
        choiceLists,
      ),
    ).toThrow('choiceLists.branches.east');
  });

  for (const language of chintuLanguages) {
    it(`compiles the details form in ${chintuLocales[language].locale}`, () => {
      const { definition: translated, whatsAppCopy, locale, direction } = localizeChintuDetailsForm(language);
      const screen = compileWhatsAppForm(translated, whatsAppCopy).screens[0];
      expect(locale).toBe(chintuLocales[language].locale);
      expect(direction).toBe(chintuLocales[language].direction);
      expect(screen.title).toBe(translated.title);
      expect(translated.fields.map(({ id }) => id)).toEqual(['business_name', 'help_needed']);
      for (const field of translated.fields) expect(field.label.length).toBeLessThanOrEqual(20);
      expect(screen.layout.children.at(-1)?.label).toBe(whatsAppCopy.submit);
      expect(validateFormAnswers(translated, { help_needed: translated.title }).issues).toEqual([]);
    });
  }
});
