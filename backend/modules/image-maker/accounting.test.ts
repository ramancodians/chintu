import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { postgresTestDatabase } from '../../test/postgres';
import { AiCreditService } from '../ai-credits/service';
import { IMAGE_ENDPOINT, IMAGE_ROOT } from './config';
import { listImages, makeAccountedImage, saveBrandKit } from './service';

test('image jobs serialize gallery saves, settle usable outputs, and replay before readiness checks', async () => {
  const businessId = `image-test-${randomUUID()}`;
  const fixture = await postgresTestDatabase();
  const { prisma } = fixture;
  const galleryDir = path.join(IMAGE_ROOT, businessId);
  const settings = {
    D10_LITE_AI_CREDIT_MODE: 'pilot',
    D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS: businessId,
    D10_LITE_AI_CREDIT_RATE_CARD: JSON.stringify({ version: 'fixture', rates: { image_2k: 3 } }),
    D10_LITE_AI_CREDIT_FINGERPRINT_SECRET: 'image-credit-test',
    GEMINI_API_KEY: 'image-credit-test',
  };
  const prior = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const sizes: string[] = [];
  let loseResponse = false;
  const ledger = new AiCreditService(prisma);
  try {
    const owner = await prisma.user.create({
      data: { email: `${businessId}@example.test`, passwordHash: 'fixture' },
    });
    await prisma.business.create({ data: { id: businessId, name: 'Test brand', userId: owner.id } });
    await ledger.grant({
      businessId,
      actorId: owner.id,
      credits: 12,
      reason: 'Test grant',
      requestKey: 'fixture-grant',
    });
    Object.assign(process.env, settings);
    globalThis.fetch = Object.assign(
      async (resource: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(resource) !== IMAGE_ENDPOINT) return originalFetch(resource, init);
        const request = JSON.parse(String(init?.body));
        sizes.push(request.response_format.image_size);
        if (loseResponse) throw new Error('The fixture lost the response');
        return Response.json({
          steps: [{ content: [{ type: 'image', mime_type: 'image/png', data: 'aW1hZ2U=' }] }],
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    const submit = (key: string) =>
      makeAccountedImage(
        prisma,
        { businessId, userId: owner.id, channel: 'mcp', admission: { idempotency_key: key, max_credits: 3 } },
        { prompt: 'Summer hours for a bakery', size: '2K' },
        (image) => ({ id: image.id }),
      );
    expect(await submit('initial-no-brand').catch((error: unknown) => error)).toMatchObject({
      code: 'BRAND_KIT_REQUIRED',
    });
    expect(await prisma.aiCreditJob.count()).toBe(0);
    await saveBrandKit(businessId, { name: 'Bakery', colors: ['#004433'], tone: 'Warm' });
    const [first, second] = await Promise.all([submit('job-first'), submit('job-second')]);
    expect(first).toMatchObject({ ai_credit: { charged_credits: 3, delivered_units: 1 } });
    expect(second).toMatchObject({ ai_credit: { charged_credits: 3, delivered_units: 1 } });
    const galleryIds = (await listImages(businessId)).map(({ id }) => id);
    expect(galleryIds).toHaveLength(2);
    expect(galleryIds).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(sizes).toEqual(['2K', '2K']);

    loseResponse = true;
    const pending = await submit('uncertain-job');
    expect(pending).toMatchObject({ status: 'pending', reason: 'uncertain_provider_result' });
    expect(await ledger.getBalance(businessId)).toMatchObject({
      availableCredits: 3,
      heldCredits: 3,
      spentCredits: 6,
    });
    await rm(path.join(galleryDir, 'brand.json'));
    delete process.env.GEMINI_API_KEY;
    expect(await submit('job-first')).toMatchObject({
      status: 'replayed',
      result_ref: { kind: 'image_batch', ids: [first.id] },
    });
    expect(await submit('uncertain-job')).toMatchObject({ status: 'pending' });
    expect(sizes).toEqual(['2K', '2K', '2K']);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.close();
    await rm(galleryDir, { recursive: true, force: true });
  }
});
