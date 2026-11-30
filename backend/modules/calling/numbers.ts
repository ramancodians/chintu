/**
 * Business phone numbers: status, inventory search, purchase and release.
 *
 * Reference: D10 backend/routes/clinics.ts
 *   - `GET  /:clinicId/calling-settings/number`           → getNumberStatus
 *   - `POST /:clinicId/calling-settings/number/activate`  → purchaseNumber (402
 *     CALLING_SUBSCRIPTION_REQUIRED unless entitled, then provision + persist the number)
 * and D10 backend/services/livekit-plivo-provisioner.ts `provisionLiveKitCallingNumber` (KYC →
 * rent → record `rentedNumber` on failure so a retry never rents twice). D10 picks the first
 * inventory number itself; Chintu lets the owner pick from a search. Tenancy is the server-resolved
 * businessId; the client only ever sends the number it chose.
 */
import { Prisma } from '../../generated/prisma/client';
import type { BusinessPhoneNumber, PrismaClient } from '../../generated/prisma/client';
import { cacheKeys, del as cacheDel } from '../../lib/cache';
import { getBusinessPlanEntitlement } from '../payments';
import {
  companyNumberConfig,
  DEFAULT_NUMBER_COUNTRY,
  DEFAULT_NUMBER_TYPE,
  isCompanyNumberBusiness,
  LIVE_NUMBER_RELEASES,
  NUMBER_SEARCH_LIMIT,
} from './numbers.config';
import {
  plivoConfig,
  releaseNumber,
  rentNumber,
  searchNumbers,
  verifyCompanyNumberApplications,
  type AvailableNumber,
  type NumberType,
} from './providers/plivo-numbers';

export class PhoneNumberError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PhoneNumberError';
  }
}

const PLAN_REQUIRED = () =>
  new PhoneNumberError(402, 'PAID_PLAN_REQUIRED', 'A paid plan is required to buy a phone number.');

export function phoneNumberView(row: BusinessPhoneNumber) {
  return {
    phoneNumber: row.phoneNumber,
    status: row.status,
    country: row.country,
    numberType: row.numberType,
    region: row.region,
    monthlyRentalRate: row.monthlyRentalRate,
    assignedAt: (row.activatedAt ?? row.createdAt).toISOString(),
  };
}

export interface PhoneNumberServiceOptions {
  env?: NodeJS.ProcessEnv;
  /** Override for tests; live purchases are enabled by D10_LITE_LIVE_NUMBER_PURCHASES. */
  livePurchases?: boolean;
}

