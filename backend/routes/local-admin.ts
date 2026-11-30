import { randomUUID, timingSafeEqual } from 'node:crypto';
import { json, Router, type Request, type Response } from 'express';
import { getAppEnv } from '../config/app-env';
import { normalizePhone } from '../lib/phone';
import type { PrismaClient } from '../lib/prisma';
import {
  BusinessDeletionBlockedError,
  adminBusinessDeleteInput,
  type createLocalAdminBusinessMutations,
} from '../modules/admin/business-deletion';
import {
  adminDeleteInput,
  AdminMutationError,
  adminNoteEditable,
  adminNoteInput,
  adminNoteVersion,
  adminResourceId,
  adminUserNameInput,
  createLocalAdminNoteMutations,
  ownsBusinessDeleteReason,
  type createLocalAdminUserMutations,
} from '../modules/admin/mutations';
import type { AuditLog } from '../modules/audit';
import { readBusinessReceptionCallMedia } from '../modules/business-agents/post-call-media';
import { businessReceptionCallProvider } from '../modules/business-agents/post-call-store';
import { createAdminReceptionMedia, receptionRecordingId } from '../modules/calling/admin-reception-media';
import { readReceptionCalls } from '../modules/calling/reception-history';
import { receptionProfiles } from '../modules/calling/reception-profile';
import {
  readFinalizedReceptionRecording,
  readReceptionRecordingStatus,
} from '../modules/calling/reception-recording';
import { buildLocalVaultGraph } from '../modules/knowledge-base/local-graph';
import { KnowledgeBaseError, type KnowledgeBaseService } from '../modules/knowledge-base/service';
import type { createCallingReadBridge } from '../modules/mcp-call-bridge';
import { McpDomainError } from '../modules/mcp/contracts';

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const pageSize = 25;
const directoryLimit = 40;
const userSummary = { id: true, email: true, firstName: true, lastName: true, phone: true } as const;
const businessSummary = { id: true, name: true, industry: true } as const;
const userManagementPath = /^\/users\/[\w-]{1,64}$/;
const businessManagementPath = /^\/businesses\/[\w-]{1,64}$/;
const noteManagementPath = /^\/businesses\/[\w-]{1,64}\/note$/;
const transcriptionPath = /^\/(calls|reception-calls)\/[\w-]{1,64}\/transcription$/;
const parseMutationBody = json({ limit: '5mb' });
const callFields = {
  id: true,
  businessId: true,
  direction: true,
  remoteNumber: true,
  fromNumber: true,
  toNumber: true,
  displayName: true,
  status: true,
  provider: true,
  disconnectReason: true,
  createdAt: true,
  startedAt: true,
  answeredAt: true,
  completedAt: true,
  durationSeconds: true,
  events: {
    orderBy: { occurredAt: 'desc' },
    take: 30,
    select: { id: true, type: true, occurredAt: true },
  },
} as const;

function callPage(input: unknown) {
  const page = Number(typeof input === 'string' ? input : 1);
  return Number.isSafeInteger(page) && page >= 1 && page < 80_000_000 ? page : 1;
}

async function userCallScope(prisma: PrismaClient, id: string) {
  const user = await prisma.user.findUnique({
    where: { id },
    select: { phone: true, businessId: true, businesses: { select: { id: true } } },
  });
  if (!user) return null;
  const businessIds = user.businesses.map((business) => business.id);
  if (user.businessId && !businessIds.includes(user.businessId)) businessIds.push(user.businessId);
  const filter = { OR: [{ actorUserId: id }, { businessId: { in: businessIds } }] };
  return { filter, phone: normalizePhone(user.phone)?.e164 ?? null };
}

type ReadCallSummary = NonNullable<ReturnType<typeof createCallingReadBridge>>['getCallSummary'];

interface LocalAdminOptions {
  readOnly?: boolean;
  requireLoopback?: boolean;
  mutations?: {
    users?: ReturnType<typeof createLocalAdminUserMutations>;
    businesses?: ReturnType<typeof createLocalAdminBusinessMutations>;
    notes?: boolean;
  };
  audit?: AuditLog;
  businessMedia?: typeof readBusinessReceptionCallMedia;
}

function adminAuditResource(value: unknown) {
  return typeof value === 'string' && adminResourceId.test(value) ? value : undefined;
}

