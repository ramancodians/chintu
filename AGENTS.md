# Chintu engineering instructions

Delegate each distinct engineering task Raman assigns to a subagent. Give each agent a clear scope and verify the combined work before reporting it ready.

## Indian-language localization

Full Indian-language support is a product requirement for every feature. Chintu currently targets Hindi, Kannada, Tamil, Telugu, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia, Assamese, and Urdu, with English (India) also available. Use the language registry in `shared/locales.ts` across surfaces.

- Translate all user-facing text and states, including menus, validation errors, empty states, notifications, help, booking messages, WhatsApp Flow fields, and voice prompts. Use locale-aware dates, numbers, currencies and plural forms. Support right-to-left layout for Urdu.
- Use Indian Standard Time (`Asia/Kolkata`) and a 12-hour AM/PM clock for displayed times by default. Honor a time zone explicitly configured for a workspace or requested for an operation. Keep API timestamps and stored instants in their existing machine formats.
- Preserve the caller's original language and script in transcription, name and place capture, confirmation, and summaries. Honor a saved preference and an explicit language change. Keep form field IDs and submitted option IDs stable across translations.
- Verify each supported language through the relevant end-to-end path. For voice, verify actual phone-quality transcription and audible synthesis, including code-switching, proper names, and opt-out or confirmation prompts. For UI and WhatsApp, check rendered text, truncation, accessibility and input in the native script. Record any missing translation or provider limitation as incomplete. Development mocks verify wiring.

## AI configuration

Use OpenRouter for Chintu AI requests. Keep agent profiles, supported models per capability, and subscription access in code under `backend/config/`. Keep credentials in the runtime secret environment. Enforce model levels from the workspace's current paid term at the server boundary. Verify the replacement call path before switching the public Plivo line to it.
