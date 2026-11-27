import { BufferJSON, initAuthCreds, proto } from 'baileys';
import type { PrismaClient } from '../../../lib/prisma';
import { decryptWhatsAppWebAuth, encryptWhatsAppWebAuth } from './whatsapp-crypto';

// Ported verbatim from ../d10/backend/services/whatsapp-web-auth-store.ts (clinicId → businessId).

/** Baileys AuthenticationState backed by encrypted session credentials and keys. */
export async function usePrismaBaileysAuthState(
  prisma: PrismaClient,
  businessId: string,
  encryptionKey: string,
) {
  const session = await prisma.whatsAppWebSession.upsert({
    where: { businessId },
    update: {},
    create: { businessId, status: 'QR_PENDING' },
    select: { id: true, credsCiphertext: true },
  });
  const creds = session.credsCiphertext
    ? JSON.parse(decryptWhatsAppWebAuth(session.credsCiphertext, encryptionKey), BufferJSON.reviver)
    : initAuthCreds();

  const encode = (value: unknown) =>
    encryptWhatsAppWebAuth(JSON.stringify(value, BufferJSON.replacer), encryptionKey);
  const decode = (value: string) =>
    JSON.parse(decryptWhatsAppWebAuth(value, encryptionKey), BufferJSON.reviver);

  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          const rows = await prisma.whatsAppWebAuthKey.findMany({
            where: { sessionId: session.id, category: type, keyId: { in: ids } },
            select: { keyId: true, ciphertext: true },
          });
          const found = new Map(rows.map((row) => [row.keyId, decode(row.ciphertext)]));
          const data: Record<string, unknown> = {};
          ids.forEach((id) => {
            let value = found.get(id);
            if (type === 'app-state-sync-key' && value)
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            if (value) data[id] = value;
          });
          return data;
        },
        set: async (data: Record<string, Record<string, unknown>>) => {
          const writes: Promise<unknown>[] = [];
          for (const [category, entries] of Object.entries(data)) {
            for (const [keyId, value] of Object.entries(entries)) {
              if (value == null) {
                writes.push(
                  prisma.whatsAppWebAuthKey.deleteMany({ where: { sessionId: session.id, category, keyId } }),
                );
              } else {
                writes.push(
                  prisma.whatsAppWebAuthKey.upsert({
                    where: { sessionId_category_keyId: { sessionId: session.id, category, keyId } },
                    update: { ciphertext: encode(value) },
                    create: { sessionId: session.id, category, keyId, ciphertext: encode(value) },
                  }),
                );
              }
            }
          }
          await Promise.all(writes);
        },
      },
    },
    saveCreds: async () => {
      await prisma.whatsAppWebSession.update({
        where: { id: session.id },
        data: { credsCiphertext: encode(creds) },
      });
    },
  };
}
