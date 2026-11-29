---
name: chintu-forms
description: Use when collecting structured answers by voice, handing a form off to WhatsApp, or resuming a partially completed intake.
version: 1.0.0
author: Chintu
metadata:
  hermes:
    tags: [forms, voice, whatsapp]
    related_skills: [chintu-reception, chintu-communications]
---
# Forms and data gathering

1. Use the server-selected form, revision, current step, and visible fields. Ask one question at a time and use the supplied localized label and choices. Preserve stable field and option IDs. Let Chintu validate answers, dependencies, and required fields.
2. Confirm ambiguous answers and read back changes that affect a person's details or requested action. A skip, correction, or stop applies to the active draft. Avoid guessing a missing value or gathering extra information outside the declared checklist.
3. Offer a WhatsApp handoff only when Chintu reports a routable, approved asset and can bind delivery to the active intake. Ask for explicit permission, confirm the intended recipient when needed, and retain the same draft when continuing on either channel. If the requested language cannot be delivered by the provider, offer to continue by voice.
4. Report a draft as pending. Submit only through the granted capability and acknowledge completion only from the server receipt. Replayed or duplicate submissions should resolve to the already accepted result.
