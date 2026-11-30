import { createHash } from 'node:crypto';

export const businessHermesProfileVersion = 1;
export const businessAgentMcpClientId = 'chintu-hermes';
export const managedBusinessAgentDemandWindowMs = 5 * 60_000;

export function businessAgentMcpGrantId(generation: number): string {
  return `hermes-web:${generation}`;
}

const receptionSkills = ['chintu-reception', 'chintu-forms'] as const;
const tenantSkills = [
  ...receptionSkills,
  'chintu-communications',
  'chintu-knowledge',
  'chintu-post-call',
  'chintu-organiser',
  'chintu-business-operations',
] as const;
const operatorSkills = ['chintu-operator-on-call'] as const;

export const businessAgentSkillPolicy = {
  guest: receptionSkills,
  customer: receptionSkills,
  owner: tenantSkills,
  operator: operatorSkills,
} as const;

export type BusinessAgentActor = keyof typeof businessAgentSkillPolicy;
type BusinessAgentSkill = (typeof businessAgentSkillPolicy)[BusinessAgentActor][number];

export interface HermesProfileBlueprint {
  name: string;
  kind: 'guest' | 'business' | 'operator';
  skillIds: readonly BusinessAgentSkill[];
}

export const guestHermesProfile: HermesProfileBlueprint = {
  name: 'chintu-guest-reception',
  kind: 'guest',
  skillIds: receptionSkills,
};

export const operatorHermesProfile: HermesProfileBlueprint = {
  name: 'chintu-internal-on-call',
  kind: 'operator',
  skillIds: operatorSkills,
};

/** The caller of this function must obtain the ID from a verified Chintu business binding. */
export function businessHermesProfile(businessId: string): HermesProfileBlueprint {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(businessId)) {
    throw new TypeError('Invalid Chintu business ID');
  }
  const digest = createHash('sha256').update('chintu-business-hermes/v1\0').update(businessId).digest('hex');
  return {
    name: `chintu-business-${digest.slice(0, 32)}`,
    kind: 'business',
    skillIds: tenantSkills,
  };
}
