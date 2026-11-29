import { action, data, field, flow, screen, ui } from '../src/whatsapp-flow-ui';

export const appointmentFlow = flow([
  screen(
    'DETAILS',
    [
      ui.heading('Request an appointment'),
      ui.body('Choose your preferred date. The team will confirm availability.'),
      ui.textInput('name', 'Your name', { required: true }),
      ui.datePicker('date', 'Preferred date', { required: true }),
      ui.dropdown(
        'reason',
        'Visit reason',
        [
          { id: 'consultation', title: 'Consultation' },
          { id: 'follow_up', title: 'Follow-up' },
          { id: 'other', title: 'Something else' },
        ],
        { required: true },
      ),
      ui.when(`${field('reason')} == 'other'`, [
        ui.caption('The team will ask about your visit when they confirm.'),
      ]),
      ui.footer(
        'Review request',
        action.navigate('REVIEW', {
          name: field('name'),
          date: field('date'),
          reason: field('reason'),
        }),
      ),
    ],
    { title: 'Appointment request' },
  ),
  screen(
    'REVIEW',
    [
      ui.heading('Review your request'),
      ui.caption('Name'),
      ui.body(data('name')),
      ui.caption('Preferred date'),
      ui.body(data('date')),
      ui.footer(
        'Send request',
        action.complete({
          name: data('name'),
          date: data('date'),
          reason: data('reason'),
        }),
      ),
    ],
    {
      title: 'Review',
      terminal: true,
      success: true,
      data: {
        name: { type: 'string', __example__: 'Riya' },
        date: { type: 'string', __example__: '2027-01-15' },
        reason: { type: 'string', __example__: 'consultation' },
      },
    },
  ),
]);

if (import.meta.main) console.log(JSON.stringify(appointmentFlow, null, 2));
