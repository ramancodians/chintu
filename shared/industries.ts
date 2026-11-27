/**
 * Industry templates for D10 Lite — the generic business-automation platform.
 *
 * A template drives: the words the UI and MCP tool descriptions use (labels), the services, hours and
 * booking slot size created during onboarding, which modules are switched on, and the auto-published
 * website copy. Plain TS, no runtime deps — imported by backend (relative path) and frontend (`@shared`).
 */

export type ModuleId =
  'bookings' | 'customers' | 'staff' | 'services' | 'messages' | 'calling' | 'payments' | 'website' | 'ai';

export interface IndustryLabels {
  business: string;
  customer: string;
  customers: string;
  staff: string;
  staffPlural: string;
  booking: string;
  bookings: string;
  service: string;
  services: string;
}

export interface TemplateService {
  name: string;
  durationMinutes: number;
  /** Minor units (paise). Omit for "price on request". */
  priceAmount?: number;
  description?: string;
}

/** ISO weekday 1 = Monday … 7 = Sunday; minutes from local midnight. */
export interface TemplateHoursWindow {
  isoWeekday: number;
  startMinute: number;
  endMinute: number;
}

export interface IndustryTemplate {
  id: string;
  name: string;
  /** One line shown on the template picker. */
  description: string;
  /** lucide-react icon name. */
  icon: string;
  labels: IndustryLabels;
  slotMinutes: number;
  hours: TemplateHoursWindow[];
  services: TemplateService[];
  modules: ModuleId[];
  website: { headline: string; tagline: string; about: string };
  /** Example prompts shown after connecting an assistant. */
  examplePrompts: string[];
}

const weekdays = (from: number, to: number, startHour: number, endHour: number): TemplateHoursWindow[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    isoWeekday: from + i,
    startMinute: startHour * 60,
    endMinute: endHour * 60,
  }));

const ALL: ModuleId[] = [
  'bookings',
  'customers',
  'staff',
  'services',
  'messages',
  'calling',
  'payments',
  'website',
  'ai',
];

