// Provider staffing lifecycle (Provider feature guide, 5 Nov 2026).
// A Provider request built by the staffing wizard (it carries `distribution`) follows the demo flow:
//   Send offer -> worker accepts -> Provider rechecks conflicts and confirms -> slot filled.
// Several workers can be required; the request becomes ASSIGNED only when every slot is confirmed.
// Per-application offer stages live in JobApplication.applicationData (offerSentAt / offerAcceptedAt /
// offerConfirmedAt) so no migration is needed. Internal-first records stay off external feeds through
// visibilityTarget INTERNAL_ONLY until "Publish externally".
import { prisma } from "../../lib/prisma";
import { ForbiddenError, ConflictError } from "../../lib/errors";
import type { JobStatus, UserRole, WeekDay } from "@prisma/client";
import { isScheduleTbc } from "../../lib/schedule";
import { offerIsLive } from "../../lib/offer-window";

export const INTERNAL_ONLY = "INTERNAL_ONLY";
export const PAUSED_PREFIX = "PAUSED:";
export const INTERNAL_MODES = ["INTERNAL_FIRST", "INTERNAL_THEN_EXTERNAL"];

export function isProviderStaffing(job: { distribution?: unknown; requestType?: string | null }): boolean {
  return job.distribution != null || !!job.requestType;
}

export function distributionMode(distribution: unknown): string | null {
  const d = distribution as Record<string, unknown> | null | undefined;
  return d && typeof d.mode === "string" ? d.mode : null;
}

type AppLike = { status: string; applicationData?: unknown };
export type OfferStage = "PENDING" | "ACCEPTED" | "CONFIRMED";

export function offerData(app: { applicationData?: unknown }): Record<string, unknown> {
  const d = app.applicationData;
  return d && typeof d === "object" && !Array.isArray(d) ? { ...(d as Record<string, unknown>) } : {};
}

/** When a staffing offer was sent (ISO string), or null. */
export function offerSentOf(app: { applicationData?: unknown }): Date | null {
  const sent = offerData(app).offerSentAt;
  return typeof sent === "string" ? new Date(sent) : null;
}

export function offerStage(app: AppLike): OfferStage | null {
  if (app.status !== "SELECTED") return null;
  const d = offerData(app);
  // A Plan Manager handoff also ends on SELECTED while the referral stays OPEN. It is a connection, not an offer.
  if (d.handoff) return null;
  if (d.offerConfirmedAt) return "CONFIRMED";
  if (d.offerAcceptedAt) return "ACCEPTED";
  return "PENDING";
}

/**
 * Clash check, run when an offer is sent and again when the Provider confirms.
 * Organisations (Provider applicants) can staff several shifts at once, so only individual workers are checked.
 */
export async function assertWorkerFreeAndEligible(
  workerUserId: string,
  applicantRole: UserRole | string,
  job: { id: string; scheduledStartAt: Date; scheduledEndAt: Date; branchId?: string | null },
  name = "This worker",
) {
  if (applicantRole === "PROVIDER") {
    // An organisation takes the shift for one of its branches, so the branch's hours apply (not per worker).
    if (job.branchId && !isScheduleTbc(job.scheduledStartAt)) await assertWithinBranchHours(job.branchId, job, "This branch");
    return;
  }
  if (applicantRole !== "SUPPORT_WORKER") return;
  if (isScheduleTbc(job.scheduledStartAt)) return; // no times agreed yet, so nothing can clash
  const overlapping = { id: { not: job.id }, scheduledStartAt: { lt: job.scheduledEndAt }, scheduledEndAt: { gt: job.scheduledStartAt } };
  const confirmedJob = await prisma.supportRequest.findFirst({
    where: {
      ...overlapping,
      status: { in: ["ASSIGNED", "IN_PROGRESS"] as JobStatus[] },
      workerConfirmedAt: { not: null },
      OR: [{ assignedWorkerUserId: workerUserId }, { selectedApplicantUserId: workerUserId }],
    },
    select: { title: true },
  });
  if (confirmedJob) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an overlapping confirmed assignment ("${confirmedJob.title}").`);

  const multiSlot = await prisma.jobApplication.findMany({
    where: { applicantUserId: workerUserId, status: "SELECTED", job: { ...overlapping, status: { in: ["OPEN", "ASSIGNED", "IN_PROGRESS"] as JobStatus[] } } },
    select: { applicationData: true, status: true, job: { select: { title: true, scheduledStartAt: true } } },
  });
  const clash = multiSlot.find((a) => offerStage(a) === "CONFIRMED");
  if (clash) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an overlapping confirmed assignment ("${clash.job.title}").`);
  // An open offer that is still live holds the time too: the worker may accept it.
  const pending = multiSlot.find((a) => offerStage(a) === "PENDING" && offerIsLive(offerSentOf(a), a.job.scheduledStartAt));
  if (pending) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an open offer at that time ("${pending.job.title}"). Wait for the answer or let it expire.`);

  const internal = await prisma.internalShiftOffer.findFirst({
    where: { memberUserId: workerUserId, status: "CONFIRMED", job: overlapping },
    select: { job: { select: { title: true } } },
  });
  if (internal) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an overlapping confirmed assignment ("${internal.job.title}").`);

  // The worker's own weekly hours and unavailability (booking flow spec). No hours set = no restriction.
  await assertWithinWorkerHours(workerUserId, job, name);
}

