import makeWASocket, { DisconnectReason, jidNormalizedUser, proto } from 'baileys';
import type { BaileysEventMap, WAMessage } from 'baileys';
import QRCode from 'qrcode';
import type { PrismaClient } from '../../../lib/prisma';
import type { WhatsAppWebSessionStatus } from '../../../generated/prisma/client';
import { usePrismaBaileysAuthState } from './whatsapp-web-auth-store';
import { whatsAppEncryptionKey } from './whatsapp-crypto';
import type { WhatsAppInboundSink } from './whatsapp-sink';

/**
 * WhatsApp Web (linked device) transport via Baileys QR pairing.
 *
 * Ported from ../d10/backend/services/whatsapp-web.service.ts (session lifecycle, QR, restore,
 * disconnect, reconnect) and the inbox/send parts of whatsapp-web-operations.ts. Adapted for
 * d10-lite: tenant is `businessId`; no PostgreSQL advisory-lock lease (single-process SQLite);
 * inbound text goes to MessagesService.recordInbound instead of D10's WhatsAppContact/Conversation
 * tables; delivery acks map to MessagesService.updateStatusByProviderId.
 */

type Socket = ReturnType<typeof makeWASocket>;
type SessionStatus = 'idle' | 'awaiting_scan' | 'connected' | 'disconnected' | 'error';
type Session = {
  status: SessionStatus;
  qrDataUrl: string | null;
  connectedAt: string | null;
  error: string | null;
  stopped?: boolean;
  socket?: Socket;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  connecting?: boolean;
};

export type WhatsAppWebStatus = Pick<Session, 'status' | 'qrDataUrl' | 'connectedAt' | 'error'>;

const DIRECT_JID = /^\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)$/;

function statusFromDatabase(status: WhatsAppWebSessionStatus): SessionStatus {
  if (status === 'CONNECTED') return 'connected';
  if (status === 'DISCONNECTED') return 'disconnected';
  if (status === 'ERROR') return 'error';
  return 'awaiting_scan';
}

/** From D10 whatsapp-web-operations.ts. */
export function phoneJid(phone: string) {
  const digits = phone.replace(/[\s()+-]/g, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) throw new Error('Use a complete international phone number.');
  return `${digits}@s.whatsapp.net`;
}

/** A conversation address: E.164 for phone-number JIDs, the raw JID for privacy (@lid) contacts. */
function addressFor(jid: string, alt?: string | null): string {
  const pn = [jid, alt].find((value) => value?.endsWith('@s.whatsapp.net'));
  if (pn) return `+${jidNormalizedUser(pn).split('@')[0]}`;
  return jidNormalizedUser(jid);
}

/** Recipient JID for an outbound address stored on a conversation. */
export function recipientJid(address: string): string {
  return address.includes('@') ? address : phoneJid(address);
}

/** Message ids are namespaced per business, as in D10 (`waweb:<tenant>:<id>`). */
export const webProviderMessageId = (businessId: string, id: string) => `waweb:${businessId}:${id}`;

/**
 * One business-scoped Baileys socket per process. Long-lived credentials and Signal
 * keys are encrypted in the database; only the short-lived pairing QR remains in
 * memory. This makes restarts safe without exposing credentials to the browser.
 */
export class WhatsAppWebService {
  private readonly sessions = new Map<string, Session>();
  private readonly encryptionKey: string;
  private sink?: WhatsAppInboundSink;
  private pending = Promise.resolve();

  constructor(
    private readonly prisma: PrismaClient,
    encryptionKey = whatsAppEncryptionKey(),
  ) {
    this.encryptionKey = encryptionKey;
  }

  /** Where inbound messages and delivery acks go (the shared MessagesService). */
  setSink(sink: WhatsAppInboundSink): void {
    this.sink = sink;
  }

  isConnected(businessId: string): boolean {
    const session = this.sessions.get(businessId);
    return session?.status === 'connected' && Boolean(session.socket?.user);
  }

  async status(businessId: string): Promise<WhatsAppWebStatus> {
    const live = this.sessions.get(businessId);
    if (live) return this.snapshot(live);
    const stored = await this.prisma.whatsAppWebSession.findUnique({
      where: { businessId },
      select: { status: true, connectedAt: true, lastError: true },
    });
    if (!stored) return { status: 'idle', qrDataUrl: null, connectedAt: null, error: null };
    return {
      status: stored.status === 'CONNECTED' ? 'disconnected' : statusFromDatabase(stored.status),
      qrDataUrl: null,
      connectedAt: stored.connectedAt?.toISOString() ?? null,
      error: stored.lastError,
    };
  }

