/**
 * The onboarding checklist the Data Gatherer drives to 100%. Computed from the existing models (business, services,
 * staff, customers, WhatsApp, website, brand kit, billing, MCP grants); owner answers from calls only fill the gaps
 * that have no structured home yet (stored in GathererState.answers). Every item says plainly why it is needed.
 */
import type { PrismaClient, Prisma } from '../../generated/prisma/client';
import { getIndustry } from '../../../shared/industries';
import { resolveMcpConfig } from '../mcp/config';
import { imageStore } from '../image-maker/store';

type Db = PrismaClient | Prisma.TransactionClient;

export type ItemStatus = 'missing' | 'partial' | 'done';

export const CHECKLIST_ITEMS = [
  'business_name',
  'address_location',
  'business_type',
  'services_catalogue',
  'hours',
  'staff',
  'customers',
  'contact_upload',
  'whatsapp',
  'messages_history',
  'email',
  'website',
  'brand_kit',
  'payments',
  'permissions',
] as const;
export type ChecklistItemId = (typeof CHECKLIST_ITEMS)[number];

export interface ItemDefinition {
  id: ChecklistItemId;
  label: string;
  /** Plain "why we need it" line, said to the owner before the ask. */
  why: string;
  /** Hinglish ask the agent uses on calls/WhatsApp. */
  ask: string;
  /** Whether the owner can simply say the answer on a call (vs. a connect/upload flow in the app). */
  voiceAnswerable: boolean;
  /** In-app path for the real connect/consent flow (grants are never collected by voice). */
  linkPath?: string;
}

export const ITEM_DEFINITIONS: Record<ChecklistItemId, ItemDefinition> = {
  business_name: {
    id: 'business_name',
    label: 'Business name',
    why: 'taaki har message, booking aur website par aapka sahi naam jaaye',
    ask: 'Aapke business ka poora naam kya hai?',
    voiceAnswerable: true,
  },
  address_location: {
    id: 'address_location',
    label: 'Address and Google location',
    why: 'taaki customers ko sahi address aur Google Maps link bhej sakun, aur aapka Google listing data jod sakun',
    ask: 'Aapke business ka address batao. Google Maps par kis naam se dikhta hai?',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=1',
  },
  business_type: {
    id: 'business_type',
    label: 'What the business does (industry template)',
    why: 'taaki Chintu ke saare agents aapki industry ki bhasha aur kaam samjhein',
    ask: 'Aapka business karta kya hai? Kis tarah ke customers aate hain?',
    voiceAnswerable: true,
  },
  services_catalogue: {
    id: 'services_catalogue',
    label: 'Services, catalogue and prices',
    why: 'taaki customer pooche to main sahi service aur price bata sakun aur booking le sakun',
    ask: 'Aapki top services kaun si hain, aur har ek ka price kya hai?',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=2',
  },
  hours: {
    id: 'hours',
    label: 'Opening hours',
    why: 'taaki bookings sirf tab lun jab aap khule ho',
    ask: 'Aap kis din kitne baje se kitne baje tak khule rehte ho?',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=2',
  },
  staff: {
    id: 'staff',
    label: 'Staff',
    why: 'taaki har booking sahi insaan ko assign ho aur unki chhutti ka dhyan rahe',
    ask: 'Aapke saath kaun kaun kaam karta hai? Unke naam aur role batao.',
    voiceAnswerable: true,
  },
  customers: {
    id: 'customers',
    label: 'Customers list',
    why: 'taaki aapke regular customers ko pehchaan kar unhe priority aur reminders de sakun',
    ask: 'Aapke top 10 customers kaun hain?',
    voiceAnswerable: true,
  },
  contact_upload: {
    id: 'contact_upload',
    label: 'Contact list upload',
    why: 'taaki purane customers ko wapas laane ke offers aur reminders bhej sakun (sirf aapki permission se)',
    ask: 'Apni customer contact list app mein upload kar do, main link bhej deta hoon.',
    voiceAnswerable: false,
    linkPath: '/onboarding',
  },
  whatsapp: {
    id: 'whatsapp',
    label: 'WhatsApp connection',
    why: 'taaki aapke customers ko booking reminders aur replies main khud bhej sakun',
    ask: 'Apna WhatsApp connect kar do. Main link bhej raha hoon, wahan QR scan karna hai.',
    voiceAnswerable: false,
    linkPath: '/onboarding?step=4&feature=whatsapp',
  },
  messages_history: {
    id: 'messages_history',
    label: 'Messages history access',
    why: 'taaki purani baatcheet padhkar customers ke sawaalon ke sahi jawab de sakun',
    ask: 'WhatsApp connect hone ke baad purane messages sync hone do, taaki main context samajh sakun.',
    voiceAnswerable: false,
    linkPath: '/onboarding?step=4&feature=whatsapp',
  },
  email: {
    id: 'email',
    label: 'Business email',
    why: 'taaki invoices, receipts aur important updates email par bhi bhej sakun',
    ask: 'Aapka business email kya hai?',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=1',
  },
  website: {
    id: 'website',
    label: 'Website',
    why: 'taaki customers online aapko dhoondh kar seedha booking kar sakein',
    ask: 'Aapki website hai? Nahi hai to main ek free page bana deta hoon, bas publish karna hai.',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=4&feature=website',
  },
  brand_kit: {
    id: 'brand_kit',
    label: 'Brand kit',
    why: 'taaki posters, posts aur messages aapke logo aur colours mein banaun',
    ask: 'Apna logo aur brand colours app mein daal do, link bhej raha hoon.',
    voiceAnswerable: false,
    linkPath: '/onboarding?step=4&feature=social_content',
  },
  payments: {
    id: 'payments',
    label: 'Payment setup',
    why: 'taaki Chintu ke paid features chalu rahein aur customers ko payment link bhej sakun',
    ask: 'Aap customers se payment kaise lete ho, UPI, cash ya card? Aur Chintu ka plan app mein activate kar lo.',
    voiceAnswerable: true,
    linkPath: '/onboarding?step=3',
  },
  permissions: {
    id: 'permissions',
    label: 'Permissions and scopes granted',
    why: 'taaki aap Claude ya ChatGPT se bhi apna business chala sako, sirf unhi cheezon ki permission jo aap do',
    ask: 'App mein jaakar Claude ya ChatGPT connect kar lo, aur jo permissions theek lagein wahi do.',
    voiceAnswerable: false,
    linkPath: '/onboarding',
  },
};

