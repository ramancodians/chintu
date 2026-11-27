import crypto from 'node:crypto';
import axios, { type AxiosRequestConfig } from 'axios';

// Ported verbatim from ../d10/backend/services/whatsapp-onboarding/{meta-client,signup-state,timezone}.ts
// (Meta Embedded Signup: code exchange, WABA/phone resolution, subscribe + register). clinicId → businessId.

export interface MetaPhoneNumber {
  id: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  qualityRating?: string;
  messagingLimitTier?: string;
}

export interface ConnectedMetaAccount {
  wabaId: string;
  phone: MetaPhoneNumber;
  accessToken: string;
  tokenExpiresAt?: Date;
}

export interface MetaConnectInput {
  code: string;
  requestedWabaId?: string;
  requestedPhoneNumberId?: string;
}

export interface MetaOnboardingClient {
  connect(input: MetaConnectInput): Promise<ConnectedMetaAccount>;
  subscribeAndRegister(account: ConnectedMetaAccount): Promise<void>;
}

export interface MetaClientConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  graphApiVersion: string;
  registrationPin: string;
}

type MetaTransport = <T = unknown>(config: AxiosRequestConfig) => Promise<{ data: T }>;

export class MetaOnboardingError extends Error {
  constructor(
    message: string,
    readonly stage: string,
    readonly providerCode?: string,
    readonly providerSubcode?: string,
  ) {
    super(message);
    this.name = 'MetaOnboardingError';
  }
}