  async start(businessId: string): Promise<WhatsAppWebStatus> {
    if (!this.encryptionKey) throw new Error('WHATSAPP_ENCRYPTION_KEY is not configured');
    if (!(await this.workspaceAvailable(businessId))) {
      return { status: 'disconnected', qrDataUrl: null, connectedAt: null, error: null };
    }
    const existing = this.sessions.get(businessId);
    if (existing?.connecting) return this.snapshot(existing);
    if (existing?.status === 'awaiting_scan' || existing?.status === 'connected')
      return this.snapshot(existing);
    if (existing?.reconnectTimer) clearTimeout(existing.reconnectTimer);

    const session: Session =
      existing && !existing.stopped
        ? existing
        : { status: 'idle', qrDataUrl: null, connectedAt: null, error: null };
    this.sessions.set(businessId, session);
    await this.connect(businessId, session);
    return this.snapshot(session);
  }

  /** Reconnect every session that was connected before the process restarted. */
  async restore(): Promise<void> {
    if (!this.encryptionKey) return;
    const sessions = await this.prisma.whatsAppWebSession.findMany({
      where: { status: 'CONNECTED' },
      select: { businessId: true },
    });
    await Promise.all(
      sessions.map(({ businessId }) =>
        this.start(businessId).catch((error) => {
          console.error(`[whatsapp-web] failed to restore business ${businessId}`, error);
        }),
      ),
    );
  }

  /** Revoke the paired device and erase its encrypted authentication material. */
  async disconnect(businessId: string): Promise<WhatsAppWebStatus> {
    const live = this.sessions.get(businessId);
    if (live) {
      live.stopped = true;
      if (live.reconnectTimer) clearTimeout(live.reconnectTimer);
      // logout() unlinks the device on the phone; end() alone would only drop the socket.
      await live.socket?.logout().catch(() => live.socket?.end(new Error('WhatsApp Web disconnected')));
    }
    try {
      await this.prisma.$transaction([
        this.prisma.whatsAppWebAuthKey.deleteMany({ where: { session: { businessId } } }),
        this.prisma.whatsAppWebSession.upsert({
          where: { businessId },
          update: { status: 'DISCONNECTED', credsCiphertext: null, connectedAt: null, lastError: null },
          create: { businessId, status: 'DISCONNECTED' },
        }),
      ]);
    } finally {
      this.sessions.delete(businessId);
    }
    return { status: 'disconnected', qrDataUrl: null, connectedAt: null, error: null };
  }

  /** Send a text through the linked device. Returns the namespaced provider message id. */
  async sendText(businessId: string, to: string, text: string): Promise<string> {
    if (!(await this.workspaceAvailable(businessId))) throw new Error('The business is no longer available.');
    const session = this.sessions.get(businessId);
    if (session?.status !== 'connected' || !session.socket?.user)
      throw new Error('The WhatsApp linked device is not connected. Reconnect it and try again.');
    if (!text.trim() || text.length > 4000) throw new Error('Message must contain 1–4000 characters.');
    const sent = await session.socket.sendMessage(recipientJid(to), { text });
    if (!sent?.key.id) throw new Error('WhatsApp accepted the message without returning an id.');
    return webProviderMessageId(businessId, sent.key.id);
  }