export interface ChecklistItem {
  id: ChecklistItemId;
  label: string;
  status: ItemStatus;
  /** Where the status came from (table/field or "owner (call)"). */
  source: string;
  why: string;
  ask: string;
  voiceAnswerable: boolean;
  link: string | null;
  detail?: string;
}

export interface Checklist {
  items: ChecklistItem[];
  doneCount: number;
  total: number;
  percent: number;
  complete: boolean;
}

export interface StoredAnswer {
  value: string;
  source: string;
  at: string;
}
export type Answers = Partial<Record<ChecklistItemId, StoredAnswer>>;

export function readAnswers(value: unknown): Answers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Answers = {};
  for (const id of CHECKLIST_ITEMS) {
    const entry = (value as Record<string, unknown>)[id] as Partial<StoredAnswer> | undefined;
    if (entry && typeof entry.value === 'string' && entry.value.trim())
      out[id] = { value: entry.value, source: String(entry.source ?? 'owner'), at: String(entry.at ?? '') };
  }
  return out;
}

export function itemLink(id: ChecklistItemId): string | null {
  const path = ITEM_DEFINITIONS[id].linkPath;
  return path ? `${resolveMcpConfig().appUrl}${path}` : null;
}

type Computed = { status: ItemStatus; source: string; detail?: string };

