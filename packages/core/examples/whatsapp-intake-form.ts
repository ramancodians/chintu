import { defineForm } from '../src/form-definition';
import { compileWhatsAppForm } from '../src/whatsapp-flow-form';

export const intakeForm = defineForm({
  id: 'appointment_intake',
  version: 1,
  title: 'Request an appointment',
  description: 'Tell us how to reach you and when you would like to visit.',
  fields: [
    { id: 'name', kind: 'text', label: 'Your name', prompt: 'What is your name?', required: true },
    {
      id: 'visit_type',
      kind: 'select',
      label: 'Visit type',
      required: true,
      choices: [
        { id: 'consultation', label: 'Consultation' },
        { id: 'follow_up', label: 'Follow-up' },
      ],
    },
    {
      id: 'previous_visit',
      kind: 'date',
      label: 'Previous visit date',
      visibleWhen: { fieldId: 'visit_type', equals: 'follow_up' },
    },
    {
      id: 'location',
      kind: 'select',
      label: 'Preferred location',
      choices: {
        source: 'clinic_locations',
        preview: [
          { id: 'north', label: 'North clinic' },
          { id: 'south', label: 'South clinic' },
        ],
      },
      required: true,
    },
    { id: 'notes', kind: 'longText', label: 'Anything else?' },
    { id: 'follow_up_ok', kind: 'optIn', label: 'I agree to be contacted about this request.' },
  ],
});

if (import.meta.main) console.log(JSON.stringify(compileWhatsAppForm(intakeForm), null, 2));