function adminAuditAction(req: Request) {
  const { method, path } = req;
  if (path === '/directory' && method === 'GET')
    return { action: 'admin.directory.read', targetType: 'directory' };
  if (path === '/calls' && method === 'GET') {
    const businessId = adminAuditResource(req.query.business);
    return {
      action: 'admin.calls.read',
      targetType: businessId ? 'business' : 'user',
      targetId: businessId ?? adminAuditResource(req.query.user),
      businessId,
    };
  }
  if (path === '/reception' && method === 'GET') {
    return {
      action: 'admin.reception.read',
      targetType: 'reception',
      targetId: adminAuditResource(req.query.user),
    };
  }
  if (userManagementPath.test(path)) {
    const action = { GET: 'read', PATCH: 'update', DELETE: 'delete' }[method];
    if (action) return { action: `admin.user.${action}`, targetType: 'user', targetId: path.split('/')[2] };
  }
  const businessPath = /^\/businesses\/([\w-]{1,64})(?:\/(note|graph))?$/.exec(path);
  if (
    businessPath &&
    (method === 'GET' ||
      (method === 'PUT' && businessPath[2] === 'note') ||
      (method === 'DELETE' && !businessPath[2]))
  ) {
    const [, businessId, type] = businessPath;
    const action =
      method === 'DELETE'
        ? 'admin.business.delete'
        : method === 'PUT'
          ? 'admin.knowledge.save'
          : `admin.${type ?? 'business'}.read`;
    return { action, targetType: 'business', targetId: businessId, businessId };
  }
  const callPath = /^\/(?:calls|reception-calls)\/([\w-]{1,64})\/(media|recording|transcription)$/.exec(path);
  if (callPath && (method === 'GET' || (method === 'POST' && callPath[2] === 'transcription'))) {
    const [, targetId, type] = callPath;
    return {
      action: method === 'POST' ? 'admin.call.transcribe' : `admin.call.${type}.read`,
      targetType: 'call',
      targetId,
    };
  }
}

function auditAdminResponse(audit: AuditLog, req: Request, res: Response) {
  const action = adminAuditAction(req);
  if (!action) return;
  const started = performance.now();
  const requestId = randomUUID();
  res.once('finish', () => {
    const status = res.statusCode;
    const name =
      action.action === 'admin.business.delete' && req.body?.force === true
        ? 'admin.business.force_delete'
        : action.action;
    const denied =
      status === 401 ||
      status === 403 ||
      status === 405 ||
      (status === 409 &&
        (action.action === 'admin.user.delete' || action.action === 'admin.business.delete'));
    audit.enqueue({
      ...action,
      action: name,
      source: 'admin',
      outcome: denied ? 'denied' : status >= 400 ? 'failure' : 'success',
      requestId,
      durationMs: Math.round(performance.now() - started),
      errorCode: status >= 400 ? `HTTP_${status}` : undefined,
    });
  });
}

function sendAdminMutationError(res: Response, error: unknown) {
  if (!(error instanceof AdminMutationError || error instanceof KnowledgeBaseError)) throw error;
  const knowledgeCodes: Record<number, string> = {
    400: 'INVALID_NOTE_PATH',
    403: 'NOTE_READ_ONLY',
    409: 'NOTE_CONFLICT',
    413: 'NOTE_TOO_LARGE',
  };
  const code =
    error instanceof AdminMutationError
      ? error.code
      : (knowledgeCodes[error.status] ?? 'ADMIN_REQUEST_FAILED');
  res.status(error.status).json({
    code,
    error: error.message,
    ...(error instanceof BusinessDeletionBlockedError ? { details: error.details } : {}),
  });
}

export function readLocalAdminToken(env = process.env) {
  const token = env.CHINTU_LOCAL_ADMIN_TOKEN?.trim();
  return token && /^[a-zA-Z0-9_-]{32,256}$/.test(token) ? token : undefined;
}