function required(value: string, name: string): string {
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function normalizeVersion(value: string): string {
  const version = value.trim();
  return version.startsWith('v') ? version : `v${version}`;
}

function providerError(error: unknown, stage: string): MetaOnboardingError {
  const candidate = error as {
    response?: {
      data?: { error?: { message?: string; code?: string | number; error_subcode?: string | number } };
    };
  };
  const details = candidate.response?.data?.error;
  return new MetaOnboardingError(
    details?.message ? `Meta ${stage} failed: ${details.message}` : `Meta ${stage} failed`,
    stage,
    details?.code === undefined ? undefined : String(details.code),
    details?.error_subcode === undefined ? undefined : String(details.error_subcode),
  );
}

export class DirectMetaOnboardingClient implements MetaOnboardingClient {
  private readonly baseUrl: string;
  private readonly config: MetaClientConfig;

  constructor(
    config: MetaClientConfig,
    private readonly transport: MetaTransport = axios.request,
  ) {
    this.config = {
      appId: required(config.appId, 'WHATSAPP_META_APP_ID'),
      appSecret: required(config.appSecret, 'WHATSAPP_META_APP_SECRET'),
      redirectUri: required(config.redirectUri, 'WHATSAPP_EMBEDDED_SIGNUP_REDIRECT_URI'),
      graphApiVersion: normalizeVersion(required(config.graphApiVersion, 'WHATSAPP_GRAPH_API_VERSION')),
      registrationPin: required(config.registrationPin, 'WHATSAPP_REGISTRATION_PIN'),
    };
    if (!/^\d{6}$/.test(this.config.registrationPin)) {
      throw new Error('WHATSAPP_REGISTRATION_PIN must contain exactly six digits');
    }
    this.baseUrl = `https://graph.facebook.com/${this.config.graphApiVersion}`;
  }

  async connect(input: MetaConnectInput): Promise<ConnectedMetaAccount> {
    const shortToken = await this.exchangeCode(input.code);
    await this.validateToken(shortToken);
    const candidates = await this.resolveCandidates(shortToken);
    const selected = await this.selectPhone(
      shortToken,
      candidates,
      input.requestedWabaId,
      input.requestedPhoneNumberId,
    );
    const longLived = await this.exchangeLongLivedToken(shortToken);
    return { ...selected, accessToken: longLived.token, tokenExpiresAt: longLived.expiresAt };
  }

  async subscribeAndRegister(account: ConnectedMetaAccount): Promise<void> {
    await this.call(
      {
        method: 'POST',
        url: `${this.baseUrl}/${encodeURIComponent(account.wabaId)}/subscribed_apps`,
        headers: this.auth(account.accessToken),
        data: {},
      },
      'WABA subscription',
    );

    await this.call(
      {
        method: 'POST',
        url: `${this.baseUrl}/${encodeURIComponent(account.phone.id)}/register`,
        headers: this.auth(account.accessToken),
        data: { messaging_product: 'whatsapp', pin: this.config.registrationPin },
      },
      'phone registration',
    );
  }

  private async exchangeCode(code: string): Promise<string> {
    if (!code) throw new MetaOnboardingError('Embedded Signup code is required', 'code exchange');
    const response = await this.call<{ access_token?: string }>(
      {
        method: 'GET',
        url: `${this.baseUrl}/oauth/access_token`,
        params: {
          client_id: this.config.appId,
          client_secret: this.config.appSecret,
          redirect_uri: this.config.redirectUri,
          code,
        },
      },
      'code exchange',
    );
    if (!response.access_token)
      throw new MetaOnboardingError('Meta code exchange returned no access token', 'code exchange');
    return response.access_token;
  }

  private async validateToken(token: string): Promise<void> {
    const response = await this.call<{ data?: { is_valid?: boolean; app_id?: string } }>(
      {
        method: 'GET',
        url: `${this.baseUrl}/debug_token`,
        params: { input_token: token, access_token: `${this.config.appId}|${this.config.appSecret}` },
      },
      'token validation',
    );
    if (!response.data?.is_valid || String(response.data.app_id) !== this.config.appId) {
      throw new MetaOnboardingError(
        'Meta returned an invalid token or a token issued to another app',
        'token validation',
      );
    }
  }

  private async exchangeLongLivedToken(token: string): Promise<{ token: string; expiresAt?: Date }> {
    const response = await this.call<{ access_token?: string; expires_in?: number }>(
      {
        method: 'GET',
        url: `${this.baseUrl}/oauth/access_token`,
        params: {
          grant_type: 'fb_exchange_token',
          client_id: this.config.appId,
          client_secret: this.config.appSecret,
          fb_exchange_token: token,
        },
      },
      'long-lived token exchange',
    );
    if (!response.access_token) {
      throw new MetaOnboardingError(
        'Meta long-lived exchange returned no access token',
        'long-lived token exchange',
      );
    }
    return {
      token: response.access_token,
      expiresAt: response.expires_in ? new Date(Date.now() + response.expires_in * 1000) : undefined,
    };
  }

  private async resolveCandidates(token: string): Promise<string[]> {
    const candidates = new Set<string>();
    let targetIds: string[] = [];

    try {
      const debug = await this.request<{
        data?: { granular_scopes?: Array<{ permission?: string; scope?: string; target_ids?: string[] }> };
      }>({
        method: 'GET',
        url: `${this.baseUrl}/debug_token`,
        params: { input_token: token, access_token: `${this.config.appId}|${this.config.appSecret}` },
      });
      targetIds = (debug.data.data?.granular_scopes ?? [])
        .filter(
          (scope) =>
            scope.permission === 'whatsapp_business_management' ||
            scope.scope === 'whatsapp_business_management',
        )
        .flatMap((scope) => scope.target_ids ?? []);
    } catch {
      // The validated token can still be resolved through /me fallbacks.
    }

    for (const targetId of new Set(targetIds)) {
      if (await this.isWaba(targetId, token)) candidates.add(targetId);
      for (const wabaId of await this.businessWabas(targetId, token)) candidates.add(wabaId);
    }

    try {
      const me = await this.request<{ businesses?: { data?: Array<Record<string, unknown>> } }>({
        method: 'GET',
        url: `${this.baseUrl}/me`,
        params: {
          fields: 'businesses{owned_whatsapp_business_accounts{id},client_whatsapp_business_accounts{id}}',
        },
        headers: this.auth(token),
      });
      for (const business of me.data.businesses?.data ?? []) {
        for (const id of idsFromBusiness(business)) candidates.add(id);
      }
    } catch {
      // Continue to the direct WABA endpoint.
    }

    try {
      const direct = await this.request<{ data?: Array<{ id?: string }> }>({
        method: 'GET',
        url: `${this.baseUrl}/me/whatsapp_business_accounts`,
        headers: this.auth(token),
      });
      for (const row of direct.data.data ?? []) if (row.id) candidates.add(row.id);
    } catch {
      // Selection reports a safe error if no candidate can be resolved.
    }

    return [...candidates];
  }

  private async businessWabas(businessId: string, token: string): Promise<string[]> {
    try {
      const response = await this.request<Record<string, unknown>>({
        method: 'GET',
        url: `${this.baseUrl}/${encodeURIComponent(businessId)}`,
        params: { fields: 'owned_whatsapp_business_accounts{id},client_whatsapp_business_accounts{id}' },
        headers: this.auth(token),
      });
      return idsFromBusiness(response.data);
    } catch {
      return [];
    }
  }

  private async isWaba(candidateId: string, token: string): Promise<boolean> {
    try {
      await this.listPhones(candidateId, token);
      return true;
    } catch {
      return false;
    }
  }

  private async selectPhone(
    token: string,
    candidates: string[],
    requestedWabaId?: string,
    requestedPhoneNumberId?: string,
  ): Promise<Pick<ConnectedMetaAccount, 'wabaId' | 'phone'>> {
    const wabaIds = requestedWabaId ? [requestedWabaId] : candidates;
    const matches: Array<{ wabaId: string; phone: MetaPhoneNumber }> = [];
    for (const wabaId of new Set(wabaIds)) {
      let phones: MetaPhoneNumber[];
      try {
        phones = await this.listPhones(wabaId, token);
      } catch {
        continue;
      }
      for (const phone of phones) {
        if (!requestedPhoneNumberId || phone.id === requestedPhoneNumberId) matches.push({ wabaId, phone });
      }
    }

    if (matches.length === 0) {
      throw new MetaOnboardingError(
        'No accessible WhatsApp Business phone number matched the signup',
        'account resolution',
      );
    }
    if (matches.length > 1) {
      throw new MetaOnboardingError(
        'Embedded Signup returned multiple phone numbers; wabaId and phoneNumberId are required',
        'account resolution',
      );
    }
    return matches[0]!;
  }

  private async listPhones(wabaId: string, token: string): Promise<MetaPhoneNumber[]> {
    const response = await this.request<{
      data?: Array<{
        id?: string;
        display_phone_number?: string;
        verified_name?: string;
        quality_rating?: string;
        messaging_limit_tier?: string;
      }>;
    }>({
      method: 'GET',
      url: `${this.baseUrl}/${encodeURIComponent(wabaId)}/phone_numbers`,
      params: { fields: 'id,display_phone_number,verified_name,quality_rating,messaging_limit_tier' },
      headers: this.auth(token),
    });
    return (response.data.data ?? [])
      .filter((phone) => Boolean(phone.id))
      .map((phone) => ({
        id: phone.id!,
        displayPhoneNumber: phone.display_phone_number,
        verifiedName: phone.verified_name,
        qualityRating: phone.quality_rating,
        messagingLimitTier: phone.messaging_limit_tier,
      }));
  }

  private auth(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }

  private async call<T>(config: AxiosRequestConfig, stage: string): Promise<T> {
    try {
      return (await this.request<T>(config)).data;
    } catch (error) {
      throw providerError(error, stage);
    }
  }

  private request<T>(config: AxiosRequestConfig): Promise<{ data: T }> {
    return this.transport<T>({ timeout: 15_000, ...config });
  }
}

function idsFromBusiness(business: Record<string, unknown>): string[] {
  const getIds = (key: string): string[] => {
    const collection = business[key] as { data?: Array<{ id?: string }> } | undefined;
    return (collection?.data ?? []).flatMap((row) => (row.id ? [row.id] : []));
  };
  return [...getIds('owned_whatsapp_business_accounts'), ...getIds('client_whatsapp_business_accounts')];
}

export interface SignupState {
  businessId: string;
  userId: string;
  timezone: string;
  nonce: string;
  expiresAt: number;
}
function sign(payload: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(payload).digest();
}

export function createSignupState(
  input: Omit<SignupState, 'nonce' | 'expiresAt'>,
  secret: string,
  now = Date.now(),
): string {
  if (!secret) throw new Error('Signup state signing secret is not configured');
  const state: SignupState = {
    ...input,
    nonce: crypto.randomBytes(16).toString('hex'),
    expiresAt: now + 15 * 60 * 1000,
  };
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${payload}.${sign(payload, secret).toString('base64url')}`;
}

export function verifySignupState(raw: string, secret: string, now = Date.now()): SignupState {
  const [payload, signature, extra] = raw.split('.');
  if (!payload || !signature || extra) throw new Error('Invalid signup state');

  const expected = sign(payload, secret);
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error('Invalid signup state signature');
  }

  let state: SignupState;
  try {
    state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as SignupState;
  } catch {
    throw new Error('Invalid signup state payload');
  }
  if (!state.businessId || !state.userId || !state.timezone || !state.nonce || !state.expiresAt) {
    throw new Error('Incomplete signup state');
  }
  if (now > state.expiresAt) throw new Error('Signup state expired');
  return state;
}

export function assertIanaTimezone(timezone: string): string {
  const value = timezone.trim();
  if (!value || value.toLowerCase() === 'local') {
    throw new Error('An explicit IANA timezone is required');
  }

  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`Invalid IANA timezone: ${value}`);
  }
}
