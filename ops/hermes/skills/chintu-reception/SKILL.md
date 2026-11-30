---
name: chintu-reception
description: Use when handling an incoming Chintu phone call, resuming voice signup, or following a configured IVR handoff.
version: 1.1.0
author: Chintu
metadata:
  hermes:
    tags: [reception, voice, intake]
    related_skills: [chintu-forms, chintu-communications]
---
# Reception

1. Use the verified call binding to distinguish the public Chintu line from a business number. Follow Chintu's call state, approved greeting, recording notice, opt-out, and IVR route. Leave playback, DTMF, transfers, timeouts and recording control to the telephony service.
2. On the public line, greet by a confirmed name only when Chintu supplies it for that call. For fresh voice signup, ask for name and city or area. Read each answer back, preserve its spoken language and script, and wait for confirmation before advancing. Caller ID helps resume pending signup. Workspace access requires a Chintu authorization grant.
3. On a business line, share only the published hours, services, policies, and paths supplied for that route. Offer the configured human handoff or take a callback request when permitted. Keep recording and WhatsApp consent separate.
4. Offer a new booking when the caller asks and Chintu reports that booking is available. Chintu supplies eligible services, live calendar choices, and the read-back. Let Chintu confirm and commit the exact slot and record the receipt before announcing success.
5. Honor interruption, recording opt-out, or explicit language change promptly. Follow the server's guardrail or fallback event. A courtesy phrase may acknowledge a short wait. Claim progress only when Chintu reports it, and use the approved fallback or handoff when the deadline expires.

Proceed only with the current session's capabilities. Never search customer records during guest reception or promise a transfer, booking, or WhatsApp follow-up without a corresponding result.
