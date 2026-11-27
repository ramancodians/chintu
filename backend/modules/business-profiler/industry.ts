/** Map Google Places types onto d10-lite industry template ids (shared/industries.ts). */
import { INDUSTRIES } from '../../../shared/industries';

const RULES: Array<[industry: string, pattern: RegExp]> = [
  [
    'clinic',
    /dent|doctor|hospital|clinic|physiother|medical|health|chiropract|pharmacy|veterinar|skin_care_clinic/,
  ],
  ['salon', /salon|hair|barber|beauty|spa|nail|makeup|tattoo/],
  ['fitness', /gym|fitness|yoga|pilates|sports_club|martial|dance|swimming/],
  ['education', /school|university|college|tutor|coaching|library|education|preschool|academy/],
  [
    'repair',
    /repair|plumber|electrician|locksmith|roofing|painter|moving|laundry|car_wash|hvac|contractor|pest/,
  ],
  [
    'consulting',
    /lawyer|legal|accounting|consult|insurance|real_estate|financial|tax|travel_agency|architect/,
  ],
];

export function industryFromTypes(primaryType: string | null, types: string[]): string {
  const known = new Set(INDUSTRIES.map((t) => t.id));
  for (const type of [primaryType, ...types].filter((t): t is string => Boolean(t)))
    for (const [industry, pattern] of RULES) if (pattern.test(type) && known.has(industry)) return industry;
  return 'general';
}
