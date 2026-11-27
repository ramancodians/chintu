# D10 Lite — generic business platform

D10 Lite automates any service business and gives it a **Business MCP in 5 minutes**:
Google sign-in → pick an industry template → confirm hours & services → website auto-published →
connect Claude / ChatGPT / Codex to `/mcp` (or use WebMCP in the browser).

## Vocabulary (code, API, DB)

| Old (dental)                                           | New (generic)                                             | Notes                                                          |
| ------------------------------------------------------ | --------------------------------------------------------- | -------------------------------------------------------------- |
| Clinic / clinic / clinics / clinicId                   | Business / business / businesses / businessId             | `User.businessId` = primary business                           |
| ClinicMembership / ClinicInvitation / ClinicWebsite    | BusinessMembership / BusinessInvitation / BusinessWebsite |                                                                |
| ClinicSettings / ClinicWeeklyHours                     | BusinessSettings / BusinessWeeklyHours                    |                                                                |
| Doctor / doctorId / DoctorWeeklySchedule / DoctorLeave | Staff / staffId / StaffWeeklySchedule / StaffLeave        | `Staff.title` (was specialization)                             |
| Patient / patientId / patientNumber                    | Customer / customerId / customerNumber                    | enums CustomerGender, CustomerStatus                           |
| Appointment / AppointmentStatus / clinicTimezone       | Booking / BookingStatus / businessTimezone                | `Booking.serviceId` → Service                                  |
| —                                                      | Service                                                   | name, durationMinutes, priceAmount (minor units), currency     |
| Clinic.gstNumber                                       | Business.taxNumber                                        | `Business.industry`, `Business.labels`, `Business.onboardedAt` |

The schema in `backend/prisma/schema/*.prisma` is the source of truth. User-facing words come from the
industry template (`shared/industries.ts` → `resolveLabels`), e.g. a salon shows "Clients" and "Stylists".
Code, API paths, tool names and scopes always use the generic words.

## API paths

| Old                                                                                                                           | New                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `/api/clinic/*`                                                                                                               | `/api/business/*` (+ `GET /api/business/profile`, `POST /api/business/onboarding`, services CRUD) |
| `/api/auth/me` user.clinic / user.clinics                                                                                     | user.business / user.businesses                                                                   |
| `/api/members`, `/api/website`, `/api/sites`, `/api/payments`, `/api/messages`, `/api/calls`, `/api/ai`, `/api/mcp/*`, `/mcp` | unchanged paths, generic fields                                                                   |

## MCP scopes (`backend/modules/mcp/contracts.ts`)

`biz:business:read|write`, `biz:members:manage`, `biz:customers:read|write`, `biz:bookings:read|write`,
`biz:communications:read|write`, `biz:billing:read|write`, `biz:website:read|write`, `biz:reports:read`, `biz:ai:use`.
Principal: `businessId`, `businessOwnerUserId` (was clinicId / clinicOwnerUserId).

## MCP tool names

| Old                                                                                                                                                                                                                                                                                                                                                                                                                                                      | New                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| get_clinic_setup                                                                                                                                                                                                                                                                                                                                                                                                                                         | get_business_setup                                                          |
| prepare_clinic_hours                                                                                                                                                                                                                                                                                                                                                                                                                                     | prepare_business_hours                                                      |
| prepare_doctor_creation / prepare_doctor_schedule / list_doctors                                                                                                                                                                                                                                                                                                                                                                                         | prepare_staff_creation / prepare_staff_schedule / list_staff                |
| search_patients / get_patient / prepare_patient_creation                                                                                                                                                                                                                                                                                                                                                                                                 | search_customers / get_customer / prepare_customer_creation                 |
| find_appointment_slots / list_appointments / get_appointment                                                                                                                                                                                                                                                                                                                                                                                             | find_booking_slots / list_bookings / get_booking                            |
| prepare_appointment_booking / _reschedule / _cancellation                                                                                                                                                                                                                                                                                                                                                                                                | prepare_booking / prepare_booking_reschedule / prepare_booking_cancellation |
| get_clinic_summary                                                                                                                                                                                                                                                                                                                                                                                                                                       | get_business_summary                                                        |
| — (new)                                                                                                                                                                                                                                                                                                                                                                                                                                                  | list_services, prepare_service_creation, prepare_service_update             |
| list_inbox, get_conversation, prepare_message_send, list_call_history, get_call, prepare_outbound_call, list_payments, get_billing_summary, get_payment_receipt, prepare_payment_record, prepare_payment_link, get_website, prepare_website_update, prepare_website_slug, list_memberships, prepare_membership_invitation, prepare_membership_revocation, run_assistant, get_operational_report, get_connection_context, commit_operation, get_operation | unchanged names                                                             |

Input field renames follow the vocabulary (`patient_id` → `customer_id`, `doctor_id` → `staff_id`,
`appointment_id` → `booking_id`; add optional `service_id` to booking/slot tools). Operation actions:
CLINIC_HOURS_SET → BUSINESS_HOURS_SET, DOCTOR_* → STAFF_*, PATIENT_CREATE → CUSTOMER_CREATE,
APPOINTMENT_BOOK/RESCHEDULE/CANCEL → BOOKING_CREATE/RESCHEDULE/CANCEL, plus SERVICE_CREATE / SERVICE_UPDATE.
`get_connection_context` also returns `industry`, `labels` and enabled `modules` so assistants speak the
business's language ("clients", "stylists").

## Onboarding contract (backend `modules/business`, frontend `features/onboarding`)

- `GET /api/business/profile` → `{ business: { id, name, industry, slug, phone, address, timezone, onboardedAt } | null,
industry, labels, modules, checklist: { profile, hours, services, staff, website, assistantConnected } }`
- `POST /api/business/onboarding` body `{ name, industry, phone?, address?, timezone?, hours?, services?, publishWebsite? }`
  → creates/updates the caller's business from the template (settings + hours, services, owner as first staff
  member, website with an auto slug, published when `publishWebsite` ≠ false), sets `onboardedAt` →
  `{ profile, website: { slug, url } }`. Idempotent for an already-onboarded business (updates instead).
