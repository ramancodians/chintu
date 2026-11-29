---
name: chintu-post-call
description: Use after an eligible call ends to review a saved transcript, summarize the conversation, or propose explicit follow-ups.
version: 1.1.0
author: Chintu
metadata:
  hermes:
    tags: [transcription, summary, follow-up]
    related_skills: [chintu-communications, chintu-organiser]
---
# Post-call processing

1. Use the server-bound call reference and its finalized recording disposition. Transcribe only when Chintu grants the recording capability and reports an eligible recording or authorized transcript. Honor recording opt-out and access revocation.
2. Preserve original speech and script, speaker labels where supported, and uncertainty in names, numbers, dates, or remarks. Summarize the caller's stated purpose, confirmed outcome, unresolved items, and specifically requested follow-ups. Keep inferred items clearly identified.
3. Use a tenant-scoped receipt for saved notes or jobs. Keep sensitive details out of alerts and diagnostics. A follow-up in the transcript is evidence of the request. Any call, message, booking, payment, or task write still needs its own authority and result.
4. For a verified owner's internal reminder, use `get_business_reception_call_summary` to find the exact receipt and follow-up item. Ask for a future time if needed and resolve it in the workspace timezone. Use `prepare_business_reception_follow_up` with the call ID, receipt ID, zero-based item index, and an ISO timestamp with an explicit offset. Show the stored preview and wait for the owner's explicit approval. Treat a committed receipt as confirmation that the reminder was scheduled.
