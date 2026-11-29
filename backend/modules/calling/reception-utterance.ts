import { callerAudioToPcm } from './reception-live-audio';

const frameBytes = 160; // 20 ms at 8 kHz.
const preRollFrames = 9;
const onsetFrames = 4;
const minimumSpeechFrames = 6;
const endSilenceFrames = 27;
const retainedSilenceFrames = 5;
const maximumFrames = 450;
const muLawSamples = Int16Array.from({ length: 256 }, (_, value) =>
  callerAudioToPcm(Uint8Array.of(value)).readInt16LE(0),
);

function rms(frame: Uint8Array) {
  let sum = 0;
  let sumOfSquares = 0;
  for (const value of frame) {
    const sample = muLawSamples[value]!;
    sum += sample;
    sumOfSquares += sample * sample;
  }
  // DC offset, including a stream of identical μ-law values, is not speech.
  return Math.sqrt(Math.max(0, sumOfSquares / frame.length - (sum / frame.length) ** 2));
}

export function createReceptionUtteranceDetector({
  onStart,
  onUtterance,
}: {
  onStart: () => void;
  onUtterance: (audio: Buffer) => void;
}) {
  let remainder: Buffer | undefined;
  const preRoll: Buffer[] = [];
  let utterance: Buffer[] | undefined;
  let noise = 45;
  let onset = 0;
  let speechFrames = 0;
  let silenceFrames = 0;
  let quietRequired = false;
  let minimumEnergy = Number.POSITIVE_INFINITY;
  let maximumEnergy = 0;
  let started = false;

  function processFrame(frame: Buffer) {
    const energy = rms(frame);
    const voiced = energy >= Math.max(165, noise * 1.65 + 45);
    if (quietRequired) {
      silenceFrames = voiced ? 0 : silenceFrames + 1;
      if (silenceFrames >= endSilenceFrames) {
        quietRequired = false;
        silenceFrames = 0;
      }
      return;
    }
    if (!utterance) {
      preRoll.push(frame);
      if (preRoll.length > preRollFrames) preRoll.shift();
      if (!voiced) {
        onset = 0;
        noise += (energy - noise) * 0.07;
        return;
      }
      if (++onset < onsetFrames) return;
      utterance = preRoll.splice(0);
      speechFrames = onset;
      started = false;
      minimumEnergy = maximumEnergy = energy;
      return;
    }
    utterance.push(frame);
    if (voiced) {
      speechFrames++;
      minimumEnergy = Math.min(minimumEnergy, energy);
      maximumEnergy = Math.max(maximumEnergy, energy);
      if (!started && speechFrames >= minimumSpeechFrames && maximumEnergy > minimumEnergy * 1.12) {
        started = true;
        onStart();
      }
      silenceFrames = 0;
    } else {
      silenceFrames++;
    }
    const reachedLimit = utterance.length >= maximumFrames;
    if (silenceFrames < endSilenceFrames && !reachedLimit) return;

    const completed = utterance;
    const trim = Math.max(0, silenceFrames - retainedSilenceFrames);
    const steadyNoise = reachedLimit && silenceFrames === 0 && maximumEnergy < minimumEnergy * 1.3;
    utterance = undefined;
    quietRequired = reachedLimit && !steadyNoise && silenceFrames < endSilenceFrames;
    silenceFrames = onset = 0;
    if (steadyNoise) noise = minimumEnergy;
    if (speechFrames >= minimumSpeechFrames && !steadyNoise) {
      if (!started) onStart();
      onUtterance(Buffer.concat(completed.slice(0, completed.length - trim)));
    }
  }

  return {
    push(audio: Buffer) {
      const input = remainder ? Buffer.concat([remainder, audio]) : audio;
      let offset = 0;
      for (; offset + frameBytes <= input.length; offset += frameBytes)
        processFrame(input.subarray(offset, offset + frameBytes));
      remainder = offset < input.length ? input.subarray(offset) : undefined;
    },
  };
}
