import type { PrismaClient } from '../../../lib/prisma';
import type { MetaOnboardingClient } from './whatsapp-meta-onboarding';
import { assertIanaTimezone } from './whatsapp-meta-onboarding';
import { decryptWhatsAppToken, encryptWhatsAppToken } from './whatsapp-crypto';
import type { WhatsAppAccountCredentials } from './whatsapp-meta';

// Ported from ../d10/backend/services/whatsapp-onboarding/onboarding-service.ts.
// Adapted: clinicId → businessId; D10's owner timezone write and DENTIST WhatsAppContact upsert are
// dropped (chintu has no contact table); adds credentialsFor/businessForPhoneNumberId for send + webhooks.

export class WhatsAppOnboardingConflictError extends Error {
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'WhatsAppOnboardingConflictError';
  }
}

export interface ConnectWhatsAppInput {
  businessId: string;
  userId: string;
  code: string;
  timezone: string;
  wabaId?: string;
  phoneNumberId?: string;
}

export interface WhatsAppAccountView {
  id: string;
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  status: string;
  connectedAt: Date | null;
  disconnectedAt: Date | null;
  tokenExpiresAt: Date | null;
}

const accountSelection = {
  id: true,
  wabaId: true,
  phoneNumberId: true,
  displayPhoneNumber: true,
  verifiedName: true,
  status: true,
  connectedAt: true,
  disconnectedAt: true,
  tokenExpiresAt: true,
} as const;

export type WhatsAppOnboardingService = ReturnType<typeof createWhatsAppOnboardingService>;

export function createWhatsAppOnboardingService(input: {
  prisma: PrismaClient;
  meta: MetaOnboardingClient;
  tokenEncryptionKey: string;
}) {
  const { prisma, meta, tokenEncryptionKey } = input;

  async function connect(connectInput: ConnectWhatsAppInput): Promise<WhatsAppAccountView> {
    assertIanaTimezone(connectInput.timezone);
    const connected = await meta.connect({
      code: connectInput.code,
      requestedWabaId: connectInput.wabaId,
      requestedPhoneNumberId: connectInput.phoneNumberId,
    });

    const assigned = await prisma.whatsAppAccount.findUnique({
      where: { phoneNumberId: connected.phone.id },
      select: { businessId: true },
    });
    if (assigned && assigned.businessId !== connectInput.businessId) {
      throw new WhatsAppOnboardingConflictError(
        'This WhatsApp phone number is already connected to another business',
      );
    }

    await meta.subscribeAndRegister(connected);

    const tokenCiphertext = encryptWhatsAppToken(connected.accessToken, tokenEncryptionKey);
    const now = new Date();
    const metadata = {
      qualityRating: connected.phone.qualityRating ?? null,
      messagingLimitTier: connected.phone.messagingLimitTier ?? null,
    };

    return prisma.$transaction(async (tx) => {
      await tx.whatsAppAccount.updateMany({
        where: {
          businessId: connectInput.businessId,
          status: { in: ['PENDING', 'CONNECTED', 'TOKEN_REVOKED', 'SUSPENDED'] },
          NOT: { phoneNumberId: connected.phone.id },
        },
        data: { status: 'DISCONNECTED', disconnectedAt: now },
      });

      return tx.whatsAppAccount.upsert({
        where: { phoneNumberId: connected.phone.id },
        create: {
          businessId: connectInput.businessId,
          wabaId: connected.wabaId,
          phoneNumberId: connected.phone.id,
          displayPhoneNumber: connected.phone.displayPhoneNumber,
          verifiedName: connected.phone.verifiedName,
          tokenCiphertext,
          tokenExpiresAt: connected.tokenExpiresAt,
          status: 'CONNECTED',
          connectedAt: now,
          metadata,
        },
        update: {
          businessId: connectInput.businessId,
          wabaId: connected.wabaId,
          displayPhoneNumber: connected.phone.displayPhoneNumber,
          verifiedName: connected.phone.verifiedName,
          tokenCiphertext,
          tokenExpiresAt: connected.tokenExpiresAt,
          status: 'CONNECTED',
          connectedAt: now,
          disconnectedAt: null,
          metadata,
        },
        select: accountSelection,
      });
    });
  }

  async function status(businessId: string): Promise<WhatsAppAccountView | null> {
    return prisma.whatsAppAccount.findFirst({
      where: { businessId },
      orderBy: [{ connectedAt: 'desc' }, { updatedAt: 'desc' }],
      select: accountSelection,
    });
  }

  async function disconnect(businessId: string): Promise<{ disconnected: number }> {
    const result = await prisma.whatsAppAccount.updateMany({
      where: { businessId, status: { not: 'DISCONNECTED' } },
      data: { status: 'DISCONNECTED', disconnectedAt: new Date() },
    });
    return { disconnected: result.count };
  }

  /** Decrypted send credentials for the business's connected number, or null. */
  async function credentialsFor(businessId: string): Promise<WhatsAppAccountCredentials | null> {
    if (!(await prisma.business.findUnique({ where: { id: businessId }, select: { id: true } }))) return null;
    const account = await prisma.whatsAppAccount.findFirst({
      where: { businessId, status: 'CONNECTED' },
      orderBy: { connectedAt: 'desc' },
      select: { wabaId: true, phoneNumberId: true, tokenCiphertext: true },
    });
    if (!account) return null;
    return {
      wabaId: account.wabaId,
      phoneNumberId: account.phoneNumberId,
      accessToken: decryptWhatsAppToken(account.tokenCiphertext, tokenEncryptionKey),
    };
  }

  /** Tenant routing for webhooks: Meta's phone_number_id → the business that connected it. */
  async function businessForPhoneNumberId(phoneNumberId: string): Promise<string | null> {
    const account = await prisma.whatsAppAccount.findFirst({
      where: { phoneNumberId, status: 'CONNECTED' },
      select: { businessId: true },
    });
    if (!account) return null;
    const business = await prisma.business.findUnique({
      where: { id: account.businessId },
      select: { id: true },
    });
    return business?.id ?? null;
  }

  return { connect, status, disconnect, credentialsFor, businessForPhoneNumberId };
}
