import { describe, expect, mock, test } from 'bun:test';
import { postgresTestDatabase } from '../../test/postgres';
import type { McpToolContext } from '../mcp/contracts';
import { googleLocalPost, googlePatch, googlePerformanceQuery } from './google-client';
import { escapeHtml } from './google-page';
import { encryptCredential, googleConsentUrl, ownerReturnPath, readCredential } from './google-session';
import { googleOpeningHours, officialReviewLink } from './local';
import { presenceMcp } from './index';

describe('approved business knowledge and public presence', () => {
  test('the presence migration supports inquiry isolation and unique approved revision numbers', async () => {
    const { prisma, close } = await postgresTestDatabase();
    try {
      await prisma.websiteInquiry.createMany({
        data: [
          {
            id: 'a',
            businessId: 'owner-a',
            kind: 'INQUIRY',
            name: 'First',
            contact: 'first@example.com',
            message: 'Hi',
            source: 'website',
            fingerprint: 'fingerprint-a',
          },
          {
            id: 'b',
            businessId: 'owner-b',
            kind: 'BOOKING_REQUEST',
            name: 'Second',
            contact: 'second@example.com',
            message: 'Hello',
            source: 'website',
            fingerprint: 'fingerprint-b',
          },
        ],
      });
      const visible = await prisma.websiteInquiry.findMany({
        where: { businessId: 'owner-a' },
        select: { id: true },
      });
      expect(visible).toEqual([{ id: 'a' }]);
      const revision = {
        businessId: 'owner-a',
        entryId: 'entry-a',
        version: 1,
        snapshot: { content: 'owner-approved' },
        actorId: 'user-a',
      };
      await prisma.businessKnowledgeRevision.create({ data: { ...revision, id: 'first' } });
      expect(
        await prisma.businessKnowledgeRevision
          .create({ data: { ...revision, id: 'collision' } })
          .catch((error: unknown) => error),
      ).toMatchObject({ code: 'P2002' });
    } finally {
      await close();
    }
  });

  test('recognizes only Google review-specific destinations and preserves the place identity', () => {
    expect(officialReviewLink('https://g.page/r/Abc-de_12/review?gm')).toBe(
      'https://g.page/r/Abc-de_12/review',
    );
    expect(
      officialReviewLink('https://search.google.com/local/writereview?placeid=Abcd123456&other=abc'),
    ).toBe('https://search.google.com/local/writereview?placeid=Abcd123456');
    for (const url of [
      'http://g.page/example/review',
      'https://g.page.evil.example/example/review',
      'https://g.page@example.com/example/review',
      'https://g.page/example',
      'https://g.page:444/example/review',
      'https://maps.app.goo.gl/example',
    ])
      expect(officialReviewLink(url)).toBeNull();
  });

  test('compares explicit regular Google hours and splits overnight opening across week boundaries', () => {
    expect(
      googleOpeningHours({
        periods: [
          { open: { day: 6, hour: 22 }, close: { day: 0, hour: 2, minute: 30 } },
          { open: { day: 1, hour: 9 }, close: { day: 1, hour: 12 } },
          { open: { day: 1, hour: 12 }, close: { day: 1, hour: 17 } },
        ],
      }),
    ).toEqual([
      [1, 540, 1020],
      [6, 1320, 1440],
      [7, 0, 150],
    ]);
    expect(googleOpeningHours({ periods: [{ open: { day: 0 } }] })).toHaveLength(7);
    expect(googleOpeningHours({ periods: [{ open: { day: 1, hour: 12 } }] })).toBeNull();
  });

  test('does not expose website cursor positions from a different business', async () => {
    const findFirst = mock(async () => null);
    const findMany = mock(async () => []);
    const ctx = {
      principal: { businessId: 'business-a' },
      prisma: { websiteInquiry: { findFirst, findMany } },
    } as unknown as McpToolContext;
    const tool = presenceMcp.mcpTools.find(({ name }) => name === 'list_website_inquiries')!;
    await expect(tool.handler(ctx, { after_id: 'inquiry-of-business-b' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inquiry-of-business-b', businessId: 'business-a' },
      }),
    );
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('Google owner console', () => {
  test('allows only local owner-console return paths', () => {
    const draft = '/api/presence/google/draft?id=example&business=business-1';
    expect(ownerReturnPath(draft)).toEqual({ businessId: 'business-1', path: draft });
    expect(ownerReturnPath('//external.example/api/presence/google?business=business-1')).toBeNull();
    expect(ownerReturnPath('/api/presence/google/callback?business=business-1')).toBeNull();
    expect(ownerReturnPath('/api/presence/google?business=')).toBeNull();
  });

  test('uses online Google OAuth with separate consent, returned state and S256 challenge', () => {
    const url = new URL(
      googleConsentUrl(
        {
          clientId: 'client',
          clientSecret: 'must-not-be-in-url',
          redirectUri: 'https://lite.example/api/presence/google/callback',
        },
        'my-state',
        'private-verifier',
      ),
    );
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('access_type')).toBe('online');
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/business.manage');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('my-state');
    expect(url.toString()).not.toContain('private-verifier');
    expect(url.toString()).not.toContain('must-not-be-in-url');
  });

  test('binds an encrypted token to its browser session', () => {
    const secret = 'application-test-secret';
    const credential = encryptCredential(secret, 'one-browser', 'google-access-token');
    expect(readCredential(secret, { id: 'one-browser', credential })).toBe('google-access-token');
    expect(() => readCredential(secret, { id: 'other-browser', credential })).toThrow('Sign in to Google');
    expect(() => readCredential(secret, { id: 'one-browser', credential: 'malformed' })).toThrow(
      'Sign in to Google',
    );
  });

  test('escapes Google and owner text as data when rendering the browser view', () => {
    expect(escapeHtml('<script>alert(\'hello\') & "bad"</script>')).toBe(
      '&lt;script&gt;alert(&#39;hello&#39;) &amp; &quot;bad&quot;&lt;/script&gt;',
    );
  });

  test('rejects location IDs outside the paired listing in an MCP preview', async () => {
    const prepareOperation = mock();
    const ctx = {
      principal: { businessId: 'business-a' },
      prisma: { googlePresenceBinding: { findUnique: async () => ({ location: '345' }) } },
      prepareOperation,
    } as unknown as McpToolContext;
    const tool = presenceMcp.mcpTools.find(({ name }) => name === 'prepare_google_review_reply')!;
    await expect(
      tool.handler(ctx, {
        location_id: '777',
        reply: { review_id: 'review-from-a-different-listing', reply: 'Thank you for your feedback.' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(prepareOperation).not.toHaveBeenCalled();
  });

  test('replaces only edited special dates and keeps the other Google date exceptions', () => {
    const before = {
      name: 'locations/123',
      specialHours: {
        specialHourPeriods: [
          { startDate: { year: 2026, month: 11, day: 20 }, closed: true },
          { startDate: { year: 2026, month: 12, day: 25 }, closed: true },
        ],
      },
    };
    expect(
      googlePatch(
        {
          website_url: 'https://site.example',
          special_hours: [{ date: '2026-11-20', closed: false, opens_at: '09:00', closes_at: '17:30' }],
        },
        before,
      ),
    ).toEqual({
      mask: ['websiteUri', 'specialHours'],
      body: {
        websiteUri: 'https://site.example',
        specialHours: {
          specialHourPeriods: [
            { startDate: { year: 2026, month: 12, day: 25 }, closed: true },
            {
              startDate: { year: 2026, month: 11, day: 20 },
              endDate: { year: 2026, month: 11, day: 20 },
              openTime: { hours: 9, minutes: 0 },
              closeTime: { hours: 17, minutes: 30 },
            },
          ],
        },
      },
    });
  });

  test('uses Google offer and performance request shapes', () => {
    const post = googleLocalPost({
      text: 'Weekend offer',
      language_code: 'en',
      offer: {
        title: 'Weekend offer',
        start_date: '2026-11-21',
        end_date: '2026-11-22',
        coupon_code: 'WEEKEND',
      },
    });
    expect(post.topicType).toBe('OFFER');
    expect(post.event?.schedule.endDate).toEqual({ year: 2026, month: 11, day: 22 });
    expect(post.offer?.couponCode).toBe('WEEKEND');
    const query = googlePerformanceQuery('2026-11-01', '2026-11-20', [
      'CALL_CLICKS',
      'CALL_CLICKS',
      'WEBSITE_CLICKS',
    ]);
    expect(query.getAll('dailyMetrics')).toEqual(['CALL_CLICKS', 'WEBSITE_CLICKS']);
    expect(query.get('daily_range.start_date.month')).toBe('11');
    expect(query.get('daily_range.end_date.day')).toBe('20');
  });
});
