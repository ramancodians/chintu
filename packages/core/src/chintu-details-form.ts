import { defineForm } from './form-definition';

export const chintuDetailsForm = defineForm({
  id: 'chintu_details',
  version: 1,
  title: 'Tell Chintu a bit more',
  description: 'Share what you need help with after your call.',
  fields: [
    { id: 'business_name', kind: 'text', label: 'Business name' },
    { id: 'help_needed', kind: 'longText', label: 'How can Chintu help?', required: true },
  ],
});
