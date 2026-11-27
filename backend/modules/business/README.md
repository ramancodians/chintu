# modules/business — onboarding, hours, services, staff, customers, bookings (+ MCP tools)

The core of the generic business platform ("Business MCP in 5 minutes"). Generic port of D10's clinic domain:
business hours and timezone, services, staff with shifts/leave/buffer, customers with duplicate-aware
creation, slot finding, the booking/reschedule/cancel lifecycle, and template-driven onboarding. Code, API
paths, tool names and scopes use the generic words (business, customer, staff, booking, service); what each
business calls them comes from its industry template (`shared/industries.ts` → `resolveLabels`), exposed to
the UI via `GET /api/business/profile` and to assistants via `get_connection_context.labels`.

- REST: `createBusinessRouter(prisma, jwtSecret)` mounted at `/api/business` (user JWT, caller's `User.businessId`).
- MCP: `mcp-tools.ts` exports `mcpTools` and `mcpOperations` against `../mcp/contracts.ts`; the MCP core
  aggregates them and supplies `prepareOperation` / `commit_operation`.

Mount (in `backend/index.ts`): `app.use('/api/business', generalLimiter, createBusinessRouter(prisma, jwtSecret));`

## Files

| File              | What                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------- |
| `onboarding.ts`   | `getBusinessProfile`, `onboardBusiness`, slug generation, website URL                   |
| `services.ts`     | Service CRUD (soft delete via `active=false`)                                           |
| `hours.ts`        | `BusinessSettings` + weekly hours, `lockBusiness`, `resolveBusinessTimezone`            |
| `staff.ts`        | staff members, schedules, leave, buffer, duplicate check                                |
| `customers.ts`    | customers (`C001` numbering), search, duplicate check                                   |
| `bookings.ts`     | booking lifecycle (optional `serviceId`)                                                |
| `slots.ts`        | `bookingDays` / `requireBookingSlot` (business hours ∩ staff shifts − leave − bookings) |
| `availability.ts` | pure slot engine (Intl, D10's DST "skip nonexistent" rule)                              |
| `reports.ts`      | `operationalReport`, `businessSummary` (live, model-free)                               |

## Onboarding contract

- `GET /api/business/profile` → `{ business: { id, name, industry, slug, phone, address, timezone, onboardedAt } | null,
industry, labels, modules, checklist: { profile, hours, services, staff, website, assistantConnected } }`.
  `industry` is the template id (`'general'` when there is no business). `assistantConnected` = an
  unrevoked, unexpired `McpGrant` exists for the business.
- `POST /api/business/onboarding` body
  `{ name, industry, phone?, address?, timezone?, hours?: [{ isoWeekday, startMinute, endMinute }], services?: [{ name, durationMinutes, priceAmount?, description? }], publishWebsite? }`
  → `{ profile, website: { slug, url } }`. One transaction:
  1. creates the caller's `Business` (or updates the one they own: name, industry, phone, address) and sets `User.businessId`;
  2. `Business.publicSlug` from the name (`slugify`, 3–16 chars, reserved slugs skipped, `-2`, `-3`… for uniqueness), kept on reruns;
  3. `BusinessSettings` (timezone default `Asia/Kolkata`, `slotMinutes` from the template) and weekly hours
     (`hours ?? template.hours`; `[]` = closed). On reruns hours are rewritten only when `hours` is passed;
  4. services (`services ?? template.services`), adding only names that do not exist yet;
  5. the owner as first staff member (name from first/last name, else email) when there is no staff;
  6. `BusinessWebsite` with template headline/tagline (and `Business.about`), services and hours copy,
     published unless `publishWebsite === false`; on reruns only `published` follows an explicit `publishWebsite`;
  7. `onboardedAt`.
     Website URL = `siteUrlFor(slug, APP_DOMAIN)` (dev without `APP_DOMAIN`: `http://<slug>.lvh.me:6173`).

## Booking rules (same as D10)

Free slot = business weekly hours ∩ staff shifts (if the staff member has a custom schedule) on the slot grid
(`slotMinutes`), inside lead time / horizon, not overlapping staff leave, and not overlapping **any** active
(`SCHEDULED`/`CONFIRMED`) booking in the business — capacity is one, with the staff member's buffer appended
to their own bookings. A booking may reference a service; the service's `durationMinutes` is the booking
length unless an explicit duration is given. Every write takes the business lock (`lockBusiness`, first write
of the tx bumps `BusinessSettings.bookingVersion`), then re-checks the exact slot inside the transaction.
MCP commits also verify `updatedAt` + `scheduleVersion` + business timezone captured at prepare time
(`STALE_PREVIEW` otherwise).

## Exported API (`index.ts`)

- `createBusinessRouter(prisma, jwtSecret)`, `mcpTools`, `mcpOperations`.
- `resolveBusinessTimezone(db, businessId): Promise<string>` — IANA timezone, default `Asia/Kolkata`
  (for the MCP core to fill `McpPrincipal.timezone`).
- `getBusinessProfile`, `onboardBusiness`, `generateUniqueSlug`, `slugify`, `websiteUrlFor`.
- Services: `listServices`, `getService`, `createService`, `updateService`, `deactivateService`, `presentService`.
- `lockBusiness`, `readBusinessHours`, `writeBusinessHours`, `ACTIVE_STATUSES`, `bookingDays`, `requireBookingSlot`,
  `createBookingInTx`, `rescheduleBookingInTx`, `setBookingStatusInTx`, `cancelBookingInTx`, `getBooking`,
  `listBookings`, `presentBooking`, `searchCustomers`, `findCustomerDuplicates`, `createCustomer`,
  `updateCustomer`, `getCustomer`, `presentCustomer`, `listStaff`, `getStaff`, `createStaff`, `updateStaff`,
  `writeStaffSchedule`, `findStaffDuplicates`, `operationalReport`, `businessSummary`,
  `BusinessError` (codes mirror `McpDomainError`; `.status` gives the HTTP status), `BusinessDb`.

## MCP tools

All inputs are `.strict()`; list tools use opaque base64url cursors and bounded pages; times are UTC
(`*_utc`) plus offset-bearing local ISO (`*_local`) with an explicit `timezone`. Every description ends with
a note that the business's own words are in `get_connection_context.labels`.

| Tool                           | Scope                 | Also requires                             | Operation action     |
| ------------------------------ | --------------------- | ----------------------------------------- | -------------------- |
| `get_business_setup`           | `biz:business:read`   |                                           |                      |
| `prepare_business_hours`       | `biz:business:write`  | `biz:business:read`, owner                | `BUSINESS_HOURS_SET` |
| `list_services`                | `biz:business:read`   |                                           |                      |
| `prepare_service_creation`     | `biz:business:write`  | `biz:business:read`, owner                | `SERVICE_CREATE`     |
| `prepare_service_update`       | `biz:business:write`  | `biz:business:read`, owner                | `SERVICE_UPDATE`     |
| `prepare_staff_creation`       | `biz:business:write`  | `biz:business:read`, owner                | `STAFF_CREATE`       |
| `prepare_staff_schedule`       | `biz:business:write`  | `biz:business:read`, owner                | `STAFF_SCHEDULE_SET` |
| `list_staff`                   | `biz:business:read`   |                                           |                      |
| `search_customers`             | `biz:customers:read`  |                                           |                      |
| `get_customer`                 | `biz:customers:read`  |                                           |                      |
| `prepare_customer_creation`    | `biz:customers:write` | `biz:customers:read`                      | `CUSTOMER_CREATE`    |
| `find_booking_slots`           | `biz:bookings:read`   | (`service_id` optional)                   |                      |
| `list_bookings`                | `biz:bookings:read`   |                                           |                      |
| `get_booking`                  | `biz:bookings:read`   |                                           |                      |
| `prepare_booking`              | `biz:bookings:write`  | `biz:bookings:read`, `biz:customers:read` | `BOOKING_CREATE`     |
| `prepare_booking_reschedule`   | `biz:bookings:write`  | `biz:bookings:read`                       | `BOOKING_RESCHEDULE` |
| `prepare_booking_cancellation` | `biz:bookings:write`  | `biz:bookings:read`                       | `BOOKING_CANCEL`     |
| `get_operational_report`       | `biz:reports:read`    |                                           |                      |
| `get_business_summary`         | `biz:reports:read`    |                                           |                      |

Duplicate-aware creates (`prepare_customer_creation`, `prepare_staff_creation`) return
`{ status: 'possible_duplicate', candidates, too_many_candidates }` until `reviewed_*_ids` lists exactly the
candidate set; the commit re-checks it. MCP-created rows carry `mcp:<operationId>` keys so a replayed commit
returns the original row.

## REST (`/api/business`)

- `GET /profile`, `POST /onboarding` (any signed-in user; see above)
- `GET /services[?includeInactive=true]`, `POST /services` (owner), `GET /services/:id`, `PUT /services/:id`
  (owner; partial, `active` to reactivate), `DELETE /services/:id` (owner; sets `active=false`)
- `GET /setup`, `GET /hours`, `PUT /hours` (owner)
- `GET /staff`, `POST /staff` (owner, `reviewedDuplicateStaffIds`), `GET|PATCH|DELETE /staff/:id` (owner for
  writes; DELETE deactivates), `GET|PUT /staff/:id/schedule` (owner, `expectedVersion`; `weeklyWindows: null` =
  follow business hours)
- `GET /customers?q&status&cursor&limit`, `GET /customers/duplicates?name&phone`, `POST /customers`
  (409 `POSSIBLE_DUPLICATE` unless `reviewedDuplicateCustomerIds` matches), `GET|PATCH /customers/:id`,
  `DELETE /customers/:id[?hard=true]` (archive by default)
- `GET /slots?from&to&staffId&serviceId&durationMinutes&timezone` (per-day capacity/booked/available)
- `GET /bookings?from&to&customerId&staffId&status&cursor&limit`, `GET /bookings/:id`,
  `POST /bookings` (`serviceId` optional — its duration is the default length; `idempotencyKey` optional),
  `PATCH /bookings/:id` (move/staff/service/reason, `expectedScheduleVersion`), `PATCH /bookings/:id/status`
