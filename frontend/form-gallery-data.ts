import { localizeChintuDetailsForm } from '../packages/core/src/chintu-details-form';
import { defineForm } from '../packages/core/src/form-definition';
import { compileWhatsAppForm, whatsappFormLaunchData } from '../packages/core/src/whatsapp-flow-form';
import { ui } from '../packages/core/src/whatsapp-flow-ui';
import { chintuLanguages, chintuLocales } from '../shared/locales';

const contactChoices = [
  { id: 'email', label: 'Email' },
  { id: 'whatsapp', label: 'WhatsApp' },
] as const;

const definition = defineForm({
  id: 'appointment-intake',
  version: 1,
  title: 'Appointment request',
  description: 'Share your details and choose how you’d like us to follow up.',
  fields: [
    { id: 'name', label: 'Full name', kind: 'text', required: true },
    { id: 'email', label: 'Email address', kind: 'text', format: 'email' },
    { id: 'phone', label: 'Phone number', kind: 'text', format: 'phone', required: true },
    { id: 'notes', label: 'Anything we should know?', kind: 'longText', maxLength: 300 },
    { id: 'visitors', label: 'Number of visitors', kind: 'number' },
    { id: 'date', label: 'Preferred date', kind: 'date' },
    { id: 'contact', label: 'Contact preference', kind: 'select', choices: contactChoices },
    {
      id: 'services',
      label: 'Services of interest',
      kind: 'multiSelect',
      choices: [
        { id: 'consultation', label: 'Consultation' },
        { id: 'checkup', label: 'Check-up' },
        { id: 'followup', label: 'Follow-up' },
      ],
    },
    { id: 'consent', label: 'I agree to be contacted about this request', kind: 'optIn', required: true },
    {
      id: 'branch',
      label: 'Preferred branch',
      kind: 'select',
      choices: { source: 'branches', preview: [{ id: 'example', label: 'Example branch' }] },
    },
    {
      id: 'time',
      label: 'Best time to message',
      kind: 'text',
      visibleWhen: { fieldId: 'contact', equals: 'whatsapp' },
    },
  ],
});

const choiceLists = {
  branches: [
    { id: 'west', label: 'West End' },
    { id: 'central', label: 'City Centre' },
    { id: 'north', label: 'North Campus', enabled: false },
  ],
};

const timeChoices = [
  { id: 'morning', title: 'Morning' },
  { id: 'afternoon', title: 'Afternoon' },
  { id: 'evening', title: 'Evening' },
];

export const formGalleryData = {
  definition,
  choiceLists,
  flow: compileWhatsAppForm(definition),
  launchData: whatsappFormLaunchData(definition, choiceLists),
  details: Object.fromEntries(
    chintuLanguages.map((language) => {
      const { definition, choiceLists, locale, direction, whatsAppCopy } =
        localizeChintuDetailsForm(language);
      return [
        language,
        {
          definition,
          choiceLists,
          locale,
          direction,
          label: chintuLocales[language].label,
          flow: compileWhatsAppForm(definition, whatsAppCopy),
          launchData: whatsappFormLaunchData(definition, choiceLists),
        },
      ];
    }),
  ),
  nativeInputs: [
    { title: 'Password', component: ui.textInput('password', 'Password', { 'input-type': 'password' }) },
    { title: 'Passcode', component: ui.textInput('passcode', 'Passcode', { 'input-type': 'passcode' }) },
    { title: 'Radio buttons', component: ui.radioGroup('schedule', 'Choose a time', timeChoices) },
    { title: 'Chips selector', component: ui.chips('availability', 'Select your availability', timeChoices) },
    { title: 'Date picker', component: ui.datePicker('visit_date', 'Visit date') },
    { title: 'Photo picker', component: ui.photoPicker('photo', 'Add a photo') },
    { title: 'Document picker', component: ui.documentPicker('document', 'Add a document') },
  ],
};
