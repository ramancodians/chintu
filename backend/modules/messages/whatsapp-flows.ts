import { z } from 'zod';

const graphId = z.string().regex(/^\d{1,30}$/);
const graphVersion = z.string().regex(/^v\d{1,3}\.\d{1,3}$/);
const fields = 'id,name,categories,status,validation_errors,json_version,data_api_version,endpoint_uri';
const flowName = z.string().trim().min(1).max(200);
const endpointUri = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
}, 'Provide an HTTPS endpoint URL without credentials or a fragment.');

export const flowCategories = z
  .array(
    z.enum([
      'SIGN_UP',
      'SIGN_IN',
      'APPOINTMENT_BOOKING',
      'LEAD_GENERATION',
      'CONTACT_US',
      'CUSTOMER_SUPPORT',
      'SURVEY',
      'OTHER',
    ]),
  )
  .min(1)
  .max(8);

export const flowCreateBody = z.strictObject({
  name: flowName,
  categories: flowCategories,
  endpoint_uri: endpointUri.optional(),
  clone_flow_id: graphId.optional(),
});

export const flowUpdateBody = z
  .strictObject({
    name: flowName.optional(),
    categories: flowCategories.optional(),
    endpoint_uri: endpointUri.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field.');

export const flowDocument = z.looseObject({
  version: z.string().regex(/^\d+\.\d+$/),
  screens: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        layout: z.looseObject({ type: z.literal('SingleColumnLayout'), children: z.array(z.unknown()) }),
      }),
    )
    .min(1),
});

export const flowListQuery = z.object({
  after: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const validationError = z.object({
  error_type: z.string().max(255).optional(),
  error: z.string().max(2000).optional(),
  message: z.string().max(2000).optional(),
  line_start: z.number().int().optional(),
  line_end: z.number().int().optional(),
  column_start: z.number().int().optional(),
  column_end: z.number().int().optional(),
});
const flowSummary = z.object({
  id: graphId,
  name: z.string().optional(),
  categories: z.array(z.string()).optional(),
  status: z.string().optional(),
  validation_errors: z.array(validationError).optional(),
  json_version: z.string().nullable().optional(),
  data_api_version: z.string().nullable().optional(),
  endpoint_uri: z.string().nullable().optional(),
});
const flowList = z.object({
  data: z.array(flowSummary),
  paging: z
    .object({ next: z.string().optional(), cursors: z.object({ after: z.string().optional() }).optional() })
    .optional(),
});
const ownedFlow = flowSummary.extend({ whatsapp_business_account: z.object({ id: graphId }).optional() });
const previewResult = z.object({
  preview: z.object({
    preview_url: z.url({ protocol: /^https$/ }),
    expires_at: z.union([z.string(), z.number()]).optional(),
  }),
});
const metaProblem = z.object({
  error: z.object({ code: z.number().optional(), error_subcode: z.number().optional() }),
});
const mutationResult = z.object({
  success: z.boolean(),
  validation_errors: z.array(validationError).optional(),
});
const createdFlow = z.object({
  id: graphId,
  success: z.boolean().optional(),
  validation_errors: z.array(validationError).optional(),
});

export class WhatsAppFlowError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly providerCode?: number,
    readonly providerSubcode?: number,
  ) {
    super(message);
  }
}

/** The caller supplies the connected account's credentials. Provider flow IDs are verified before use. */
export class WhatsAppFlowManager {
  private readonly wabaId: string;
  private readonly graphApiVersion: string;

  constructor(
    private readonly options: {
      wabaId: string;
      accessToken: string;
      graphApiVersion: string;
      http?: (url: URL, options: RequestInit) => Promise<Response>;
    },
  ) {
    const account = graphId.safeParse(options.wabaId);
    const version = graphVersion.safeParse(options.graphApiVersion);
    if (!account.success || !version.success || !options.accessToken.trim()) {
      throw new WhatsAppFlowError(503, 'WhatsApp Business credentials or Graph API version are unavailable.');
    }
    this.wabaId = account.data;
    this.graphApiVersion = version.data;
  }

