/** Silence Killer: fills voice-call processing gaps with pre-generated Hinglish fillers. See README.md. */
export {
  createSilenceKiller,
  type SilenceKiller,
  type SilenceKillerEvent,
  type SilenceKillerOptions,
} from './controller';
export { getFillerLibrary, loadFillerLibrary, plannedFillers, type FillerLibrary } from './library';
export { categoryForTool, fillerLines, silenceKillerLimits, silenceKillerTimings } from './config';

/** No-op stand-in so pipelines can call the events unconditionally. */
export const noSilenceKiller = {
  onCallerTurnEnd() {},
  onToolCallStart() {},
  onReplyAudioReady() {},
  onCallerSpeechStart() {},
  onCallEnd() {},
  cancelGap() {},
  suppressNextGap() {},
  stats: () => ({ gaps: 0, fillers: 0, gapMs: [], deadAirMs: [] }),
};
