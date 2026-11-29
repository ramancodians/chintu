import { expect, test } from 'bun:test';
import { intakeForm } from '../examples/whatsapp-intake-form';
import { defineForm, validateFormAnswers, type FormDefinition } from '../src/form-definition';
import { compileWhatsAppForm, whatsappFormLaunchData } from '../src/whatsapp-flow-form';

const choices = {
  clinic_locations: [
    { id: 'north', label: 'North clinic', enabled: false },
    { id: 'east', label: 'East clinic' },
  ],
};

test('compiles the same IDs into native controls, conditions, launch data, and completion payload', () => {
  const compiled = compileWhatsAppForm(intakeForm);
  expect(compiled.version).toBe('7.3');
  expect(compiled.screens[0]).toMatchObject({ id: 'FORM', terminal: true, success: true });
  const children = compiled.screens[0]!.layout.children;
  expect(children).toContainEqual(
    expect.objectContaining({
      type: 'CalendarPicker',
      name: 'previous_visit',
      visible: "`(${form.visit_type} == 'follow_up')`",
    }),
  );
  expect(children).toContainEqual(
    expect.objectContaining({
      type: 'Dropdown',
      name: 'location',
      'data-source': '${data.choices_location}',
    }),
  );
  expect(children.at(-1)).toMatchObject({
    type: 'Footer',
    'on-click-action': { name: 'complete', payload: { previous_visit: '${form.previous_visit}' } },
  });
  expect(whatsappFormLaunchData(intakeForm, choices)).toEqual({
    choices_location: [
      { id: 'north', title: 'North clinic', enabled: false },
      { id: 'east', title: 'East clinic', enabled: true },
    ],
  });
  expect(() => whatsappFormLaunchData(intakeForm, {})).toThrow('Missing launch choices');
});

test('does not use preview choices, and drops hidden or unknown values after an edit', () => {
  expect(
    validateFormAnswers(
      intakeForm,
      {
        name: '  Riya ',
        visit_type: 'consultation',
        previous_visit: '2026-01-01',
        location: 'east',
        follow_up_ok: false,
        extra: 'not a field',
      },
      choices,
    ),
  ).toEqual({
    answers: { name: 'Riya', visit_type: 'consultation', location: 'east', follow_up_ok: false },
    issues: [],
  });
  expect(
    validateFormAnswers(
      intakeForm,
      { name: '', visit_type: 'follow_up', previous_visit: '2026-02-29', location: 'north' },
      choices,
    ).issues,
  ).toEqual([
    { fieldId: 'name', code: 'required' },
    { fieldId: 'previous_visit', code: 'invalid' },
    { fieldId: 'location', code: 'invalid' },
  ]);
  expect(validateFormAnswers(intakeForm, { location: 'north' }).issues).toContainEqual({
    fieldId: 'location',
    code: 'choices_unavailable',
  });
});

test('validates ancestor visibility and rejects unresolved conditional references', () => {
  const form = defineForm({
    id: 'preferences',
    version: 1,
    title: 'Preferences',
    fields: [
      { id: 'consent', kind: 'optIn', label: 'May we contact you?' },
      {
        id: 'channel',
        kind: 'select',
        label: 'Contact channel',
        choices: [{ id: 'email', label: 'Email' }],
        visibleWhen: { fieldId: 'consent', equals: true },
        required: true,
      },
      {
        id: 'email',
        kind: 'text',
        format: 'email',
        label: 'Email',
        visibleWhen: { fieldId: 'channel', equals: 'email' },
        required: true,
      },
      { id: 'quantity', kind: 'number', label: 'Quantity' },
      {
        id: 'updates',
        kind: 'multiSelect',
        label: 'Updates',
        choices: [
          { id: 'news', label: 'News' },
          { id: 'events', label: 'Events' },
        ],
      },
    ],
  });
  const email = compileWhatsAppForm(form).screens[0]!.layout.children.find(({ name }) => name === 'email');
  expect(email?.visible).toBe("`(${form.consent} == true) && (${form.channel} == 'email')`");
  expect(email?.required).toBe(email?.visible);
  expect(
    validateFormAnswers(form, {
      consent: false,
      channel: 'email',
      email: 'a@b.dev',
      quantity: '2',
      updates: ['news'],
    }),
  ).toEqual({
    answers: { consent: false, quantity: 2, updates: ['news'] },
    issues: [],
  });
  expect(
    validateFormAnswers(form, { consent: true, channel: 'email', updates: ['news', 'news'] }).issues,
  ).toEqual([
    { fieldId: 'email', code: 'required' },
    { fieldId: 'updates', code: 'invalid' },
  ]);
  expect(() => defineForm({ ...form, fields: [...form.fields].reverse() } satisfies FormDefinition)).toThrow(
    'must reference a valid choice or opt-in on an earlier field',
  );
});
