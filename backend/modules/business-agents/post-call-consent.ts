import type { ChintuLanguage } from '../../../shared/locales';
import { businessRecordingCopy } from '../../config/business-recording-copy';
import type { ReceptionDialogue } from '../calling/reception-conversation';
import type { BusinessReceptionCallSession } from './post-call-media';

type Pending = { locale: ChintuLanguage; request: string; played: boolean };

function consentWord(value: string) {
  return value
    .trim()
    .normalize('NFC')
    .toLowerCase()
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '');
}

/** Keep the first request in memory until the caller decides. No audio is retained during disclosure. */
export function withBusinessRecordingConsent(next: ReceptionDialogue, session: BusinessReceptionCallSession) {
  let pending: Pending | undefined;
  let decided = !session.offersRecording;

  function notice(request: string, locale: ChintuLanguage) {
    const offer = { request, locale, played: false };
    pending = offer;
    return {
      text: businessRecordingCopy[locale].disclosure,
      language: locale,
      onPlayed() {
        if (pending === offer) offer.played = true;
      },
    };
  }

  const respond: ReceptionDialogue = async (transcript, detectedLocale, signal) => {
    if (decided) return next(transcript, detectedLocale, signal);
    const choice = pending;
    if (!choice) return notice(transcript, detectedLocale ?? 'hi');

    const word = consentWord(transcript);
    const copy = businessRecordingCopy[choice.locale];
    const yes = [...copy.yes, ...businessRecordingCopy.en.yes].some((value) => consentWord(value) === word);
    const no = [...copy.no, ...businessRecordingCopy.en.no].some((value) => consentWord(value) === word);
    if (yes && !choice.played) return notice(choice.request, choice.locale);
    if (!no && !yes && detectedLocale && detectedLocale !== choice.locale)
      return notice(choice.request, detectedLocale);

    pending = undefined;
    decided = true;
    if (!yes) await session.decline().catch(() => {});
    const accepted = yes && (await session.accept(choice.locale));
    signal.throwIfAborted();
    const locale = yes || no ? choice.locale : (detectedLocale ?? choice.locale);
    const acknowledgment =
      businessRecordingCopy[locale][accepted ? 'accepted' : yes ? 'unavailable' : 'declined'];
    const reply = await next(yes || no ? choice.request : transcript, locale, signal);
    return typeof reply === 'string'
      ? { text: acknowledgment + ' ' + reply, language: locale }
      : { ...reply, text: acknowledgment + ' ' + reply.text };
  };

  return {
    respond,
    wantsDecision: () => Boolean(pending),
    stopOffering() {
      decided = true;
      pending = undefined;
    },
  };
}