export async function computeChecklist(db: Db, businessId: string, answersJson: unknown): Promise<Checklist> {
  const answers = readAnswers(answersJson);
  const now = new Date();
  const [
    business,
    services,
    pricedServices,
    settings,
    weeklyHours,
    staff,
    customers,
    customersWithPhone,
    waAccount,
    waPending,
    waWeb,
    waConversations,
    site,
    features,
    plan,
    grants,
  ] = await Promise.all([
    db.business.findUnique({
      where: { id: businessId },
      select: {
        name: true,
        address: true,
        placeId: true,
        lat: true,
        industry: true,
        about: true,
        email: true,
        website: true,
        brandColor: true,
        publicLogoUrl: true,
      },
    }),
    db.service.count({ where: { businessId, active: true } }),
    db.service.count({ where: { businessId, active: true, priceAmount: { not: null } } }),
    db.businessSettings.findUnique({ where: { businessId }, select: { hoursConfiguredAt: true } }),
    db.businessWeeklyHours.count({ where: { businessId } }),
    db.staff.count({ where: { businessId, active: true } }),
    db.customer.count({ where: { businessId } }),
    db.customer.count({ where: { businessId, phone: { not: null } } }),
    db.whatsAppAccount.count({ where: { businessId, status: 'CONNECTED' } }),
    db.whatsAppAccount.count({ where: { businessId, status: 'PENDING' } }),
    db.whatsAppWebSession.findUnique({ where: { businessId }, select: { status: true } }),
    db.conversation.count({
      where: { businessId, channel: 'WHATSAPP', messages: { some: { direction: 'INBOUND' } } },
    }),
    db.businessWebsite.findUnique({ where: { businessId }, select: { published: true } }),
    db.businessFeature.count({ where: { businessId, paidThrough: { gt: now } } }),
    db.businessPlanSubscription.count({ where: { businessId, status: 'ACTIVE' } }),
    db.mcpGrant.count({ where: { businessId, revokedAt: null, expiresAt: { gt: now } } }),
  ]);
  const brand = await imageStore.getBrand(businessId).catch(() => null);

  const fromAnswer = (id: ChecklistItemId, ifAnswered: ItemStatus): Computed | null =>
    answers[id]
      ? { status: ifAnswered, source: `owner (${answers[id]!.source})`, detail: answers[id]!.value }
      : null;
  const missing = (source: string): Computed => ({ status: 'missing', source });
  const status = {} as Record<ChecklistItemId, Computed>;

  const name = business?.name?.trim() ?? '';
  status.business_name = name
    ? { status: 'done', source: 'Business.name', detail: name }
    : (fromAnswer('business_name', 'partial') ?? missing('Business.name'));

  status.address_location =
    business?.address && business.placeId
      ? { status: 'done', source: 'Business.address + placeId', detail: business.address }
      : business?.address || business?.lat != null
        ? {
            status: 'partial',
            source: 'Business.address (no Google place)',
            detail: business?.address ?? undefined,
          }
        : (fromAnswer('address_location', 'partial') ?? missing('Business.address'));

  const hasIndustry = Boolean(business?.industry && business.industry !== 'general');
  const description = business?.about?.trim() || answers.business_type?.value;
  status.business_type =
    hasIndustry && description
      ? {
          status: 'done',
          source: business?.about ? 'Business.industry + about' : 'Business.industry + owner (call)',
          detail: `${getIndustry(business!.industry).name}: ${description}`.slice(0, 300),
        }
      : hasIndustry || description
        ? {
            status: 'partial',
            source: hasIndustry ? 'Business.industry' : 'owner (call)',
            detail: description || getIndustry(business!.industry).name,
          }
        : missing('Business.industry');

  status.services_catalogue =
    services > 0 && pricedServices === services
      ? { status: 'done', source: 'Service', detail: `${services} services, all priced` }
      : services > 0
        ? {
            status: 'partial',
            source: 'Service',
            detail: `${services} services, ${services - pricedServices} without price`,
          }
        : (fromAnswer('services_catalogue', 'partial') ?? missing('Service'));

  status.hours =
    settings?.hoursConfiguredAt || weeklyHours > 0
      ? { status: 'done', source: 'BusinessSettings / BusinessWeeklyHours' }
      : (fromAnswer('hours', 'partial') ?? missing('BusinessWeeklyHours'));

  status.staff =
    staff > 0
      ? { status: 'done', source: 'Staff', detail: `${staff} active` }
      : (fromAnswer('staff', 'partial') ?? missing('Staff'));

  status.customers =
    customers >= 10
      ? { status: 'done', source: 'Customer', detail: `${customers} customers` }
      : answers.customers
        ? { status: 'done', source: 'owner (call): top customers', detail: answers.customers.value }
        : customers > 0
          ? { status: 'partial', source: 'Customer', detail: `${customers} customers` }
          : missing('Customer');

  status.contact_upload =
    customersWithPhone >= 25
      ? { status: 'done', source: 'Customer.phone', detail: `${customersWithPhone} contacts` }
      : customersWithPhone > 0
        ? { status: 'partial', source: 'Customer.phone', detail: `${customersWithPhone} contacts` }
        : missing('Customer.phone');

  const waConnected = waAccount > 0 || waWeb?.status === 'CONNECTED';
  status.whatsapp = waConnected
    ? { status: 'done', source: waAccount > 0 ? 'WhatsAppAccount' : 'WhatsAppWebSession' }
    : waPending > 0 || waWeb?.status === 'QR_PENDING'
      ? { status: 'partial', source: 'WhatsApp connect started' }
      : missing('WhatsAppAccount / WhatsAppWebSession');

  status.messages_history =
    waConversations > 0
      ? {
          status: 'done',
          source: 'Conversation (WHATSAPP, inbound)',
          detail: `${waConversations} conversations`,
        }
      : waConnected
        ? { status: 'partial', source: 'WhatsApp connected, no history yet' }
        : missing('Conversation');

  status.email = business?.email
    ? { status: 'done', source: 'Business.email', detail: business.email }
    : (fromAnswer('email', 'partial') ?? missing('Business.email'));

  status.website =
    site?.published || business?.website
      ? { status: 'done', source: site?.published ? 'BusinessWebsite.published' : 'Business.website' }
      : site
        ? { status: 'partial', source: 'BusinessWebsite (not published)' }
        : (fromAnswer('website', 'partial') ?? missing('BusinessWebsite'));

  status.brand_kit =
    brand && brand.colors.length > 0
      ? { status: 'done', source: 'image-maker brand kit' }
      : business?.brandColor || business?.publicLogoUrl
        ? { status: 'partial', source: 'Business.brandColor / publicLogoUrl' }
        : missing('image-maker brand kit');

  status.payments =
    features > 0 || plan > 0
      ? { status: 'done', source: features > 0 ? 'BusinessFeature (paid)' : 'BusinessPlanSubscription' }
      : (fromAnswer('payments', 'partial') ?? missing('BusinessFeature / BusinessPlanSubscription'));

  status.permissions =
    grants > 0
      ? { status: 'done', source: 'McpGrant', detail: `${grants} active connections` }
      : missing('McpGrant');

  const items = CHECKLIST_ITEMS.map((id): ChecklistItem => {
    const def = ITEM_DEFINITIONS[id];
    return {
      id,
      label: def.label,
      ...status[id],
      why: def.why,
      ask: def.ask,
      voiceAnswerable: def.voiceAnswerable,
      link: itemLink(id),
    };
  });
  const doneCount = items.filter((i) => i.status === 'done').length;
  return {
    items,
    doneCount,
    total: items.length,
    percent: Math.round((doneCount / items.length) * 100),
    complete: doneCount === items.length,
  };
}

/** Next items to ask for: missing before partial; voice-answerable first on calls, linkable first on WhatsApp. */
export function pickTargets(
  checklist: Checklist,
  channel: 'call' | 'whatsapp',
  limit: number,
): ChecklistItem[] {
  const open = checklist.items.filter((i) => i.status !== 'done');
  const rank = (i: ChecklistItem) =>
    (i.status === 'missing' ? 0 : 2) + (channel === 'call' ? (i.voiceAnswerable ? 0 : 1) : i.link ? 0 : 1);
  return [...open].sort((a, b) => rank(a) - rank(b)).slice(0, limit);
}
