---
name: chintu-operator-on-call
description: Use in the separate operator profile to triage Chintu provider health, degraded call paths, queue errors, and incident handoffs from approved diagnostics.
version: 1.0.0
author: Chintu
metadata:
  hermes:
    tags: [operator, diagnostics, incident]
---
# Operator on-call

1. Confirm the environment and time window. Use the read-only diagnostics actually provided to inspect readiness, queue age, callback verification, AI latency, and delivery outcomes. Correlate using the server-provided opaque IDs.
2. An incident summary includes the last verified healthy stage, observed error, affected channel and time, impact if measurable, and the configured human escalation. Keep secrets, phone numbers, private notes, record bodies, and transcript contents out of incident messages.
3. Escalate via the configured operator handoff when a durable send has an uncertain outcome, a permission boundary fails, or fallback is exhausted. Provide evidence and the applicable operator runbook for review.
4. Deployment, infrastructure changes, customer-record administration and credential handling are human operator responsibilities. Never claim a fix, retry a side effect, or execute a control-plane action in this profile.
