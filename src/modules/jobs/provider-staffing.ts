// Provider staffing lifecycle (Provider feature guide, 5 Nov 2026).
// A Provider request built by the staffing wizard (it carries `distribution`) follows the demo flow:
//   Send offer -> worker accepts -> Provider rechecks credentials/conflicts and confirms -> slot filled.
// Several workers can be required; the request becomes ASSIGNED only when every slot is confirmed.
// Per-application offer stages live in JobApplication.applicationData (offerSentAt / offerAcceptedAt /
// offerConfirmedAt) so no migration is needed. Internal-first records stay off external feeds through
// visibilityTarget INTERNAL_ONLY until "Publish externally".
import { prisma } from "../../lib/prisma";
import { ForbiddenError, ConflictError } from "../../lib/errors";
import { getWorkerChecks } from "../worker-checks/worker-checks.service";
import type { JobStatus, UserRole } from "@prisma/client";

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

export function offerStage(app: AppLike): OfferStage | null {
  if (app.status !== "SELECTED") return null;
  const d = offerData(app);
  if (d.offerConfirmedAt) return "CONFIRMED";
  if (d.offerAcceptedAt) return "ACCEPTED";
  return "PENDING";
}

/**
 * Credentials and clash check, run when an offer is sent and again when the Provider confirms.
 * Organisations (Provider applicants) can staff several shifts at once, so only individual workers are checked.
 */
export async function assertWorkerFreeAndEligible(
  workerUserId: string,
  applicantRole: UserRole | string,
  job: { id: string; scheduledStartAt: Date; scheduledEndAt: Date },
  name = "This worker",
) {
  if (applicantRole !== "SUPPORT_WORKER") return;
  try {
    const checks = await getWorkerChecks(workerUserId);
    if (checks.newWorkRestricted) {
      throw new ForbiddenError(`${name}'s credentials are not current, so they can't be confirmed for new work. Ask them to update their checks first.`);
    }
  } catch (e) {
    if (e instanceof ForbiddenError) throw e; // a non-worker account has no checks to evaluate
  }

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
    select: { applicationData: true, status: true, job: { select: { title: true } } },
  });
  const clash = multiSlot.find((a) => offerStage(a) === "CONFIRMED");
  if (clash) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an overlapping confirmed assignment ("${clash.job.title}").`);

  const internal = await prisma.internalShiftOffer.findFirst({
    where: { memberUserId: workerUserId, status: "CONFIRMED", job: overlapping },
    select: { job: { select: { title: true } } },
  });
  if (internal) throw new ConflictError(`${name} ${name === "You" ? "already have" : "already has"} an overlapping confirmed assignment ("${internal.job.title}").`);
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