/** Why a worker can't take these hours, for greying them out in lists. Null = free. */
export type Unavailable = "BOOKED" | "OUTSIDE_HOURS" | null;
export async function unavailableReason(
  workerUserId: string,
  job: { id: string; scheduledStartAt: Date; scheduledEndAt: Date },
): Promise<Unavailable> {
  try {
    await assertWorkerFreeAndEligible(workerUserId, "SUPPORT_WORKER", job);
    return null;
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
  }
  try {
    await assertWithinWorkerHours(workerUserId, job);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    return "OUTSIDE_HOURS";
  }
  return "BOOKED";
}

// ─── Hours (Sydney local time: shifts and hours are both set in Sydney) ──────────────────────────────
const SYDNEY_TZ = "Australia/Sydney";
const WEEKDAY_CODE: Record<string, WeekDay> = { Mon: "MON", Tue: "TUE", Wed: "WED", Thu: "THU", Fri: "FRI", Sat: "SAT", Sun: "SUN" };

function sydneyParts(d: Date): { day: WeekDay; date: string; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-AU", { timeZone: SYDNEY_TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return { day: WEEKDAY_CODE[p.weekday], date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const hhmmToMinutes = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

type HourSlot = { dayOfWeek: WeekDay; startTime: string; endTime: string };
type HourBlock = { date: Date; startTime: string | null; endTime: string | null; reason: string | null };

/**
 * Shared rule for workers and branches: the shift must sit inside one of the weekly slots for its day (if any slots
 * are set), and must not overlap a blocked period. No slots set = no weekly restriction. A block with no times
 * blocks the whole day. Shifts crossing midnight are checked on their start date only.
 */
function assertInsideHours(
  slots: HourSlot[],
  blocks: HourBlock[],
  job: { scheduledStartAt: Date; scheduledEndAt: Date },
  subject: { name: string; is: string; what: string },
) {
  const start = sydneyParts(job.scheduledStartAt);
  const end = sydneyParts(job.scheduledEndAt);
  const endMinutes = end.date === start.date ? end.minutes : 24 * 60;
  const startMinutes = start.minutes;

  if (slots.length > 0) {
    const daySlots = slots.filter((s) => s.dayOfWeek === start.day);
    const inside = daySlots.some((s) => hhmmToMinutes(s.startTime) <= startMinutes && hhmmToMinutes(s.endTime) >= endMinutes);
    if (!inside) throw new ConflictError(`${subject.name} ${subject.is} not set to ${subject.what} at that time. Change the shift time or the hours.`);
  }
  for (const b of blocks) {
    if (b.date.toISOString().slice(0, 10) !== start.date) continue;
    const blockFrom = b.startTime && b.endTime ? hhmmToMinutes(b.startTime) : 0;
    const blockTo = b.startTime && b.endTime ? hhmmToMinutes(b.endTime) : 24 * 60;
    if (startMinutes < blockTo && endMinutes > blockFrom) {
      throw new ConflictError(`${subject.name} ${subject.is} marked unavailable at that time${b.reason ? ` (${b.reason})` : ""}.`);
    }
  }
}

/** A worker's own weekly hours and unavailability. A worker with no hours set is not restricted by hours. */
export async function assertWithinWorkerHours(workerUserId: string, job: { scheduledStartAt: Date; scheduledEndAt: Date }, name = "This worker") {
  const profile = await prisma.workerProfile.findUnique({ where: { userId: workerUserId }, select: { id: true } });
  if (!profile) return;
  const start = sydneyParts(job.scheduledStartAt);
  const [slots, blocks] = await Promise.all([
    prisma.workerAvailability.findMany({ where: { workerProfileId: profile.id } }),
    prisma.workerUnavailability.findMany({ where: { workerProfileId: profile.id, date: { gte: new Date(`${start.date}T00:00:00Z`), lte: new Date(`${start.date}T00:00:00Z`) } } }),
  ]);
  assertInsideHours(slots, blocks, job, { name, is: name === "You" ? "are" : "is", what: "work" });
}

/** A Provider branch's hours and unavailability. Applies when the job belongs to a branch. No hours set = not restricted. */
export async function assertWithinBranchHours(branchId: string, job: { scheduledStartAt: Date; scheduledEndAt: Date }, name = "This branch") {
  const start = sydneyParts(job.scheduledStartAt);
  const [slots, blocks] = await Promise.all([
    prisma.branchAvailability.findMany({ where: { branchId } }),
    prisma.branchUnavailability.findMany({ where: { branchId, date: { gte: new Date(`${start.date}T00:00:00Z`), lte: new Date(`${start.date}T00:00:00Z`) } } }),
  ]);
  assertInsideHours(slots, blocks, job, { name, is: "is", what: "take shifts" });
}

/** Confirmed workers on a request: confirmed external offers plus confirmed internal offers. */
export async function confirmedSlotCount(jobId: string, db: Pick<typeof prisma, "jobApplication" | "internalShiftOffer"> = prisma) {
  const [apps, internal] = await Promise.all([
    db.jobApplication.findMany({ where: { jobId, status: "SELECTED" }, select: { status: true, applicationData: true } }),
    db.internalShiftOffer.count({ where: { jobId, status: "CONFIRMED" } }),
  ]);
  return apps.filter((a) => offerStage(a) === "CONFIRMED").length + internal;
}

export interface StaffingSummary {
  workersRequired: number;
  filled: number;
  offersPending: number;
  offersAccepted: number;
  displayStatus: "Draft" | "Live" | "Internal" | "Paused" | "Confirmed" | "Filled" | "Cancelled" | "Expired";
  paused: boolean;
  internalOnly: boolean;
  ownerName: string | null;
}

type SummaryJob = {
  id: string; status: JobStatus; visibilityTarget: string | null; scheduledStartAt: Date;
  workerConfirmedAt: Date | null; workersRequired?: number | null; responsibleAdminUserId?: string | null;
};

export function displayStatusOf(job: SummaryJob, now = new Date()): StaffingSummary["displayStatus"] {
  const paused = !!job.visibilityTarget?.startsWith(PAUSED_PREFIX);
  switch (job.status) {
    case "DRAFT": return "Draft";
    case "CANCELLED": return "Cancelled";
    case "COMPLETED": case "CONFIRMED": return "Filled";
    case "IN_PROGRESS": return "Confirmed";
    case "OFFERED":
      return job.scheduledStartAt <= now ? "Expired" : "Live";
    case "ASSIGNED":
      if (job.workerConfirmedAt) return "Confirmed";
      return job.scheduledStartAt <= now ? "Expired" : "Live";
    case "OPEN":
    default:
      if (job.scheduledStartAt <= now) return "Expired";
      if (paused) return "Paused";
      if (job.visibilityTarget === INTERNAL_ONLY) return "Internal";
      return "Live";
  }
}

/** Slot counts, offer stages and the demo status for a set of requests (one query per table). */
export async function staffingSummaries(jobs: SummaryJob[]): Promise<Map<string, StaffingSummary>> {
  const out = new Map<string, StaffingSummary>();
  if (jobs.length === 0) return out;
  const ids = jobs.map((j) => j.id);
  const ownerIds = [...new Set(jobs.map((j) => j.responsibleAdminUserId).filter((x): x is string => !!x))];
  const [apps, internal, owners] = await Promise.all([
    prisma.jobApplication.findMany({ where: { jobId: { in: ids }, status: "SELECTED" }, select: { jobId: true, status: true, applicationData: true } }),
    prisma.internalShiftOffer.findMany({ where: { jobId: { in: ids }, status: { in: ["PENDING", "ACCEPTED", "CONFIRMED"] } }, select: { jobId: true, status: true } }),
    ownerIds.length ? prisma.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } }) : Promise.resolve([] as { id: string; name: string }[]),
  ]);
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));
  for (const j of jobs) {
    const mine = apps.filter((a) => a.jobId === j.id);
    const ints = internal.filter((o) => o.jobId === j.id);
    const required = Math.max(1, j.workersRequired ?? 1);
    let filled = mine.filter((a) => offerStage(a) === "CONFIRMED").length + ints.filter((o) => o.status === "CONFIRMED").length;
    // Requests assigned through the older single-worker path count as fully staffed once the worker confirmed.
    if (filled === 0 && j.workerConfirmedAt && ["ASSIGNED", "IN_PROGRESS", "COMPLETED", "CONFIRMED"].includes(j.status)) filled = required;
    out.set(j.id, {
      workersRequired: required,
      filled: Math.min(filled, required),
      // Offers only matter while the request is still being staffed.
      offersPending: j.status !== "OPEN" ? 0 : mine.filter((a) => offerStage(a) === "PENDING").length + ints.filter((o) => o.status === "PENDING").length,
      offersAccepted: j.status !== "OPEN" ? 0 : mine.filter((a) => offerStage(a) === "ACCEPTED").length + ints.filter((o) => o.status === "ACCEPTED").length,
      displayStatus: displayStatusOf(j),
      paused: !!j.visibilityTarget?.startsWith(PAUSED_PREFIX),
      internalOnly: j.visibilityTarget === INTERNAL_ONLY || j.visibilityTarget === `${PAUSED_PREFIX}${INTERNAL_ONLY}`,
      ownerName: j.responsibleAdminUserId ? ownerName.get(j.responsibleAdminUserId) ?? null : null,
    });
  }
  return out;
}
