/**
 * Staff and staff schedules. Port of D10 routes/staff.ts (list/create/update/deactivate),
 * modules/bookings/staff-schedule.service.ts (writeStaffSchedule) and the staff duplicate check from
 * modules/mcp/domain-setup.ts. Chintu: a staff belongs to exactly one business (no BusinessStaff join).
 */
import type { Staff, StaffLeave, StaffWeeklySchedule } from '../../generated/prisma/client';
import { scheduleAllows, validateWeeklyWindows, type StaffSchedule, type WeeklyWindow } from './availability';
import { BusinessError, type BusinessDb } from './errors';
import { ACTIVE_STATUSES, lockBusiness } from './hours';

export const nameKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

export interface StaffScheduleView {
  weekly_windows: { iso_weekday: number; start_minute: number; end_minute: number }[] | null;
  leave: { start_at_utc: string; end_at_utc: string; reason: string | null }[];
  buffer_minutes: number;
  version: number;
}

type StaffWithSchedule = Staff & { weeklySchedule?: StaffWeeklySchedule[]; leave?: StaffLeave[] };

export function presentStaff(row: StaffWithSchedule) {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    email: row.email,
    phone: row.phone,
    active: row.active,
    ...(row.weeklySchedule || row.leave ? { schedule: presentSchedule(row) } : {}),
  };
}

/** `weekly_windows: null` means the staff follows business hours. */
export function presentSchedule(row: StaffWithSchedule): StaffScheduleView {
  return {
    weekly_windows: row.hasCustomSchedule
      ? [...(row.weeklySchedule ?? [])]
          .sort((a, b) => a.isoWeekday - b.isoWeekday || a.startMinute - b.startMinute)
          .map((w) => ({ iso_weekday: w.isoWeekday, start_minute: w.startMinute, end_minute: w.endMinute }))
      : null,
    leave: [...(row.leave ?? [])]
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
      .map((l) => ({
        start_at_utc: l.startsAt.toISOString(),
        end_at_utc: l.endsAt.toISOString(),
        reason: l.reason,
      })),
    buffer_minutes: row.bufferMinutes,
    version: row.scheduleVersion,
  };
}

export async function listStaff(
  db: BusinessDb,
  businessId: string,
  options: { includeInactive?: boolean; afterId?: string; limit?: number; withSchedule?: boolean } = {},
) {
  const limit = options.limit ?? 100;
  const rows = await db.staff.findMany({
    where: {
      businessId,
      ...(options.includeInactive ? {} : { active: true }),
      ...(options.afterId ? { id: { gt: options.afterId } } : {}),
    },
    include: options.withSchedule ? { weeklySchedule: true, leave: true } : undefined,
    orderBy: { id: 'asc' },
    take: limit + 1,
  });
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

export async function getStaff(db: BusinessDb, businessId: string, staffId: string) {
  const row = await db.staff.findFirst({
    where: { id: staffId, businessId },
    include: { weeklySchedule: true, leave: true },
  });
  if (!row) throw new BusinessError('NOT_FOUND', 'Staff member not found in this business.');
  return row;
}

/** Same-name staff at this business (D10 staffDuplicates; take 51 so >50 is detectable). */
export async function findStaffDuplicates(db: BusinessDb, businessId: string, name: string) {
  return await db.staff.findMany({
    where: { businessId, nameKey: nameKey(name) },
    select: { id: true, name: true, title: true, active: true },
    orderBy: { id: 'asc' },
    take: 51,
  });
}

/** True when the acknowledged ids are exactly the candidate set (D10 exactCandidates). */
export function exactCandidates(rows: { id: string }[], acknowledged: string[]) {
  return (
    rows.length <= 50 &&
    rows
      .map((row) => row.id)
      .sort()
      .join('\n') === [...new Set(acknowledged)].sort().join('\n')
  );
}

export interface StaffInput {
  name: string;
  title?: string | null;
  email?: string | null;
  phone?: string | null;
}

export async function createStaff(db: BusinessDb, businessId: string, actor: string, input: StaffInput) {
  return await db.staff.create({
    data: {
      businessId,
      name: input.name.trim(),
      nameKey: nameKey(input.name),
      title: input.title?.trim() || null,
      email: input.email?.trim() || null,
      phone: input.phone?.trim() || null,
      createdBy: actor,
    },
  });
}

export async function updateStaff(
  db: BusinessDb,
  businessId: string,
  staffId: string,
  input: Partial<StaffInput> & { active?: boolean },
) {
  await getStaff(db, businessId, staffId);
  return await db.staff.update({
    where: { id: staffId },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim(), nameKey: nameKey(input.name) } : {}),
      ...(input.title !== undefined ? { title: input.title?.trim() || null } : {}),
      ...(input.email !== undefined ? { email: input.email?.trim() || null } : {}),
      ...(input.phone !== undefined ? { phone: input.phone?.trim() || null } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    },
  });
}