export class PhoneNumberService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly livePurchases: boolean;

  constructor(
    private readonly prisma: PrismaClient,
    options: PhoneNumberServiceOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.livePurchases = options.livePurchases ?? this.env.D10_LITE_LIVE_NUMBER_PURCHASES === 'true';
  }

  private config() {
    try {
      return plivoConfig(this.env);
    } catch {
      throw new PhoneNumberError(503, 'NUMBERS_UNAVAILABLE', 'Phone numbers are not available right now.');
    }
  }

  private async requirePaid(businessId: string) {
    const entitlement = await getBusinessPlanEntitlement(this.prisma, businessId);
    if (!entitlement.canProvisionNumber) throw PLAN_REQUIRED();
    return entitlement;
  }

  async getNumberStatus(businessId: string) {
    const [entitlement, row] = await Promise.all([
      getBusinessPlanEntitlement(this.prisma, businessId),
      this.prisma.businessPhoneNumber.findUnique({ where: { businessId } }),
    ]);
    const company = isCompanyNumberBusiness(businessId, this.env);
    return {
      number: row ? phoneNumberView(row) : null,
      entitlement: {
        paid: entitlement.paid,
        planId: entitlement.planId,
        paidThrough: entitlement.paidThrough?.toISOString() ?? null,
        canProvisionNumber: entitlement.canProvisionNumber,
      },
      provisioningMode: company ? 'company' : 'customer',
      purchasesEnabled:
        company &&
        this.livePurchases &&
        !!companyNumberConfig(this.env) &&
        !!this.env.PLIVO_AUTH_ID?.trim() &&
        !!this.env.PLIVO_AUTH_TOKEN?.trim(),
    };
  }

  /** Read-only Plivo inventory search; paid businesses only (keeps free accounts off the provider API). */
  async search(
    businessId: string,
    input: { country?: string; type?: NumberType; pattern?: string; region?: string; limit?: number },
  ): Promise<AvailableNumber[]> {
    await this.requirePaid(businessId);
    const config = this.config();
    try {
      return await searchNumbers(config, {
        country: (input.country ?? DEFAULT_NUMBER_COUNTRY).toUpperCase(),
        type: input.type ?? DEFAULT_NUMBER_TYPE,
        pattern: input.pattern,
        region: input.region,
        limit: Math.min(input.limit ?? NUMBER_SEARCH_LIMIT, NUMBER_SEARCH_LIMIT),
      });
    } catch (error) {
      console.error('[calling/numbers] search failed', error);
      throw new PhoneNumberError(502, 'NUMBER_SEARCH_FAILED', 'Numbers could not be loaded. Please retry.');
    }
  }

  async purchase(
    businessId: string,
    userId: string,
    input: { phoneNumber: string; country?: string; type?: NumberType },
  ) {
    await this.requirePaid(businessId);

    // Repeating a successful purchase must never rent a second number (D10 clinics.ts /kyc).
    const existing = await this.prisma.businessPhoneNumber.findUnique({ where: { businessId } });
    if (existing?.status === 'ACTIVE') return { number: phoneNumberView(existing), created: false };
    if (existing)
      throw new PhoneNumberError(
        409,
        'NUMBER_SETUP_INCOMPLETE',
        'This business already has a number being set up. Contact support before retrying.',
      );

    if (!isCompanyNumberBusiness(businessId, this.env))
      throw new PhoneNumberError(
        409,
        'NUMBER_KYC_REQUIRED',
        'This business needs its own carrier approval before buying a number.',
      );
    if (!this.livePurchases)
      throw new PhoneNumberError(
        503,
        'NUMBER_PURCHASE_DISABLED',
        'Chintu number purchasing is awaiting activation.',
      );
    const registration = companyNumberConfig(this.env);
    if (!registration)
      throw new PhoneNumberError(
        503,
        'NUMBER_SETUP_UNAVAILABLE',
        'Chintu number purchasing is awaiting carrier setup.',
      );

    const country = DEFAULT_NUMBER_COUNTRY;
    const type = DEFAULT_NUMBER_TYPE;
    const digits = input.phoneNumber.replace(/^\+/, '');
    if (
      (input.country ?? country).toUpperCase() !== country ||
      (input.type && input.type !== type && input.type !== 'local') ||
      !/^91[1-9]\d{9}$/.test(digits)
    )
      throw new PhoneNumberError(
        400,
        'NUMBER_TYPE_UNSUPPORTED',
        'Pick an Indian local voice number shown in the list.',
      );
    const config = this.config();

    // Look up the selected Indian number by its national digits, then match the complete E.164 number.
    const chosen = (
      await searchNumbers(config, {
        country,
        type,
        pattern: digits.slice(2),
        limit: 5,
      }).catch((error: unknown) => {
        console.error('[calling/numbers] availability check failed', error);
        throw new PhoneNumberError(502, 'NUMBER_SEARCH_FAILED', 'Numbers could not be loaded. Please retry.');
      })
    ).find((row) => row.voiceEnabled && row.number === `+${digits}`);
    if (!chosen)
      throw new PhoneNumberError(
        409,
        'NUMBER_UNAVAILABLE',
        'That number is no longer available. Pick another.',
      );

    try {
      await verifyCompanyNumberApplications(config, registration);
    } catch {
      throw new PhoneNumberError(
        503,
        'NUMBER_SETUP_UNAVAILABLE',
        'The carrier approval or number routing could not be verified.',
      );
    }
    const { complianceApplicationId, appId } = registration;

    // Reserve the number for this business first: the unique businessId/phoneNumber columns stop a
    // concurrent second purchase before any money is spent.
    let row: BusinessPhoneNumber;
    try {
      row = await this.prisma.businessPhoneNumber.create({
        data: {
          businessId,
          phoneNumber: chosen.number,
          provider: 'plivo',
          country,
          numberType: chosen.type ?? type,
          region: chosen.region ?? chosen.city,
          status: 'PROVISIONING',
          monthlyRentalRate: chosen.monthlyRentalRate,
          providerAppId: appId,
          purchasedByUserId: userId,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const current = await this.prisma.businessPhoneNumber.findUnique({ where: { businessId } });
        if (current?.status === 'ACTIVE') return { number: phoneNumberView(current), created: false };
        if (current)
          throw new PhoneNumberError(
            409,
            'NUMBER_SETUP_INCOMPLETE',
            'This business already has a number being set up. Contact support before retrying.',
          );
        throw new PhoneNumberError(
          409,
          'NUMBER_UNAVAILABLE',
          'That number is no longer available. Pick another.',
        );
      }
      throw error;
    }

    try {
      const rented = await rentNumber(config, chosen.number, { complianceApplicationId, appId });
      row = await this.prisma.businessPhoneNumber.update({
        where: { id: row.id },
        data: { phoneNumber: rented, status: 'ACTIVE', activatedAt: new Date() },
      });
      await cacheDel(cacheKeys.callNumberRoute(chosen.number), cacheKeys.callNumberRoute(rented));
      return { number: phoneNumberView(row), created: true };
    } catch (error) {
      console.error('[calling/numbers] purchase failed', error);
      // Unknown whether Plivo rented it: keep the row as FAILED so support reconciles before a retry.
      await this.prisma.businessPhoneNumber.update({ where: { id: row.id }, data: { status: 'FAILED' } });
      throw new PhoneNumberError(
        502,
        'NUMBER_PURCHASE_FAILED',
        'Number setup did not finish. Contact support before retrying.',
      );
    }
  }

  async release(businessId: string) {
    const row = await this.prisma.businessPhoneNumber.findUnique({ where: { businessId } });
    if (!row) throw new PhoneNumberError(404, 'NO_NUMBER', 'This business has no phone number.');
    if (!LIVE_NUMBER_RELEASES) {
      console.info('[calling/numbers] DRY RUN: would send DELETE /Number/{number}/', { businessId });
      throw new PhoneNumberError(503, 'NUMBER_PURCHASE_DISABLED', 'Number changes are not enabled yet.');
    }
    // A PROVISIONING/FAILED row may or may not be rented on Plivo; support reconciles it by hand.
    if (row.status !== 'ACTIVE')
      throw new PhoneNumberError(409, 'NUMBER_SETUP_INCOMPLETE', 'Contact support to release this number.');
    try {
      await releaseNumber(this.config(), row.phoneNumber);
    } catch (error) {
      console.error('[calling/numbers] release failed', error);
      throw new PhoneNumberError(
        502,
        'NUMBER_RELEASE_FAILED',
        'The number could not be released. Please retry.',
      );
    }
    await this.prisma.businessPhoneNumber.delete({ where: { id: row.id } });
    await cacheDel(cacheKeys.callNumberRoute(row.phoneNumber));
    return { released: true };
  }
}
