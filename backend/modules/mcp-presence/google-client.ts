import { McpDomainError } from '../mcp/contracts';
import type { GoogleDraft } from './google';

const accountApi = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const locationApi = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const contentApi = 'https://mybusiness.googleapis.com/v4';
const performanceApi = 'https://businessprofileperformance.googleapis.com/v1';
type Binding = { account: string; location: string };
const locationMask = 'name,title,storefrontAddress,websiteUri,specialHours,metadata,profile';

export interface GoogleLocation {
  name: string;
  title?: string;
  storefrontAddress?: { addressLines?: string[]; locality?: string; postalCode?: string };
  websiteUri?: string;
  metadata?: { placeId?: string };
  specialHours?: { specialHourPeriods?: { startDate?: { year?: number; month?: number; day?: number } }[] };
}

export class GoogleRequestError extends McpDomainError {
  constructor(
    readonly httpStatus: number | null,
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

async function request<T>(url: string, token: string, method = 'GET', json?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      ...(json ? { body: JSON.stringify(json) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GoogleRequestError(
      null,
      'GOOGLE_REQUEST_UNCERTAIN',
      'The Google request timed out or lost its connection.',
    );
  }
  if (response.status === 401)
    throw new GoogleRequestError(401, 'GOOGLE_SIGN_IN_REQUIRED', 'Sign in to Google again to use this tool.');
  if (response.status === 403)
    throw new GoogleRequestError(
      403,
      'GOOGLE_ACCESS_REQUIRED',
      'The signed-in Google account or Chintu project lacks access to this feature.',
    );
  if (response.status === 404)
    throw new GoogleRequestError(
      404,
      'GOOGLE_RESOURCE_UNAVAILABLE',
      'Google could not find the selected resource.',
    );
  if (response.status === 429)
    throw new GoogleRequestError(
      429,
      'GOOGLE_QUOTA_UNAVAILABLE',
      'Google did not grant API quota or the current quota has been reached.',
    );
  if (response.status >= 500)
    throw new GoogleRequestError(
      response.status,
      'GOOGLE_REQUEST_UNCERTAIN',
      'Google temporarily failed to confirm the request.',
    );
  if (!response.ok)
    throw new GoogleRequestError(
      response.status,
      'GOOGLE_REQUEST_REJECTED',
      'Google rejected the request. Check the listing and draft details.',
    );
  try {
    return (await response.json()) as T;
  } catch {
    throw new GoogleRequestError(null, 'GOOGLE_REQUEST_UNCERTAIN', 'Google returned an unreadable response.');
  }
}

const accessId = /^[a-zA-Z\d_-]{1,200}$/;

function checkedId(id: string) {
  if (!accessId.test(id)) throw new McpDomainError('INVALID_ARGUMENT', 'Invalid Google resource identifier.');
  return id;
}

export async function googleAccounts(token: string, pageToken?: string) {
  const query = new URLSearchParams({ pageSize: '20' });
  if (pageToken) query.set('pageToken', pageToken);
  const payload = await request<{
    accounts?: { name: string; accountName: string }[];
    nextPageToken?: string;
  }>(`${accountApi}/accounts?${query}`, token);
  return {
    accounts: (payload.accounts ?? []).flatMap((account) => {
      const id = account.name?.match(/^accounts\/([a-zA-Z\d_-]{1,200})$/)?.[1];
      return id ? [{ id, title: account.accountName }] : [];
    }),
    nextPageToken: payload.nextPageToken,
  };
}

export async function googleLocations(token: string, account: string, pageToken?: string) {
  const query = new URLSearchParams({ pageSize: '20', readMask: locationMask });
  if (pageToken) query.set('pageToken', pageToken);
  return request<{ locations?: GoogleLocation[]; nextPageToken?: string }>(
    `${locationApi}/accounts/${checkedId(account)}/locations?${query}`,
    token,
  );
}

export async function googleLocation(token: string, { location }: Pick<Binding, 'location'>) {
  const query = new URLSearchParams({ readMask: locationMask });
  return request<GoogleLocation>(`${locationApi}/locations/${checkedId(location)}?${query}`, token);
}

function legacyLocation({ account, location }: Binding) {
  return `${contentApi}/accounts/${checkedId(account)}/locations/${checkedId(location)}`;
}

export async function googleReviews(token: string, binding: Binding, pageToken?: string) {
  const query = new URLSearchParams({ pageSize: '20', orderBy: 'updateTime desc' });
  if (pageToken) query.set('pageToken', pageToken);
  return request<{
    reviews?: {
      reviewId: string;
      comment?: string;
      starRating?: string;
      reviewer?: { displayName?: string };
      reviewReply?: { comment?: string };
      updateTime?: string;
    }[];
    nextPageToken?: string;
  }>(`${legacyLocation(binding)}/reviews?${query}`, token);
}

function googleDate(value: string) {
  const [year, month, day] = value.split('-').map(Number);
  return { year, month, day };
}

function googleTime(value: string) {
  const [hours, minutes] = value.split(':').map(Number);
  return { hours, minutes };
}

export function googlePerformanceQuery(from: string, to: string, metrics: string[]) {
  const query = new URLSearchParams();
  for (const metric of new Set(metrics)) query.append('dailyMetrics', metric);
  for (const [period, value] of [
    ['start_date', from],
    ['end_date', to],
  ] as const)
    for (const [part, number] of Object.entries(googleDate(value)))
      query.set(`daily_range.${period}.${part}`, String(number));
  return query;
}

type MetricValue = { date?: { year?: number; month?: number; day?: number }; value?: string };

export async function googlePerformance(
  token: string,
  { location }: Binding,
  range: { from: string; to: string; metrics: string[] },
) {
  const query = googlePerformanceQuery(range.from, range.to, range.metrics);
  return request<{
    multiDailyMetricTimeSeries?: {
      dailyMetricTimeSeries?: { dailyMetric?: string; timeSeries?: { datedValues?: MetricValue[] } }[];
    }[];
  }>(`${performanceApi}/locations/${checkedId(location)}:fetchMultiDailyMetricsTimeSeries?${query}`, token);
}

export async function googleReview(token: string, binding: Binding, id: string) {
  return request<{
    reviewId: string;
    comment?: string;
    reviewer?: { displayName?: string };
    reviewReply?: { comment?: string };
  }>(`${legacyLocation(binding)}/reviews/${checkedId(id)}`, token);
}

function dateKey(date: { year?: number; month?: number; day?: number } | undefined) {
  return `${date?.year ?? 0}-${date?.month ?? 0}-${date?.day ?? 0}`;
}

export function googlePatch(
  input: Extract<GoogleDraft, { kind: 'LOCATION_UPDATE' }>['data'],
  current: GoogleLocation,
) {
  const body: Record<string, unknown> = {};
  const mask: string[] = [];
  if (input.description !== undefined) {
    body.profile = { description: input.description };
    mask.push('profile.description');
  }
  if (input.website_url !== undefined) {
    body.websiteUri = input.website_url;
    mask.push('websiteUri');
  }
  if (input.special_hours?.length) {
    const changed = new Set(input.special_hours.map((item) => dateKey(googleDate(item.date))));
    const existing = current.specialHours?.specialHourPeriods ?? [];
    body.specialHours = {
      specialHourPeriods: [
        ...existing.filter((period) => !changed.has(dateKey(period.startDate))),
        ...input.special_hours.map((item) => {
          const startDate = googleDate(item.date);
          return item.closed
            ? { startDate, closed: true }
            : {
                startDate,
                endDate: startDate,
                openTime: googleTime(item.opens_at),
                closeTime: googleTime(item.closes_at),
              };
        }),
      ],
    };
    mask.push('specialHours');
  }
  return { body, mask };
}

export function googleLocalPost(input: Extract<GoogleDraft, { kind: 'LOCAL_POST' }>['data']) {
  return {
    languageCode: input.language_code,
    summary: input.text,
    topicType: input.offer ? 'OFFER' : 'STANDARD',
    ...(input.media_url ? { media: [{ mediaFormat: 'PHOTO', sourceUrl: input.media_url }] } : {}),
    ...(input.more_info_url ? { callToAction: { actionType: 'LEARN_MORE', url: input.more_info_url } } : {}),
    ...(input.offer
      ? {
          event: {
            title: input.offer.title,
            schedule: {
              startDate: googleDate(input.offer.start_date),
              startTime: { hours: 0, minutes: 0 },
              endDate: googleDate(input.offer.end_date),
              endTime: { hours: 23, minutes: 59 },
            },
          },
          offer: {
            termsConditions: input.offer.terms,
            redeemOnlineUrl: input.offer.redeem_url,
            couponCode: input.offer.coupon_code,
          },
        }
      : {}),
  };
}

export async function applyGoogleDraft(
  token: string,
  binding: Binding,
  draft: GoogleDraft,
  location: GoogleLocation,
) {
  switch (draft.kind) {
    case 'REVIEW_REPLY': {
      const id = checkedId(draft.data.review_id);
      await request<unknown>(`${legacyLocation(binding)}/reviews/${id}/reply`, token, 'PUT', {
        comment: draft.data.reply,
      });
      return { reference: id, status: 'ACCEPTED' };
    }
    case 'LOCATION_UPDATE': {
      const { mask, body } = googlePatch(draft.data, location);
      const query = new URLSearchParams({ updateMask: mask.join(',') });
      const result = await request<GoogleLocation>(
        `${locationApi}/locations/${checkedId(binding.location)}?${query}`,
        token,
        'PATCH',
        body,
      );
      return { reference: result.name ?? binding.location, status: 'ACCEPTED' };
    }
    case 'LOCAL_POST': {
      const result = await request<{ name: string }>(
        `${legacyLocation(binding)}/localPosts`,
        token,
        'POST',
        googleLocalPost(draft.data),
      );
      if (!result.name)
        throw new GoogleRequestError(null, 'GOOGLE_REQUEST_UNCERTAIN', 'Google returned no post reference.');
      return { reference: result.name, status: 'ACCEPTED' };
    }
  }
}
