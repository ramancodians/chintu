# Chintu reception recordings

Recordings are scoped to Chintu's dedicated reception line when the live voice stream is active. Chintu plays a short Hindi and Kannada notice. The caller can continue straight into the conversation or press 2 to continue without recording. Pressing 2 during the live stream discards audio captured in that session and lets the conversation continue.

When a caller's normalized number has a confirmed signup name, the signed answer webhook gives Plivo a short named greeting to play before the recording notice. The live stream introduces Chintu and resumes the conversation or signup after the notice.

## Runtime setup

- Render the notice as an 8 kHz PCM WAV and place it at `call-audio/chintu-reception/clips/recording-notice-hi-kn-v1.wav` under Chintu's persistent data directory. Verify that `/api/audio/chintu-reception/recording-notice-hi-kn-v1.wav` serves the notice from the public application origin.
- The candidate supports reviewed locale-specific assets named `recording-notice-<locale>-v1.wav` in the same directory. An explicit preference selects its matching asset. Hindi and Kannada can use the bilingual notice. When a caller has another explicit preference and its asset is missing, the call continues without capture. The [recording copy](../../backend/config/reception-copy.ts) requires native-speaker and phone playback review before installing those assets.
- Enable `CHINTU_RECORDING_ENABLED=true` alongside the existing live voice configuration and `PLIVO_AUTH_TOKEN`. A missing local WAV allows the call to proceed without capturing audio and records the `notice_unavailable` disposition.
- Set the hangup callback for the dedicated Chintu Plivo application to POST `https://chintu.co/api/calls/reception-recording/hangup`. It marks an early disconnect as `disconnected_before_recording`. Both provider callbacks require a Plivo V3 signature. [Plivo voice callbacks](https://www.plivo.com/docs/voice/concepts/callbacks)

## Tracking and playback

The private persistent `reception-recordings/` directory contains `<CallUUID>.json` dispositions and, when recorded, `<CallUUID>.wav` audio. WAV files contain 8 kHz PCM16 stereo with the caller on the left and assistant on the right. Capture begins when the authenticated stream starts and completes when it closes. The assistant channel tracks the playback queue, including interruptions, using its timing at the media bridge. It is an approximation of what Plivo played. Capture is capped at ten minutes. An abrupt server exit can leave a `capturing` disposition with no finalized audio. Use authorized operator access to the persistent volume for playback. The API serves the pre-call notice publicly and keeps the recordings private.
