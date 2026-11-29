# Organiser

Per-business reminders and scheduled agent tasks: "remind me every Monday 9am to order stock", "tomorrow 5pm remind me to message Ravi", "every day at 8pm send me today's bookings summary". At most 5 jobs (ACTIVE + PAUSED) per business, enforced in the service.

## Design (from the Hermes agent's cron jobs)

Ported from Hermes `cron/jobs.py` (job shape, `parse_schedule`, `compute_next_run`, repeat limit, pause/resume/trigger), `cron/scheduler.py` (each fire = one agent turn on the stored prompt with a "you are a scheduled job" hint; `[SILENT]` suppresses delivery) and `tools/cronjob_tools.py` (tool surface create/list/update/pause/resume/remove/run).

- **Job** (`ScheduledJob`): name, self-contained `prompt`, `scheduleKind` ONCE | INTERVAL | CRON, normalised `scheduleExpr`, `timezone` (business default), `nextRunAt`, `lastRunAt`, status ACTIVE | PAUSED | DONE, `runCount`, `maxRuns`, `deliver` (`internal` | `local`).
- **Run log** (`ScheduledJobRun`): trigger (`schedule` | `manual`), status RUNNING | OK | SILENT | ERROR, output, error, delivered.
- **Schedules**: `30m` / `in 2h` / `1d` (once from now), `every 2h` (min 5m), `0 9 * * 1` (cron in the job timezone), `2026-12-01T17:00` (once, local wall-clock). Natural language is converted by the agent (see `ORGANISER_SYSTEM_PROMPT` in `prompt.ts`).
- **Firing**: BullMQ on `REDIS_URL` (default `redis://127.0.0.1:6379`). ONCE = delayed job `once-<id>`; INTERVAL/CRON = `upsertJobScheduler('sched-<id>')`. Postgres is the source of truth: every write re-syncs Redis, boot re-syncs all ACTIVE jobs, and the worker claims each fire atomically in SQL (at-most-once, like Hermes `advance_next_run`). Redis down = warning only; run-now still works.
- **Run**: `runAssistantWithCredits` (channel `organiser`) with the business's assistant tools minus the `organiser_*` tools (a run cannot schedule more jobs). Output goes to the run log and, for `deliver: internal`, to an INTERNAL conversation (`organiser:<userId>`) via the messages module.

## Surfaces

- REST `/api/organiser`: `GET/POST /jobs`, `GET/PATCH/DELETE /jobs/:id`, `POST /jobs/:id/run`.
- MCP (`biz:organiser:read|write`): `list_scheduled_jobs`, `get_scheduled_job`, `prepare_scheduled_job`, `prepare_scheduled_job_update` (edit / pause / resume), `prepare_scheduled_job_deletion`, `run_scheduled_job_now` (also needs `biz:ai:use`). Writes go through `commit_operation`.
- In-app Assistant: `organiser_list_jobs`, `organiser_get_job`, `organiser_create_job`, `organiser_update_job`, `organiser_delete_job` (registered with `registerDefaultTools` before `createAiEngine`).
