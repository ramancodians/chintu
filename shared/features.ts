/**
 * Paid feature catalogue for Chintu (onboarding checkout, Razorpay, MCP gating).
 *
 * Plain TS shared by backend and frontend. Prices are in paise per 30-day term. A feature that is
 * `comingSoon` is shown but cannot be bought. MCP tools listed under a feature are hidden from (and
 * refused to) any connection whose business has not paid for that feature; tools not listed anywhere
 * are part of the free core (business, bookings, customers, staff, members, knowledge, assistant).
 */

export type FeatureId =
  'calling' | 'whatsapp' | 'website' | 'instagram' | 'google_business' | 'social_content' | 'accountant';

export interface FeatureDefinition {
  id: FeatureId;
  name: string;
  /** One line on the checkout card. */
  description: string;
  /** lucide-react icon name. */
  icon: string;
  /** Paise per term. */
  priceMinor: number;
  comingSoon?: boolean;
  /** MCP tool names this feature unlocks. */
  tools: readonly string[];
}

/** Days one payment keeps a feature on. */
export const FEATURE_TERM_DAYS = 30;

export const FEATURES: readonly FeatureDefinition[] = [
  {
    id: 'calling',
    name: 'Calling',
    description: 'A business number with an AI receptionist, IVR and call history',
    icon: 'Phone',
    priceMinor: 69_900,
    tools: [
      'list_call_history',
      'get_call',
      'prepare_outbound_call',
      'list_missed_calls',
      'prepare_callback_task',
      'get_call_summary',
      'transcribe_call_recording',
      'get_reception_status',
      'prepare_reception_rules',
      'list_call_audio',
      'make_call_audio',
      'run_audio_maker',
      'get_ivr_menu',
      'set_ivr_menu',
    ],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    description: 'Inbox, replies, booking messages, campaigns and review requests',
    icon: 'MessageCircle',
    priceMinor: 59_900,
    tools: [
      'list_inbox',
      'get_conversation',
      'prepare_message_send',
      'search_conversations',
      'prepare_conversation_update',
      'prepare_booking_message',
      'get_message_delivery',
      'get_channel_readiness',
      'list_customer_segments',
      'prepare_campaign_send',
      'prepare_whatsapp_status',
      'prepare_review_request',
      'prepare_contact_preference',
    ],
  },
  {
    id: 'website',
    name: 'Website',
    description: 'Your published site with online booking',
    icon: 'Globe',
    priceMinor: 29_900,
    tools: [
      'get_website',
      'prepare_website_update',
      'prepare_website_slug',
      'prepare_website_call_to_action',
      'list_website_inquiries',
    ],
  },
  {
    id: 'instagram',
    name: 'Instagram',
    description: 'Posts, DMs and comments from your assistant',
    icon: 'Instagram',
    priceMinor: 59_900,
    comingSoon: true,
    tools: [],
  },
  {
    id: 'google_business',
    name: 'Google Business Listing',
    description: 'Reviews, replies, posts and listing updates',
    icon: 'MapPin',
    priceMinor: 29_900,
    tools: [
      'list_google_locations',
      'list_google_reviews',
      'get_google_performance',
      'prepare_google_review_reply',
      'prepare_google_location_update',
      'prepare_google_post',
      'get_local_presence_audit',
      'prepare_business_review_link_update',
    ],
  },
  {
    id: 'social_content',
    name: 'Social Content',
    description: 'On-brand images and social posts',
    icon: 'Sparkles',
    priceMinor: 29_900,
    tools: [
      'get_brand_kit',
      'save_brand_kit',
      'make_image',
      'run_image_maker',
      'list_images',
      'prepare_social_post',
      'get_marketing_channel_summary',
      'prepare_ad_budget_change',
    ],
  },
  {
    id: 'accountant',
    name: 'Accountant',
    description: 'Payments, invoices, quotes, receivables and exports',
    icon: 'Calculator',
    priceMinor: 19_900,
    tools: [
      'list_payments',
      'get_billing_summary',
      'get_payment_receipt',
      'prepare_payment_record',
      'prepare_payment_link',
      'get_payment_status',
      'get_cash_summary',
      'list_accounting_sync_issues',
      'prepare_accounting_export',
      'list_quotes',
      'prepare_quote',
      'prepare_invoice',
      'list_invoices',
      'get_receivables',
      'prepare_payment_linkage',
    ],
  },
];

const byId = new Map<string, FeatureDefinition>(FEATURES.map((f) => [f.id, f]));
const toolFeature = new Map<string, FeatureId>(
  FEATURES.flatMap((f) => f.tools.map((t) => [t, f.id] as const)),
);

export const getFeature = (id: string): FeatureDefinition | undefined => byId.get(id);
export const isFeatureId = (id: string): id is FeatureId => byId.has(id);
/** The paid feature an MCP tool belongs to, or undefined for free core tools. */
export const featureForTool = (toolName: string): FeatureId | undefined => toolFeature.get(toolName);
export const purchasableFeatures = (): FeatureDefinition[] => FEATURES.filter((f) => !f.comingSoon);

/** "₹699" from paise. */
export const formatRupees = (minor: number): string => `₹${(minor / 100).toLocaleString('en-IN')}`;