export const INDUSTRIES: IndustryTemplate[] = [
  {
    id: 'general',
    name: 'Any business',
    description: 'A flexible starting point for any service business.',
    icon: 'Briefcase',
    labels: {
      business: 'Business',
      customer: 'Customer',
      customers: 'Customers',
      staff: 'Team member',
      staffPlural: 'Team',
      booking: 'Booking',
      bookings: 'Bookings',
      service: 'Service',
      services: 'Services',
    },
    slotMinutes: 30,
    hours: weekdays(1, 6, 10, 19),
    services: [
      { name: 'Consultation', durationMinutes: 30 },
      { name: 'Standard service', durationMinutes: 60 },
    ],
    modules: ALL,
    website: {
      headline: 'Welcome',
      tagline: 'Book in seconds, get answers any time.',
      about: 'We are here to help. Book a slot or send us a message.',
    },
    examplePrompts: [
      'What does my week look like?',
      'Book Priya for a consultation tomorrow at 11',
      'How much did we collect this month?',
    ],
  },
  {
    id: 'clinic',
    name: 'Clinic',
    description: 'Dental, medical, physio and other clinics.',
    icon: 'Stethoscope',
    labels: {
      business: 'Clinic',
      customer: 'Patient',
      customers: 'Patients',
      staff: 'Doctor',
      staffPlural: 'Doctors',
      booking: 'Appointment',
      bookings: 'Appointments',
      service: 'Treatment',
      services: 'Treatments',
    },
    slotMinutes: 15,
    hours: weekdays(1, 6, 10, 20),
    services: [
      { name: 'Consultation', durationMinutes: 15, priceAmount: 50000 },
      { name: 'Check-up & cleaning', durationMinutes: 30, priceAmount: 120000 },
      { name: 'Follow-up visit', durationMinutes: 15 },
    ],
    modules: ALL,
    website: {
      headline: 'Gentle care, close to home',
      tagline: 'Book an appointment in seconds.',
      about: 'Our team cares for families with modern, comfortable treatment.',
    },
    examplePrompts: [
      "List today's appointments",
      'Find a slot with Dr. Mehta tomorrow afternoon',
      'Add a new patient Anita Rao, 98765 43210',
    ],
  },
  {
    id: 'salon',
    name: 'Salon & spa',
    description: 'Hair, beauty, nails, spa and grooming.',
    icon: 'Scissors',
    labels: {
      business: 'Salon',
      customer: 'Client',
      customers: 'Clients',
      staff: 'Stylist',
      staffPlural: 'Stylists',
      booking: 'Appointment',
      bookings: 'Appointments',
      service: 'Service',
      services: 'Services',
    },
    slotMinutes: 15,
    hours: weekdays(1, 7, 10, 21),
    services: [
      { name: 'Haircut', durationMinutes: 45, priceAmount: 50000 },
      { name: 'Hair colour', durationMinutes: 90, priceAmount: 250000 },
      { name: 'Manicure', durationMinutes: 45, priceAmount: 60000 },
    ],
    modules: ALL,
    website: {
      headline: 'Look good, feel better',
      tagline: 'Book your next visit online.',
      about: 'Experienced stylists, relaxing space, and services you will love.',
    },
    examplePrompts: [
      "Who's booked with Riya this Saturday?",
      'Book a haircut for Karan at 5pm',
      'Send Meera a reminder about tomorrow',
    ],
  },
  {
    id: 'fitness',
    name: 'Gym & studio',
    description: 'Gyms, yoga, dance and fitness studios.',
    icon: 'Dumbbell',
    labels: {
      business: 'Studio',
      customer: 'Member',
      customers: 'Members',
      staff: 'Trainer',
      staffPlural: 'Trainers',
      booking: 'Session',
      bookings: 'Sessions',
      service: 'Class',
      services: 'Classes',
    },
    slotMinutes: 30,
    hours: weekdays(1, 6, 6, 21),
    services: [
      { name: 'Personal training', durationMinutes: 60, priceAmount: 100000 },
      { name: 'Trial session', durationMinutes: 45, priceAmount: 0 },
    ],
    modules: ALL,
    website: {
      headline: 'Train with us',
      tagline: 'Book a session or a free trial.',
      about: 'Certified trainers and classes for every level.',
    },
    examplePrompts: [
      'How many sessions are booked this week?',
      'Book a trial session for Arjun on Monday 7am',
      'Which members paid this month?',
    ],
  },
  {
    id: 'consulting',
    name: 'Consultancy',
    description: 'Lawyers, CAs, agencies, coaches and advisors.',
    icon: 'Handshake',
    labels: {
      business: 'Firm',
      customer: 'Client',
      customers: 'Clients',
      staff: 'Consultant',
      staffPlural: 'Consultants',
      booking: 'Meeting',
      bookings: 'Meetings',
      service: 'Engagement',
      services: 'Engagements',
    },
    slotMinutes: 30,
    hours: weekdays(1, 5, 10, 18),
    services: [
      { name: 'Discovery call', durationMinutes: 30, priceAmount: 0 },
      { name: 'Advisory session', durationMinutes: 60, priceAmount: 300000 },
    ],
    modules: [
      'bookings',
      'customers',
      'staff',
      'services',
      'messages',
      'calling',
      'payments',
      'website',
      'ai',
    ],
    website: {
      headline: 'Expert advice, when you need it',
      tagline: 'Schedule a call with our team.',
      about: 'We help clients make confident decisions.',
    },
    examplePrompts: [
      'What meetings do I have tomorrow?',
      'Schedule a discovery call with Neha on Thursday',
      'Create a payment link for ₹3,000',
    ],
  },
  {
    id: 'repair',
    name: 'Home services',
    description: 'Repairs, cleaning, plumbing, electricians and installers.',
    icon: 'Wrench',
    labels: {
      business: 'Business',
      customer: 'Customer',
      customers: 'Customers',
      staff: 'Technician',
      staffPlural: 'Technicians',
      booking: 'Job',
      bookings: 'Jobs',
      service: 'Service',
      services: 'Services',
    },
    slotMinutes: 60,
    hours: weekdays(1, 6, 9, 19),
    services: [
      { name: 'Inspection visit', durationMinutes: 60, priceAmount: 30000 },
      { name: 'Standard repair', durationMinutes: 120 },
    ],
    modules: ALL,
    website: {
      headline: 'Fixed right, first time',
      tagline: 'Book a visit at a time that suits you.',
      about: 'Trusted technicians, upfront pricing and on-time visits.',
    },
    examplePrompts: [
      'What jobs are scheduled today?',
      'Book an inspection for Mr. Shah at 3pm',
      'Which jobs are unpaid?',
    ],
  },
  {
    id: 'education',
    name: 'Tutoring & coaching',
    description: 'Tuition centres, music classes and coaching institutes.',
    icon: 'GraduationCap',
    labels: {
      business: 'Institute',
      customer: 'Student',
      customers: 'Students',
      staff: 'Tutor',
      staffPlural: 'Tutors',
      booking: 'Class',
      bookings: 'Classes',
      service: 'Course',
      services: 'Courses',
    },
    slotMinutes: 30,
    hours: weekdays(1, 6, 8, 20),
    services: [
      { name: 'Demo class', durationMinutes: 45, priceAmount: 0 },
      { name: 'One-on-one class', durationMinutes: 60, priceAmount: 80000 },
    ],
    modules: ALL,
    website: {
      headline: 'Learn with the best',
      tagline: 'Book a free demo class.',
      about: 'Small batches, experienced tutors and real results.',
    },
    examplePrompts: [
      "Show today's classes",
      'Book a demo class for Aisha on Saturday',
      'Message all students about the holiday',
    ],
  },
];

export const DEFAULT_INDUSTRY_ID = 'general';

export function getIndustry(id: string | null | undefined): IndustryTemplate {
  return INDUSTRIES.find((t) => t.id === id) ?? INDUSTRIES[0]!;
}

/** Template labels with per-business overrides applied. */
export function resolveLabels(
  industryId: string | null | undefined,
  overrides?: Partial<IndustryLabels> | null,
): IndustryLabels {
  return { ...getIndustry(industryId).labels, ...(overrides ?? {}) };
}
