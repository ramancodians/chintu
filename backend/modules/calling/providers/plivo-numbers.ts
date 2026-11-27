/**
 * Plivo phone-number inventory, rental and release.
 *
 * Copied from D10 backend/services/livekit-plivo-provisioner.ts: `CallingProvisioningError`,
 * `required`, `plivoConfig`, `authorization`, `plivoRequest`, `numberPath` and `resourceName` were adapted.
 * `searchNumbers` is the inventory half of D10's `rentIndiaVoiceNumber` generalised to
 * country/type/pattern/region; `rentNumber` is its purchase half (same POST + compliance id body,
 * plus Plivo's optional `app_id`). `releaseNumber` (DELETE /Number/{n}/) has no D10 equivalent in
 * the main checkout — D10 releases through the external Calling Service.
 *
 * LiveKit SIP wiring (`wireNumber`, `createOutboundTrunk`) is NOT ported: d10-lite has no LiveKit
 * dependency yet (see providers/livekit-plivo.ts TODO).
 *
 * `rentNumber` and `releaseNumber` change the Plivo account.
 */

export class CallingProvisioningError extends Error {
  /**
   * Set when a Plivo number was rented before the failure. The caller records
   * it so the retry finishes wiring this number instead of renting another.
   */
  rentedNumber?: string;
  constructor(message: string) {
    super(message);
    this.name = 'CallingProvisioningError';
  }
}

export interface PlivoConfig {
  authId: string;
  authToken: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new CallingProvisioningError(`${name} is not configured`);
  return value;
}

export function plivoConfig(env: NodeJS.ProcessEnv = process.env): PlivoConfig {
  return { authId: required(env, 'PLIVO_AUTH_ID'), authToken: required(env, 'PLIVO_AUTH_TOKEN') };
}

function authorization(config: PlivoConfig): string {
  return `Basic ${Buffer.from(`${config.authId}:${config.authToken}`).toString('base64')}`;
}

async function plivoRequest<T extends object>(
  config: PlivoConfig,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(
    `https://api.plivo.com/v1/Account/${encodeURIComponent(config.authId)}${path}`,
    {
      signal: AbortSignal.timeout(15_000),
      ...init,
      headers: {
        Authorization: authorization(config),
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    },
  );
  const body = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new CallingProvisioningError(
      `Plivo ${response.status}: ${body.error ?? body.message ?? 'request failed'}`,
    );
  }
  return body;
}

export function numberPath(number: string): string {
  const digits = number.replace(/^\+/, '');
  if (!/^\d{8,15}$/.test(digits))
    throw new CallingProvisioningError('Plivo returned an invalid phone number');
  return digits;
}

export function resourceName(businessId: string, purpose: string): string {
  // Plivo names are operator-facing only, while the stable business id makes a
  // retry easy to identify in both provider consoles without exposing the name.
  return `d10lite-${purpose}-${businessId.slice(-12)}`;
}

export async function verifyCompanyNumberApplications(
  config: PlivoConfig,
  registration: { complianceApplicationId: string; appId: string; answerUrl: string },
): Promise<void> {
  const { complianceApplicationId, appId, answerUrl } = registration;
  const result = await plivoRequest<{
    compliance?: {
      compliance_id?: string;
      status?: string;
      country_iso?: string;
      number_type?: string;
      user_type?: string;
      subaccount?: string | null;
      end_user?: { name?: string; registration_number?: string };
    };
  }>(
    config,
    `/PhoneNumber/Compliance/${encodeURIComponent(complianceApplicationId)}?expand=end_user&subaccount=`,
  );
  const compliance = result.compliance;
  const legalName = compliance?.end_user?.name?.trim().replace(/\s+/g, ' ').toUpperCase();
  const registrationNumber = compliance?.end_user?.registration_number?.trim().toUpperCase();
  if (
    compliance?.compliance_id?.toLowerCase() !== complianceApplicationId ||
    compliance?.status !== 'accepted' ||
    compliance?.country_iso !== 'IN' ||
    compliance?.number_type !== 'local' ||
    compliance?.user_type !== 'business' ||
    compliance?.subaccount ||
    legalName !== 'GRAVATECH SOLUTIONS PRIVATE LIMITED' ||
    (registrationNumber && registrationNumber !== 'U62099RJ2024PTC098972')
  ) {
    throw new CallingProvisioningError('D10’s company registration is not approved for this number type.');
  }

  const routing = await plivoRequest<{
    app_id?: string;
    answer_url?: string;
    answer_method?: string;
    enabled?: boolean;
    sub_account?: string | null;
  }>(config, `/Application/${encodeURIComponent(appId)}/`);
  if (
    routing.app_id !== appId ||
    routing.enabled !== true ||
    routing.sub_account ||
    routing.answer_method !== 'POST' ||
    routing.answer_url !== answerUrl
  ) {
    throw new CallingProvisioningError('D10 Lite’s Plivo number routing is not ready.');
  }
}