export interface StaffScheduleInput {
  /** null → follow business hours. Empty array → no availability. */
  windows: WeeklyWindow[] | null;
  leave: { startAtUtc: Date; endAtUtc: Date; reason?: string | null }[];
  bufferMinutes: number;
}

export function validateStaffSchedule(input: StaffScheduleInput): StaffScheduleInput {
  const windows =
    input.windows === null ? null : input.windows.length ? validateWeeklyWindows(input.windows) : [];
  if (!Number.isInteger(input.bufferMinutes) || input.bufferMinutes < 0 || input.bufferMinutes > 120)
    throw new BusinessError('INVALID_ARGUMENT', 'Buffer must be 0–120 minutes.');
  if (input.leave.length > 100) throw new BusinessError('INVALID_ARGUMENT', 'At most 100 leave entries.');
  if (input.leave.some((entry) => entry.endAtUtc.getTime() <= entry.startAtUtc.getTime()))
    throw new BusinessError('INVALID_ARGUMENT', 'Leave must end after it starts.');
  return { ...input, windows };
}

/**
 * Replace a staff's shifts, leave and buffer with optimistic versioning (D10 writeStaffSchedule).
 * Takes the business lock; rejects schedules that strand future active bookings or whose buffer collides.
 */
export async function writeStaffSchedule(
  tx: BusinessDb,
  input: { businessId: string; staffId: string; expectedVersion: number; schedule: StaffScheduleInput },
) {
  const schedule = validateStaffSchedule(input.schedule);
  await lockBusiness(tx, input.businessId);
  const staff = await getStaff(tx, input.businessId, input.staffId);
  if (staff.scheduleVersion !== input.expectedVersion)
    throw new BusinessError('STALE_PREVIEW', 'This schedule changed. Reload before saving.');
  const settings = await tx.businessSettings.findUnique({
    where: { businessId: input.businessId },
    include: { weeklyHours: true },
  });
  if (!settings?.hoursConfiguredAt)
    throw new BusinessError('INVALID_STATE', 'Configure business hours first.');
  const effective: StaffSchedule = {
    windows: schedule.windows ?? settings.weeklyHours,
    leave: schedule.leave,
    bufferMinutes: schedule.bufferMinutes,
  };
  const booked = await tx.booking.findMany({
    where: {
      businessId: input.businessId,
      staffId: input.staffId,
      status: { in: [...ACTIVE_STATUSES] },
      endsAt: { gt: new Date() },
    },
    select: { id: true, startsAt: true, endsAt: true },
  });
  if (booked.some((row) => !scheduleAllows(effective, settings.timezone, row.startsAt, row.endsAt)))
    throw new BusinessError(
      'SCHEDULE_CONFLICT',
      'This schedule conflicts with existing bookings. Move those bookings first.',
    );
  if (
    booked.some((row) =>
      booked.some(
        (other) =>
          other.id !== row.id &&
          other.startsAt >= row.endsAt &&
          other.startsAt.getTime() < row.endsAt.getTime() + schedule.bufferMinutes * 60_000,
      ),
    )
  )
    throw new BusinessError('SCHEDULE_CONFLICT', 'The buffer conflicts with an existing booking.');
  await tx.staffWeeklySchedule.deleteMany({ where: { staffId: input.staffId } });
  await tx.staffLeave.deleteMany({ where: { staffId: input.staffId } });
  if (schedule.windows?.length)
    await tx.staffWeeklySchedule.createMany({
      data: schedule.windows.map((w) => ({ ...w, staffId: input.staffId })),
    });
  if (schedule.leave.length)
    await tx.staffLeave.createMany({
      data: schedule.leave.map((l) => ({
        staffId: input.staffId,
        startsAt: l.startAtUtc,
        endsAt: l.endAtUtc,
        reason: l.reason?.trim() || null,
      })),
    });
  await tx.staff.update({
    where: { id: input.staffId },
    data: {
      bufferMinutes: schedule.bufferMinutes,
      hasCustomSchedule: schedule.windows !== null,
      scheduleVersion: { increment: 1 },
    },
  });
  return await getStaff(tx, input.businessId, input.staffId);
}
