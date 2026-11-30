import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  openReceptionIntake,
  type IntakeSpeech,
  type IntakeResponse,
  type QueueReceptionDetailsForm,
} from './reception-intake';
import { createReceptionProfileStore } from './reception-profile';

const caller = '+919876543210';
const signal = new AbortController().signal;

type Intake = Awaited<ReturnType<typeof openReceptionIntake>>;

function played(intake: Intake, prompt: IntakeSpeech | null) {
  if (prompt?.confirmation) intake.onConfirmationPlayed(prompt.confirmation);
  return prompt;
}

async function answer(
  intake: Intake,
  transcript: string,
  action: IntakeResponse['action'],
  evidence = transcript,
  play = true,
) {
  const prompt = await intake.respond(transcript, async () => ({ action, evidence }), signal);
  return play ? played(intake, prompt) : prompt;
}

test('confirms each detail, resumes after an incomplete call, and asks explicit WhatsApp permission', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-intake-'));
  const delivered: Parameters<QueueReceptionDetailsForm>[0][] = [];
  const queue: QueueReceptionDetailsForm = async (input) => {
    delivered.push(input);
    return 'queued';
  };
  const options = { callerNumber: caller, languages: ['hi', 'en'], language: 'en', queueDetailsForm: queue };
  const store = createReceptionProfileStore(directory);
  try {
    const first = await openReceptionIntake({ ...options, callId: randomUUID(), store });
    expect(first.greeting().en).toContain('What is your name?');
    expect((await answer(first, 'I am not sure it heard me', 'provide', 'Raman'))?.en).toBe(
      'What is your name?',
    );
    expect(await store.get(caller)).toBeUndefined();
    expect((await answer(first, 'My name is Raman', 'provide', 'Raman', false))?.en).toContain(
      'Is that your name?',
    );
    expect((await answer(first, 'Yes', 'yes'))?.en).toContain('Is that your name?');
    expect(await store.get(caller)).toBeUndefined();
    expect((await answer(first, 'Yes', 'yes'))?.en).toContain('Which city or area');
    expect(await store.get(caller)).toMatchObject({ name: 'Raman' });
    expect(await store.get(caller)).not.toHaveProperty('location');
    expect(delivered).toEqual([]);

    const callId = randomUUID();
    const reopened = createReceptionProfileStore(directory);
    const second = await openReceptionIntake({
      ...options,
      callerNumber: '919876543210',
      callId,
      store: reopened,
    });
    expect(second.greeting().en).toContain('Which city or area');
    expect(second.greeting().en).toContain('Hello, Raman.');
    expect(second.greeting(true).en).toBe(
      'I’m Chintu, your AI assistant. Which city or area are you calling from?',
    );
    expect((await answer(second, 'I am in Pune', 'provide', 'Pune'))?.en).toContain('I heard Pune');
    expect((await answer(second, 'No', 'no'))?.en).toContain('Which city or area');
    expect((await answer(second, 'Bengaluru', 'provide'))?.en).toContain('I heard Bengaluru');
    expect((await answer(second, 'Correct', 'yes', 'Correct', false))?.en).toContain('May I send');
    expect((await answer(second, 'Yes', 'yes'))?.en).toContain('May I send');
    expect((await answer(second, "Yes, but don't send it", 'yes', 'Yes'))?.en).toContain('May I send');
    expect((await answer(second, "Yes, but don't send it", 'yes'))?.en).toContain('May I send');
    expect(delivered).toEqual([]);
    expect((await answer(second, 'Yes, please send it', 'yes'))?.en).toContain('requested the WhatsApp form');
    expect(await answer(second, 'Yes, send it', 'yes')).toBeNull();
    const profile = await reopened.get(caller);
    expect(profile).toMatchObject({
      name: 'Raman',
      location: 'Bengaluru',
      handoff: { status: 'queued', callId },
    });
    expect(JSON.stringify(profile)).not.toContain(caller);
    expect(delivered).toEqual([
      { callerNumber: caller, callId, intakeId: profile!.intakeId, language: 'en' },
    ]);

    const returning = await openReceptionIntake({ ...options, callId: randomUUID(), store: reopened });
    expect(returning.greeting().en).toContain('Hello, Raman.');
    expect(returning.greeting().en).toContain('How can I help?');
    expect(returning.greeting(true).en).toBe('I’m Chintu, your AI assistant. How can I help?');
    expect(delivered).toHaveLength(1);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('anonymous calls can continue after intake and never store a profile or send a form', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-anonymous-'));
  const store = createReceptionProfileStore(directory);
  const queued: unknown[] = [];
  try {
    const intake = await openReceptionIntake({
      callerNumber: null,
      callId: randomUUID(),
      languages: ['hi', 'en'],
      language: 'en',
      store,
      queueDetailsForm: async (request) => {
        queued.push(request);
        return 'sent';
      },
    });
    await answer(intake, 'Raman', 'provide');
    await answer(intake, 'Yes', 'yes');
    await answer(intake, 'Bengaluru', 'provide');
    expect((await answer(intake, 'Yes', 'yes'))?.en).toBe('How can I help?');
    expect(await answer(intake, 'Send me the form', 'yes')).toBeNull();
    expect(queued).toEqual([]);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('an unrelated question bypasses signup for the rest of this call', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-help-'));
  const store = createReceptionProfileStore(directory);
  const options = { callerNumber: caller, languages: ['hi', 'en'], language: 'en', store };
  try {
    const intake = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(intake.greeting().en).toContain('What is your name?');
    expect((await answer(intake, 'Hello?', 'unclear'))?.en).toBe('What is your name?');
    expect((await answer(intake, 'One moment', 'help', 'What can you do?'))?.en).toBe('What is your name?');

    expect(await answer(intake, 'What can you do for my restaurant?', 'help')).toBeNull();
    expect(intake.active()).toBe(false);
    expect(await answer(intake, 'My name is Raman', 'provide', 'Raman')).toBeNull();
    expect(await store.get(caller)).toBeUndefined();

    const nextCall = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(nextCall.greeting().en).toContain('What is your name?');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('a help request during WhatsApp permission leaves consent and the profile untouched', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-help-permission-'));
  const store = createReceptionProfileStore(directory);
  const queued: unknown[] = [];
  const options = {
    callerNumber: caller,
    languages: ['hi', 'en'],
    language: 'en',
    store,
    queueDetailsForm: async (request: Parameters<QueueReceptionDetailsForm>[0]) => {
      queued.push(request);
      return 'sent' as const;
    },
  };
  try {
    const profile = await store.update(caller, (current) => ({ ...current, name: 'Raman', location: 'Pune' }));
    const intake = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(played(intake, intake.greeting())?.en).toContain('May I send');
    expect(await answer(intake, 'Yes, but can you take bookings?', 'help')).toBeNull();
    expect(intake.active()).toBe(false);
    expect(await answer(intake, 'Yes', 'yes')).toBeNull();
    expect(await store.get(caller)).toEqual(profile);
    expect(queued).toEqual([]);

    const nextCall = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(nextCall.greeting().en).toContain('May I send');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('uses the played permission prompt language after a code-switched yes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-language-'));
  const store = createReceptionProfileStore(directory);
  const calls: Parameters<QueueReceptionDetailsForm>[0][] = [];
  try {
    await store.update(caller, (current) => ({ ...current, name: 'Raman', location: 'Chennai' }));
    const intake = await openReceptionIntake({
      callerNumber: caller,
      callId: randomUUID(),
      languages: ['ta', 'en'],
      language: 'ta',
      store,
      queueDetailsForm: async (details) => {
        calls.push(details);
        return 'queued';
      },
    });
    expect(played(intake, intake.greeting())?.language).toBe('ta');
    await intake.respond('Yes', async () => ({ action: 'yes', evidence: 'Yes', language: 'en' }), signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.language).toBe('ta');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('definitively unavailable delivery requires new permission and a refusal stops future prompts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-refusal-'));
  const store = createReceptionProfileStore(directory);
  const sent: string[] = [];
  const options = {
    callerNumber: caller,
    languages: ['hi', 'en'],
    language: 'en',
    store,
    queueDetailsForm: async ({ intakeId }: Parameters<QueueReceptionDetailsForm>[0]) => {
      sent.push(intakeId);
      return 'unavailable' as const;
    },
  };
  try {
    const profile = await store.update(caller, (current) => ({
      ...current,
      name: 'Raman',
      location: 'Pune',
    }));
    const first = await openReceptionIntake({ ...options, callId: randomUUID() });
    played(first, first.greeting());
    expect((await answer(first, 'Yes', 'yes'))?.en).toContain('couldn’t send');
    const retry = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(played(retry, retry.greeting())?.en).toContain('May I send');
    expect(sent).toEqual([profile.intakeId]);
    expect((await answer(retry, 'No, thank you', 'no'))?.en).toBe('How can I help?');
    expect(await store.get(caller)).toMatchObject({ handoff: { status: 'declined' } });
    const returning = await openReceptionIntake({ ...options, callId: randomUUID() });
    expect(returning.greeting().en).not.toContain('May I send');
    expect(sent).toEqual([profile.intakeId]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('consent is claimed once and an uncertain send is not retried on a later call', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-claim-'));
  const store = createReceptionProfileStore(directory);
  const release = Promise.withResolvers<'unknown'>();
  const started = Promise.withResolvers<void>();
  const requests: Parameters<QueueReceptionDetailsForm>[0][] = [];
  const queueDetailsForm: QueueReceptionDetailsForm = (input) => {
    requests.push(input);
    started.resolve();
    return release.promise;
  };
  const options = { callerNumber: caller, languages: ['hi', 'en'], language: 'en', queueDetailsForm };
  try {
    const profile = await store.update(caller, (current) => ({
      ...current,
      name: 'Raman',
      location: 'Bengaluru',
    }));
    const callId = randomUUID();
    const first = await openReceptionIntake({ ...options, callId, store });
    const concurrent = await openReceptionIntake({ ...options, callId: randomUUID(), store });
    played(first, first.greeting());
    played(concurrent, concurrent.greeting());
    const pending = answer(first, 'Yes', 'yes');
    await started.promise;
    expect(await store.get(caller)).toMatchObject({
      intakeId: profile.intakeId,
      handoff: { status: 'claimed' },
    });
    expect((await answer(concurrent, 'Yes', 'yes'))?.en).toContain('couldn’t confirm');
    release.resolve('unknown');
    expect((await pending)?.en).toContain('couldn’t confirm');
    expect(requests).toEqual([{ callerNumber: caller, callId, intakeId: profile.intakeId, language: 'en' }]);
    const restarted = createReceptionProfileStore(directory);
    const returning = await openReceptionIntake({ ...options, callId: randomUUID(), store: restarted });
    expect(await restarted.get(caller)).toMatchObject({ handoff: { status: 'unknown' } });
    expect(returning.greeting().en).toContain('Hello, Raman.');
    expect(await answer(returning, 'Yes', 'yes')).toBeNull();
    expect(requests).toHaveLength(1);
  } finally {
    release.resolve('unknown');
    await rm(directory, { force: true, recursive: true });
  }
});