export const NUMBER_TYPES = ['fixed', 'mobile', 'tollfree', 'local'] as const;
export type NumberType = (typeof NUMBER_TYPES)[number];

export interface NumberSearchInput {
  /** ISO 3166-1 alpha-2. */
  country: string;
  type: NumberType;
  /** Digits the number must contain (Plivo `pattern`). */
  pattern?: string;
  /** Plivo `region` (city/state name). */
  region?: string;
  limit: number;
}

export interface AvailableNumber {
  /** E.164. */
  number: string;
  country: string;
  type: string | null;
  region: string | null;
  city: string | null;
  monthlyRentalRate: string | null;
  setupRate: string | null;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

interface PlivoInventoryNumber {
  number?: string;
  country?: string;
  type?: string;
  region?: string;
  city?: string;
  monthly_rental_rate?: string;
  setup_rate?: string;
  voice_enabled?: boolean;
  sms_enabled?: boolean;
}

const e164 = (number: string) => (number.startsWith('+') ? number : `+${number}`);

/** Read-only: GET /PhoneNumber/ (Plivo "Search for a new number"). */
export async function searchNumbers(
  config: PlivoConfig,
  input: NumberSearchInput,
): Promise<AvailableNumber[]> {
  const query = new URLSearchParams({
    country_iso: input.country,
    type: input.type,
    services: 'voice',
    limit: String(input.limit),
  });
  if (input.pattern) query.set('pattern', input.pattern);
  if (input.region) query.set('region', input.region);
  const inventory = await plivoRequest<{ objects?: PlivoInventoryNumber[] }>(
    config,
    `/PhoneNumber/?${query.toString()}`,
  );
  return (inventory.objects ?? [])
    .filter((row): row is PlivoInventoryNumber & { number: string } => !!row.number)
    .map((row) => ({
      number: e164(row.number),
      country: row.country ?? input.country,
      type: row.type ?? null,
      region: row.region ?? null,
      city: row.city ?? null,
      monthlyRentalRate: row.monthly_rental_rate ?? null,
      setupRate: row.setup_rate ?? null,
      voiceEnabled: row.voice_enabled !== false,
      smsEnabled: !!row.sms_enabled,
    }));
}

/** The exact request `rentNumber` sends; built separately so a dry run can report it without sending. */
export function rentRequest(
  number: string,
  options: { complianceApplicationId?: string; appId?: string } = {},
): { method: 'POST'; path: string; body: Record<string, string> } {
  const body: Record<string, string> = {};
  if (options.complianceApplicationId) body.compliance_application_id = options.complianceApplicationId;
  if (options.appId) body.app_id = options.appId;
  return { method: 'POST', path: `/PhoneNumber/${encodeURIComponent(numberPath(number))}/`, body };
}

/** COSTS MONEY: POST /PhoneNumber/{number}/ (Plivo "Buy a phone number"). */
export async function rentNumber(
  config: PlivoConfig,
  number: string,
  options: { complianceApplicationId?: string; appId?: string } = {},
): Promise<string> {
  const request = rentRequest(number, options);
  const purchased = await plivoRequest<{
    status?: string;
    numbers?: Array<{ number?: string; status?: string }>;
  }>(config, request.path, {
    method: request.method,
    body: JSON.stringify(request.body),
  });
  const confirmed = purchased.numbers?.find((item) => item.number && e164(item.number) === e164(number));
  if (purchased.status !== 'fulfilled' || confirmed?.status?.toLowerCase() !== 'success')
    throw new CallingProvisioningError('Plivo did not confirm an active rental.');
  return e164(number);
}

/** CHANGES THE ACCOUNT: DELETE /Number/{number}/ (Plivo "Unrent a number"). */
export async function releaseNumber(config: PlivoConfig, number: string): Promise<void> {
  await plivoRequest(config, `/Number/${numberPath(number)}/`, { method: 'DELETE' });
}

export interface OwnedNumber {
  number: string;
  voiceEnabled: boolean;
  numberType: string | null;
  region: string | null;
  monthlyRentalRate: string | null;
  appId: string | null;
  complianceApplicationId: string | null;
}

/** Read-only: GET /Number/{number}/ — a number already rented on the account (no charge). */
export async function getOwnedNumber(config: PlivoConfig, number: string): Promise<OwnedNumber> {
  const row = await plivoRequest<{
    number?: string;
    voice_enabled?: boolean;
    number_type?: string;
    region?: string;
    city?: string;
    monthly_rental_rate?: string;
    application?: string | null;
    compliance_application_id?: string | null;
  }>(config, `/Number/${encodeURIComponent(numberPath(number))}/`);
  return {
    number: `+${String(row.number ?? numberPath(number)).replace(/^\+/, '')}`,
    voiceEnabled: row.voice_enabled === true,
    numberType: row.number_type ?? null,
    region: row.region ?? row.city ?? null,
    monthlyRentalRate: row.monthly_rental_rate ?? null,
    appId: row.application?.replace(/\/+$/, '').split('/').pop() || null,
    complianceApplicationId: row.compliance_application_id ?? null,
  };
}