export function localAdminToken(databaseUrl: URL, env = process.env) {
  if (
    env.NODE_ENV === 'production' ||
    getAppEnv(env) !== 'development' ||
    !['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname)
  )
    return;
  return readLocalAdminToken(env);
}

export function createLocalAdminRouter(
  prisma: PrismaClient,
  knowledgeBase: KnowledgeBaseService,
  token: string,
  getCallSummary?: ReadCallSummary,
  {
    readOnly = false,
    requireLoopback = true,
    mutations,
    audit,
    businessMedia = readBusinessReceptionCallMedia,
  }: LocalAdminOptions = {},
) {
  const router = Router();
  const expected = Buffer.from(`Bearer ${token}`);
  const receptionMedia = createAdminReceptionMedia();
  const updateNote = mutations?.notes ? createLocalAdminNoteMutations(knowledgeBase) : undefined;
  const userMutations = mutations?.users;
  const businessMutations = mutations?.businesses;

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const authorization = Buffer.from(req.get('Authorization') ?? '');
    if (
      (requireLoopback && !loopback.has(req.socket.remoteAddress ?? '')) ||
      authorization.length !== expected.length ||
      !timingSafeEqual(authorization, expected)
    ) {
      res.status(404).json({ error: 'Local admin access is unavailable.' });
      return;
    }
    if (audit) auditAdminResponse(audit, req, res);
    const userWrite =
      userMutations && ['PATCH', 'DELETE'].includes(req.method) && userManagementPath.test(req.path);
    const businessWrite =
      businessMutations && req.method === 'DELETE' && businessManagementPath.test(req.path);
    const noteWrite = updateNote && req.method === 'PUT' && noteManagementPath.test(req.path);
    const transcription = !readOnly && req.method === 'POST' && transcriptionPath.test(req.path);
    if (req.method !== 'GET' && !transcription && !userWrite && !businessWrite && !noteWrite) {
      res.status(405).json({
        code: 'ADMIN_WRITES_UNAVAILABLE',
        error: 'This method is unavailable for the local admin route.',
      });
      return;
    }
    if (userWrite || businessWrite || noteWrite) {
      parseMutationBody(req, res, (error?: { status?: number }) => {
        if (!error) next();
        else if (error.status === 413)
          res.status(413).json({ code: 'REQUEST_TOO_LARGE', error: 'The request is too large.' });
        else res.status(400).json({ code: 'INVALID_JSON', error: 'Send a valid JSON request.' });
      });
      return;
    }
    next();
  });

  router.get('/settings', (_req, res) => {
    res.json({
      canManage: Boolean(userMutations || businessMutations || updateNote),
      canAudit: Boolean(audit),
    });
  });

  router.get('/audit', async (req, res) => {
    if (!audit) {
      res.status(404).json({ code: 'AUDIT_UNAVAILABLE', error: 'The audit log is unavailable.' });
      return;
    }
    res.json(await audit.list(req.query));
  });

  router.get('/directory', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
    const match = (contains: string) => ({ contains, mode: 'insensitive' }) as const;
    const nameMatches = q
      ? q.split(/\s+/).map((part) => ({
          OR: [
            { firstName: match(part) },
            { lastName: match(part) },
            { email: match(part) },
            { phone: match(part) },
          ],
        }))
      : [];
    const [users, businesses] = await Promise.all([
      prisma.user.findMany({
        where: { AND: nameMatches },
        select: userSummary,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: directoryLimit + 1,
      }),
      prisma.business.findMany({
        where: q ? { OR: [{ name: match(q) }, { email: match(q) }, { phone: match(q) }] } : {},
        select: businessSummary,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: directoryLimit + 1,
      }),
    ]);
    res.json({
      users: users.slice(0, directoryLimit),
      businesses: businesses.slice(0, directoryLimit),
      moreUsers: users.length > directoryLimit,
      moreBusinesses: businesses.length > directoryLimit,
    });
  });

  router.get('/users/:id', async (req, res) => {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        ...userSummary,
        createdAt: true,
        isVerified: true,
        isPhoneVerified: true,
        business: { select: businessSummary },
        businesses: { orderBy: { name: 'asc' }, select: businessSummary },
        businessMemberships: {
          orderBy: { createdAt: 'desc' },
          select: { role: true, status: true, business: { select: businessSummary } },
        },
      },
    });
    if (!user) {
      res.status(404).json({ code: 'USER_NOT_FOUND', error: 'User was not found.' });
      return;
    }
    const { business, businessMemberships, businesses: owned, ...profile } = user;
    const businesses = new Map<
      string,
      { id: string; name: string; industry: string; relationship: string }
    >();
    for (const membership of businessMemberships) {
      businesses.set(membership.business.id, {
        ...membership.business,
        relationship: `${membership.role} · ${membership.status}`,
      });
    }
    if (business) businesses.set(business.id, { ...business, relationship: 'Primary business' });
    for (const item of owned) businesses.set(item.id, { ...item, relationship: 'Owner' });
    res.json({
      user: profile,
      businesses: [...businesses.values()],
      management: {
        canEdit: Boolean(userMutations),
        canDelete: Boolean(userMutations && owned.length === 0),
        deleteCode: owned.length ? 'USER_OWNS_BUSINESS' : undefined,
        deleteReason: owned.length ? ownsBusinessDeleteReason : undefined,
      },
    });
  });

  if (userMutations) {
    router.patch('/users/:id', async (req, res) => {
      const input = adminUserNameInput.safeParse(req.body);
      if (!input.success) {
        res.status(400).json({
          code: 'INVALID_USER_NAMES',
          error: 'Enter first and last names of up to 100 characters each.',
        });
        return;
      }
      try {
        const user = await userMutations.updateNames(req.params.id, input.data);
        res.json({ user });
      } catch (error) {
        sendAdminMutationError(res, error);
      }
    });

    router.delete('/users/:id', async (req, res) => {
      const input = adminDeleteInput.safeParse(req.body);
      if (!input.success || input.data.confirmation !== req.params.id) {
        res.status(400).json({
          code: 'DELETE_CONFIRMATION_REQUIRED',
          error: 'Confirm the ID of the user you want to delete.',
        });
        return;
      }
      try {
        await userMutations.deleteUser(req.params.id);
        res.json({ deleted: true });
      } catch (error) {
        sendAdminMutationError(res, error);
      }
    });
  }

  router.get('/businesses/:id', async (req, res) => {
    const business = await prisma.business.findUnique({
      where: { id: req.params.id },
      select: {
        ...businessSummary,
        address: true,
        about: true,
        email: true,
        phone: true,
        website: true,
        createdAt: true,
        user: { select: userSummary },
      },
    });
    if (!business) {
      res.status(404).json({ error: 'Business was not found.' });
      return;
    }
    const [notes, entries, deleteDetails] = await Promise.all([
      knowledgeBase.listNotes(business.id),
      prisma.businessKnowledgeEntry.findMany({
        where: { businessId: business.id },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: 101,
        select: {
          id: true,
          title: true,
          kind: true,
          content: true,
          visibility: true,
          active: true,
          version: true,
          updatedAt: true,
        },
      }),
      businessMutations?.deletionBlockers(business.id).catch(() => null),
    ]);
    res.json({
      business,
      notes,
      entries: entries.slice(0, 100),
      moreEntries: entries.length > 100,
      management: {
        canEditNotes: Boolean(updateNote),
        canDelete: deleteDetails?.length === 0,
        canForceDelete: Boolean(businessMutations),
        deleteCode: deleteDetails
          ? deleteDetails.length
            ? 'BUSINESS_HAS_DEPENDENCIES'
            : null
          : 'BUSINESS_DELETE_UNAVAILABLE',
        deleteDetails: deleteDetails ?? [],
      },
    });
  });

  if (businessMutations) {
    router.delete('/businesses/:id', async (req, res) => {
      const input = adminBusinessDeleteInput.safeParse(req.body);
      if (!input.success || input.data.confirmation !== req.params.id) {
        res.status(400).json({
          code: 'DELETE_CONFIRMATION_REQUIRED',
          error: 'Confirm the ID of the business you want to delete.',
        });
        return;
      }
      try {
        await businessMutations.deleteBusiness(req.params.id, { force: input.data.force });
        res.json({ deleted: true });
      } catch (error) {
        sendAdminMutationError(res, error);
      }
    });
  }

  router.get('/businesses/:id/graph', async (req, res) => {
    const business = await prisma.business.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!business) {
      res.status(404).json({ error: 'Business was not found.' });
      return;
    }
    res.json(await buildLocalVaultGraph(knowledgeBase.store, business.id));
  });

  router.get('/businesses/:id/note', async (req, res) => {
    const business = await prisma.business.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!business) {
      res.status(404).json({ error: 'Business was not found.' });
      return;
    }
    try {
      const note = await knowledgeBase.getNote(business.id, req.query.path);
      if (!note) {
        res.status(404).json({ error: 'Note was not found.' });
        return;
      }
      res.json({
        note: {
          path: note.path,
          markdown: note.markdown,
          version: adminNoteVersion(note.markdown),
          editable: Boolean(updateNote && adminNoteEditable(note.path)),
        },
      });
    } catch (error) {
      sendAdminMutationError(res, error);
    }
  });

  if (updateNote) {
    router.put('/businesses/:id/note', async (req, res) => {
      const input = adminNoteInput.safeParse(req.body);
      if (!input.success) {
        res.status(400).json({
          code: 'INVALID_NOTE',
          error: 'Send a note path, Markdown and the version from the last read.',
        });
        return;
      }
      const business = await prisma.business.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!business) {
        res.status(404).json({ code: 'BUSINESS_NOT_FOUND', error: 'Business was not found.' });
        return;
      }
      try {
        const path = await updateNote(business.id, input.data);
        const { markdown } = input.data;
        res.json({ note: { path, markdown, version: adminNoteVersion(markdown), editable: true } });
      } catch (error) {
        sendAdminMutationError(res, error);
      }
    });
  }

  router.get('/calls', async (req, res) => {
    const { user, business } = req.query;
    if ((typeof user === 'string') === (typeof business === 'string')) {
      res.status(400).json({ error: 'Select a user or a business.' });
      return;
    }
    const userScope = typeof user === 'string' ? await userCallScope(prisma, user) : null;
    if (typeof user === 'string' && !userScope) {
      res.status(404).json({ error: 'User was not found.' });
      return;
    }
    const filter = userScope?.filter ?? { businessId: String(business) };
    const page = callPage(req.query.page);
    const calls = await prisma.call.findMany({
      where: filter,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
      select: callFields,
    });
    const pageCalls = calls.slice(0, pageSize);
    const businesses = await prisma.business.findMany({
      where: { id: { in: [...new Set(pageCalls.map((call) => call.businessId))] } },
      select: { id: true, name: true },
    });
    const businessNames = new Map(businesses.map((entry) => [entry.id, entry.name]));
    res.json({
      calls: pageCalls.map((call) => ({ ...call, businessName: businessNames.get(call.businessId) ?? null })),
      more: calls.length > pageSize,
      page,
    });
  });

  router.get('/reception', async (req, res) => {
    const { number: input, user } = req.query;
    const userScope = typeof user === 'string' ? await userCallScope(prisma, user) : null;
    if (typeof user === 'string' && (!userScope || !userScope.phone)) {
      res.status(404).json({ error: 'This user has no saved caller number.' });
      return;
    }
    const parsed = typeof input === 'string' && input.length <= 64 ? normalizePhone(input, null) : null;
    const number = userScope?.phone ?? (parsed && !parsed.ext ? parsed.e164 : null);
    if (!number) {
      res.status(400).json({ error: 'Enter a phone number with its country code, starting with +.' });
      return;
    }
    const [profile, ids] = await Promise.all([receptionProfiles.get(number), readReceptionCalls(number)]);
    const page = callPage(req.query.page);
    const excluded = new Set<string>();
    if (userScope) {
      for (let offset = 0; offset < ids.length; offset += 500) {
        const linkedCalls = await prisma.call.findMany({
          where: { ...userScope.filter, providerCallId: { in: ids.slice(offset, offset + 500) } },
          select: { providerCallId: true },
        });
        for (const linked of linkedCalls) if (linked.providerCallId) excluded.add(linked.providerCallId);
      }
    }
    const visible = ids
      .map((id, index) => ({ id, ordinal: index + 1 }))
      .filter(({ id }) => !excluded.has(id));
    const end = Math.max(0, visible.length - (page - 1) * pageSize);
    const start = Math.max(0, end - pageSize);
    const calls = await Promise.all(
      visible
        .slice(start, end)
        .reverse()
        .map(async (call) => ({
          ...call,
          recording: (await readReceptionRecordingStatus(call.id)) ?? null,
        })),
    );
    res.json({
      number,
      profile: profile
        ? {
            name: profile.name ?? null,
            location: profile.location ?? null,
            handoffStatus: profile.handoff?.status ?? null,
          }
        : null,
      calls,
      callCount: visible.length,
      more: start > 0,
      page,
    });
  });

  async function resolveMediaCall(kind: string, id: string) {
    if (kind === 'reception-calls')
      return receptionRecordingId.test(id) ? { recordingId: id, call: null } : null;
    if (kind !== 'calls' || !/^[\w-]{1,64}$/.test(id)) return null;
    const call = await prisma.call.findUnique({
      where: { id },
      select: { id: true, businessId: true, provider: true, providerCallId: true, recordingObjectKey: true },
    });
    if (!call) return null;
    const recordingId =
      call.provider !== businessReceptionCallProvider &&
      call.providerCallId &&
      receptionRecordingId.test(call.providerCallId)
        ? call.providerCallId
        : null;
    return { recordingId, call };
  }

  router.get('/:kind/:id/media', async (req, res) => {
    const match = await resolveMediaCall(req.params.kind, req.params.id);
    if (!match) {
      res.status(404).json({ error: 'Call was not found.' });
      return;
    }
    if (match.call?.provider === businessReceptionCallProvider) {
      const { report, audio } = await businessMedia(prisma, {
        businessId: match.call.businessId,
        callId: match.call.id,
      });
      res.json({
        audioAvailable: Boolean(audio),
        audioReason: null,
        canTranscribe: false,
        transcript: report?.receipt ?? null,
        transcriptReason: null,
        postCallStatus: report && {
          consent: report.consentStatus,
          capture: report.captureStatus,
          processing: report.jobStatus,
        },
      });
      return;
    }
    const media = match.recordingId ? await receptionMedia.read(match.recordingId) : null;
    const bridge =
      !media?.transcript && match.call
        ? await getCallSummary?.(prisma, match.call.businessId, match.call.id)
        : undefined;
    res.json({
      audioAvailable: Boolean(media),
      audioReason: match.call?.recordingObjectKey
        ? 'Recording playback is unavailable from this provider.'
        : null,
      canTranscribe: Boolean(
        !readOnly &&
        media &&
        receptionMedia.canTranscribe &&
        !media.transcript &&
        bridge?.summary_status !== 'available',
      ),
      transcript:
        media?.transcript ??
        (bridge?.summary_status === 'available'
          ? {
              summary: bridge.summary,
              transcript: bridge.transcript,
              source: bridge.source,
              truncated: bridge.truncated,
            }
          : null),
      transcriptReason:
        media && readOnly && !media.transcript && bridge?.summary_status !== 'available'
          ? 'This recording has no saved transcript. Transcription is unavailable in read-only mode.'
          : media && !receptionMedia.canTranscribe
            ? 'OpenRouter is required to transcribe this recording.'
            : bridge?.summary_status === 'unavailable'
              ? bridge.reason
              : null,
    });
  });

  router.get('/:kind/:id/recording', async (req, res) => {
    const match = await resolveMediaCall(req.params.kind, req.params.id);
    const recording =
      match?.call?.provider === businessReceptionCallProvider
        ? (
            await businessMedia(prisma, {
              businessId: match.call.businessId,
              callId: match.call.id,
            })
          ).audio
        : match?.recordingId
          ? await readFinalizedReceptionRecording(match.recordingId)
          : null;
    if (!recording || !(await recording.isCurrent())) {
      res.status(404).json({ error: 'This recording is unavailable.' });
      return;
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('audio/wav').send(recording.wav);
  });

  router.post('/:kind/:id/transcription', async (req, res) => {
    const match = await resolveMediaCall(req.params.kind, req.params.id);
    if (!match?.recordingId) {
      res.status(404).json({ error: 'This recording is unavailable.' });
      return;
    }
    if (!receptionMedia.canTranscribe) {
      res.status(503).json({ error: 'OpenRouter is required to transcribe this recording.' });
      return;
    }
    try {
      const transcript = await receptionMedia.generate(match.recordingId);
      if (!transcript) res.status(404).json({ error: 'This recording is unavailable.' });
      else res.json({ transcript });
    } catch (error) {
      if (error instanceof McpDomainError && error.code === 'NOT_FOUND')
        res.status(404).json({ error: 'This recording is unavailable.' });
      else res.status(502).json({ error: 'Transcription could not be completed. Try again.' });
    }
  });

  return router;
}