  /** Stop sockets without logging out or erasing credentials. */
  async shutdown(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.stopped = true;
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      session.socket?.end(new Error('Chintu is shutting down'));
    }
    this.sessions.clear();
  }

  private snapshot(session: Session): WhatsAppWebStatus {
    return {
      status: session.status,
      qrDataUrl: session.qrDataUrl,
      connectedAt: session.connectedAt,
      error: session.error,
    };
  }

  private async workspaceAvailable(businessId: string): Promise<boolean> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (business) return true;
    const session = this.sessions.get(businessId);
    if (session) {
      session.stopped = true;
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      this.sessions.delete(businessId);
      session.socket?.end(new Error('Chintu business removed'));
    }
    return false;
  }

  private async connect(businessId: string, session: Session): Promise<void> {
    session.connecting = true;
    try {
      if (!(await this.workspaceAvailable(businessId))) return;
      const { state, saveCreds } = await usePrismaBaileysAuthState(
        this.prisma,
        businessId,
        this.encryptionKey,
      );
      if (session.stopped) return;
      const socket = makeWASocket({
        auth: state as never,
        markOnlineOnConnect: false,
        syncFullHistory: false,
      });
      session.socket = socket;
      this.bind(businessId, socket);
      socket.ev.on('creds.update', () => {
        if (!session.stopped && session.socket === socket)
          void this.workspaceAvailable(businessId)
            .then((available) => (available ? saveCreds() : undefined))
            .catch(() => console.error('[whatsapp-web] credential persistence failed'));
      });
      socket.ev.on('connection.update', (update) => {
        if (session.socket === socket)
          void this.workspaceAvailable(businessId)
            .then((available) => (available ? this.handleUpdate(businessId, session, update) : undefined))
            .catch(() => console.error('[whatsapp-web] connection state persistence failed'));
      });
    } catch (error) {
      session.status = 'error';
      session.error = error instanceof Error ? error.message : 'Unable to start WhatsApp Web.';
      await this.persist(businessId, 'ERROR', session.error);
    } finally {
      session.connecting = false;
    }
  }

  /** Inbox wiring, from D10 WhatsAppWebOperations.bind (messages + acks only). */
  private bind(businessId: string, socket: Socket) {
    const queue = (work: () => Promise<unknown>) => {
      this.pending = this.pending
        .then(async () => {
          if (await this.workspaceAvailable(businessId)) await work();
        })
        .then(() => undefined)
        .catch((error) => console.error('[whatsapp-web] inbox persistence failed', error));
    };
    socket.ev.on('messages.upsert', ({ messages, type }) => {
      // 'append' is history/offline catch-up; only live notifications open conversations.
      if (type === 'notify') queue(() => this.messages(businessId, messages));
    });
    socket.ev.on('messages.update', (updates) => queue(() => this.acknowledge(businessId, updates)));
  }

  private async messages(businessId: string, entries: WAMessage[]) {
    if (!this.sink) return;
    for (const entry of entries) {
      const jid = entry.key.remoteJid;
      // Our own sends echo back as fromMe; they are already stored by sendOutbound.
      if (!jid || !entry.key.id || entry.key.fromMe || !DIRECT_JID.test(jid)) continue;
      const body =
        entry.message?.ephemeralMessage?.message ?? entry.message?.viewOnceMessage?.message ?? entry.message;
      const text =
        body?.conversation ||
        body?.extendedTextMessage?.text ||
        body?.imageMessage?.caption ||
        body?.videoMessage?.caption ||
        '';
      const type = body?.imageMessage
        ? 'image'
        : body?.videoMessage
          ? 'video'
          : body?.audioMessage
            ? 'audio'
            : body?.documentMessage
              ? 'document'
              : null;
      const display = text || (type ? `[${type}]` : '');
      if (!display) continue;
      const timestamp = Number(entry.messageTimestamp);
      await this.sink.recordInbound({
        businessId,
        channel: 'WHATSAPP',
        contactPhone: addressFor(jid, entry.key.remoteJidAlt),
        contactName: entry.pushName ?? null,
        body: display.slice(0, 16000),
        providerMessageId: webProviderMessageId(businessId, entry.key.id),
        receivedAt: Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000) : new Date(),
      });
    }
  }

  private async acknowledge(businessId: string, updates: BaileysEventMap['messages.update']) {
    if (!this.sink) return;
    const Status = proto.WebMessageInfo.Status;
    for (const entry of updates) {
      const ack = entry.update.status;
      if (!entry.key.fromMe || !entry.key.id || ack == null) continue;
      const status =
        ack === Status.ERROR
          ? 'FAILED'
          : ack >= Status.READ
            ? 'READ'
            : ack === Status.DELIVERY_ACK
              ? 'DELIVERED'
              : null;
      if (status)
        await this.sink.updateStatusByProviderId(webProviderMessageId(businessId, entry.key.id), status);
    }
  }

  private async handleUpdate(
    businessId: string,
    session: Session,
    update: { connection?: string; qr?: string; lastDisconnect?: { error?: Error } },
  ) {
    if (session.stopped) return;
    if (update.qr) {
      session.status = 'awaiting_scan';
      session.error = null;
      session.qrDataUrl = await QRCode.toDataURL(update.qr, {
        width: 720,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#102a43', light: '#ffffff' },
      });
      await this.persist(businessId, 'QR_PENDING');
    }
    if (update.connection === 'open') {
      session.status = 'connected';
      session.qrDataUrl = null;
      session.connectedAt = new Date().toISOString();
      session.error = null;
      await this.persist(businessId, 'CONNECTED');
      return;
    }
    if (update.connection !== 'close') return;

    const statusCode = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
      ?.output?.statusCode;
    session.socket = undefined;
    session.qrDataUrl = null;
    session.connectedAt = null;
    if (statusCode === DisconnectReason.loggedOut) {
      session.status = 'disconnected';
      session.error = 'This WhatsApp device was logged out. Start again and scan a new QR code.';
      await this.prisma.whatsAppWebAuthKey.deleteMany({ where: { session: { businessId } } });
      await this.prisma.whatsAppWebSession.upsert({
        where: { businessId },
        update: {
          status: 'DISCONNECTED',
          credsCiphertext: null,
          connectedAt: null,
          lastError: session.error,
        },
        create: { businessId, status: 'DISCONNECTED', lastError: session.error },
      });
      return;
    }

    session.status = 'idle';
    await this.persist(businessId, 'QR_PENDING');
    session.reconnectTimer = setTimeout(() => {
      void this.start(businessId);
    }, 1_500);
  }

  private async persist(
    businessId: string,
    status: WhatsAppWebSessionStatus,
    lastError: string | null = null,
  ) {
    const connectedAt = status === 'CONNECTED' ? new Date() : null;
    await this.prisma.whatsAppWebSession.upsert({
      where: { businessId },
      update: { status, connectedAt, lastError },
      create: { businessId, status, connectedAt, lastError },
    });
  }
}