  /** Construct every request on the configured Graph API origin. Never follow upstream URLs or redirects. */
  private async request<Schema extends z.ZodType>(
    resource: string,
    schema: Schema,
    options: {
      method?: 'GET' | 'POST' | 'DELETE';
      query?: Record<string, string>;
      body?: string | FormData;
    } = {},
  ): Promise<z.output<Schema>> {
    const url = new URL(`https://graph.facebook.com/${this.graphApiVersion}/${resource}`);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);

    let response: Response;
    let raw: unknown;
    try {
      response = await (this.options.http ?? fetch)(url, {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${this.options.accessToken}`,
          ...(typeof options.body === 'string' && { 'Content-Type': 'application/json' }),
        },
        ...(options.body !== undefined && { body: options.body }),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
      raw = await response.json();
    } catch {
      throw new WhatsAppFlowError(502, 'Meta Flows API did not return a readable response.');
    }

    const problem = metaProblem.safeParse(raw);
    if (!response.ok || problem.success) {
      const error = problem.success ? problem.data.error : undefined;
      const status =
        response.status === 429 ? 429 : response.status >= 400 && response.status < 500 ? 400 : 502;
      throw new WhatsAppFlowError(
        status,
        'Meta could not complete the Flow request.',
        error?.code,
        error?.error_subcode,
      );
    }

    // Graph validation errors can include arbitrary text. Redact the bearer token before exposing any fields.
    const sanitized = JSON.parse(
      JSON.stringify(raw).split(this.options.accessToken).join('[redacted]'),
    ) as unknown;
    const parsed = schema.safeParse(sanitized);
    if (!parsed.success) throw new WhatsAppFlowError(502, 'Meta returned unexpected Flow data.');
    return parsed.data;
  }

  private async assertOwned(id: string, details = false) {
    const parsed = graphId.safeParse(id);
    if (!parsed.success) throw new WhatsAppFlowError(400, 'Invalid WhatsApp Flow ID.');
    const selection = details ? `${fields},whatsapp_business_account` : 'id,whatsapp_business_account';
    const result = await this.request(parsed.data, ownedFlow, { query: { fields: selection } });
    if (result.id !== id || result.whatsapp_business_account?.id !== this.wabaId) {
      throw new WhatsAppFlowError(404, 'Flow does not belong to the connected WhatsApp Business account.');
    }
    return result;
  }

  async list(input: z.input<typeof flowListQuery> = {}) {
    const { after, limit } = flowListQuery.parse(input);
    const result = await this.request(`${this.wabaId}/flows`, flowList, {
      query: { fields, limit: String(limit), ...(after && { after }) },
    });
    return {
      data: result.data,
      nextCursor: result.paging?.next ? (result.paging.cursors?.after ?? null) : null,
    };
  }

  async get(id: string) {
    const result = await this.assertOwned(id, true);
    return flowSummary.parse(result);
  }

  async create(input: z.input<typeof flowCreateBody>) {
    const draft = flowCreateBody.parse(input);
    if (draft.clone_flow_id) await this.assertOwned(draft.clone_flow_id);
    return this.request(`${this.wabaId}/flows`, createdFlow, { method: 'POST', body: JSON.stringify(draft) });
  }

  async update(id: string, input: z.input<typeof flowUpdateBody>) {
    const update = flowUpdateBody.parse(input);
    await this.assertOwned(id);
    return this.request(id, mutationResult, { method: 'POST', body: JSON.stringify(update) });
  }

  async upload(id: string, input: unknown) {
    const document = flowDocument.parse(input);
    await this.assertOwned(id);
    const form = new FormData();
    form.set('name', 'flow.json');
    form.set('asset_type', 'FLOW_JSON');
    form.set('file', new Blob([JSON.stringify(document)], { type: 'application/json' }), 'flow.json');
    return this.request(`${id}/assets`, mutationResult, { method: 'POST', body: form });
  }

  async preview(id: string) {
    await this.assertOwned(id);
    const result = await this.request(id, previewResult, { query: { fields: 'preview.invalidate(false)' } });
    return result.preview;
  }

  async publish(id: string) {
    await this.assertOwned(id);
    return this.request(`${id}/publish`, mutationResult, { method: 'POST' });
  }

  async deprecate(id: string) {
    await this.assertOwned(id);
    return this.request(`${id}/deprecate`, mutationResult, { method: 'POST' });
  }

  async delete(id: string) {
    await this.assertOwned(id);
    return this.request(id, mutationResult, { method: 'DELETE' });
  }
}
