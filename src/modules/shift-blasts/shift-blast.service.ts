// Shift Blast SMS: choose a live request, see which opted-in professionals are eligible and why the
// others are not, then record the send. Sending is simulated — no SMS leaves the platform and nothing
// is charged. Pricing for real SMS is not defined yet.

import type { SupportRequest, UserRole } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../lib/errors";
import { haversineKm } from "../../lib/geo";
import { env } from "../../config/env";
import { getActiveBasePlanKey, hasActiveAddOn } from "../subscriptions/subscription.service";
import { assertCoordinatorPermission } from "../coordinator-connections/coordinator-connection.service";
import { listDoNotInviteIds } from "../saved-professionals/saved-professional.service";
import { visibleWorkerIds } from "../worker-checks/worker-checks.service";
import type { ShiftBlastFilters, SendShiftBlastInput } from "../../validators/shift-blast.schema";
import { isScheduleTbc, SCHEDULE_TBC_LABEL } from "../../lib/schedule";

async function openRequest(senderId: string, role: UserRole, jobId: string) {
  const plan = await getActiveBasePlanKey(senderId, role);
  if (!plan || plan.endsWith("_FREE")) throw new ForbiddenError("Shift Blast needs an active paid plan.");

  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job || job.postedByUserId !== senderId) throw new NotFoundError("We couldn't find that request.");
  if (job.status !== "OPEN" || job.selectedApplicantUserId || job.scheduledStartAt <= new Date()) {
    throw new BadRequestError("Choose a live request that hasn't started and has no offer waiting.");
  }
  if (role === "COORDINATOR" && job.forParticipantUserId !== senderId) {
    const participant = await prisma.user.findUnique({ where: { id: job.forParticipantUserId }, select: { parentUserId: true } });
    if (participant?.parentUserId !== senderId) {
      await assertCoordinatorPermission(senderId, job.forParticipantUserId, "canMessage");
    }
  }
  return job;
}

interface Place { lat: number | null; lng: number | null; suburb: string | null }

// Real distance when both sides have coordinates; otherwise only the same suburb counts.
function areaCheck(job: SupportRequest, place: Place, radiusKm: number) {
  if (job.lat !== null && job.lng !== null && place.lat !== null && place.lng !== null) {
    const km = haversineKm(Number(job.lat), Number(job.lng), place.lat, place.lng);
    return { distanceKm: Math.round(km), reason: km > radiusKm ? "Outside chosen radius" : null };
  }
  const same = !!place.suburb && !!job.suburb && place.suburb.trim().toLowerCase() === job.suburb.trim().toLowerCase();
  return { distanceKm: null, reason: same ? null : "Distance can't be confirmed" };
}

const offers = (services: unknown, category: string) => Array.isArray(services) && services.includes(category);

interface Candidate { userId: string; name: string; type: "WORKER" | "PROVIDER"; distanceKm: number | null; reason: string | null }

// Only people who opted in to shift SMS are ever listed.
async function candidates(senderId: string, role: UserRole, job: SupportRequest, filters: ShiftBlastFilters): Promise<Candidate[]> {
  const [workers, providers, blocked, responded, earlier, hasSpeed] = await Promise.all([
    filters.recipientType === "PROVIDERS" ? [] : prisma.workerProfile.findMany({
      where:  { smsShiftOptIn: true, user: { status: "ACTIVE", accountType: "SELF", roles: { some: { role: "SUPPORT_WORKER" } } } },
      select: { userId: true, suburb: true, lat: true, lng: true, servicesOffered: true, isAvailableNow: true, user: { select: { name: true } } },
    }),
    filters.recipientType === "WORKERS" ? [] : prisma.providerProfile.findMany({
      where:  { smsShiftOptIn: true, userId: { not: senderId }, user: { status: "ACTIVE", roles: { some: { role: "PROVIDER" } } } },
      select: { userId: true, businessName: true, coreServices: true, serviceAreas: true, user: { select: { name: true, defaultSuburb: true } } },
    }),
    listDoNotInviteIds(senderId, job.forParticipantUserId),
    prisma.jobApplication.findMany({ where: { jobId: job.id }, select: { applicantUserId: true } }),
    prisma.shiftBlast.findMany({ where: { jobId: job.id }, select: { recipientUserIds: true } }),
    filters.availableNowOnly && role === "COORDINATOR" ? hasActiveAddOn(senderId, role, "COORDINATOR_SPEED") : Promise.resolve(true),
  ]);
  if (filters.availableNowOnly && !hasSpeed) throw new ForbiddenError("The Available Now filter needs the Speed add-on.");

  const respondedIds = new Set(responded.map((r) => r.applicantUserId));
  const blastedIds = new Set(earlier.flatMap((b) => b.recipientUserIds));
  const checked = new Set(await visibleWorkerIds(workers.map((w) => w.userId)));

  const common = (userId: string) =>
    blocked.has(userId) ? "On your Do not invite list"
    : respondedIds.has(userId) ? "Already responded to this request"
    : blastedIds.has(userId) ? "Already included in a blast for this request"
    : null;

  const workerRows: Candidate[] = workers.map((w) => {
    const area = areaCheck(job, w, filters.radiusKm);
    const reason = area.reason
      ?? (filters.availableNowOnly && !w.isAvailableNow ? "Available Now filter not met" : null)
      ?? (offers(w.servicesOffered, job.category) ? null : "Service not offered")
      ?? (checked.has(w.userId) ? null : "Required worker checks need attention")
      ?? common(w.userId);
    return { userId: w.userId, name: w.user.name, type: "WORKER", distanceKm: area.distanceKm, reason };
  });

  const providerRows: Candidate[] = providers.map((p) => {
    const areas = Array.isArray(p.serviceAreas) ? p.serviceAreas.filter((a): a is string => typeof a === "string") : [];
    const inArea = areas.some((a) => a.trim().toLowerCase() === (job.suburb ?? "").trim().toLowerCase());
    const area = areaCheck(job, { lat: null, lng: null, suburb: inArea ? job.suburb : p.user.defaultSuburb }, filters.radiusKm);
    const reason = area.reason
      ?? (filters.availableNowOnly ? "Available Now filter not met" : null)
      ?? (offers(p.coreServices, job.category) ? null : "Service not offered")
      ?? common(p.userId);
    return { userId: p.userId, name: p.businessName || p.user.name, type: "PROVIDER", distanceKm: area.distanceKm, reason };
  });

  return [...workerRows, ...providerRows];
}

function messageText(job: SupportRequest) {
  const starts = isScheduleTbc(job.scheduledStartAt) ? SCHEDULE_TBC_LABEL
    : job.scheduledStartAt.toLocaleString("en-AU", { timeZone: "Australia/Sydney", dateStyle: "medium", timeStyle: "short" });
  const link = `${env.CORS_ORIGIN.split(",")[0].trim().replace(/\/$/, "")}/jobs/${job.id}`;
  return `Shiftify support request: ${job.title}, ${job.suburb}. Starts ${starts}. Review eligibility and respond: ${link}`;
}

export async function previewBlast(senderId: string, role: UserRole, filters: ShiftBlastFilters) {
  const job = await openRequest(senderId, role, filters.jobId);
  const rows = await candidates(senderId, role, job, filters);
  return {
    eligible: rows.filter((r) => !r.reason),
    excluded: rows.filter((r) => r.reason),
    messageText: messageText(job),
    simulated: true,
  };
}

export async function sendBlast(senderId: string, role: UserRole, input: SendShiftBlastInput) {
  const { recipientUserIds, ...filters } = input;
  const job = await openRequest(senderId, role, filters.jobId);
  // Eligibility is worked out again here; the browser's list is never trusted.
  const eligible = new Set((await candidates(senderId, role, job, filters)).filter((r) => !r.reason).map((r) => r.userId));
  const chosen = [...new Set(recipientUserIds)];
  if (chosen.some((id) => !eligible.has(id))) {
    throw new BadRequestError("The eligible recipients have changed. Review the list again.");
  }
  return prisma.shiftBlast.create({
    data: {
      senderUserId: senderId,
      senderRole: role,
      jobId: job.id,
      recipientType: filters.recipientType,
      radiusKm: filters.radiusKm,
      availableNowOnly: filters.availableNowOnly,
      recipientUserIds: chosen,
      messageText: messageText(job),
    },
  });
}

export async function listBlasts(senderId: string) {
  const blasts = await prisma.shiftBlast.findMany({ where: { senderUserId: senderId }, orderBy: { createdAt: "desc" }, take: 50 });
  const [jobs, users] = await Promise.all([
    prisma.supportRequest.findMany({ where: { id: { in: blasts.map((b) => b.jobId) } }, select: { id: true, title: true } }),
    prisma.user.findMany({ where: { id: { in: [...new Set(blasts.flatMap((b) => b.recipientUserIds))] } }, select: { id: true, name: true } }),
  ]);
  const titles = new Map(jobs.map((j) => [j.id, j.title]));
  const names = new Map(users.map((u) => [u.id, u.name]));
  return blasts.map((b) => ({
    ...b,
    jobTitle: titles.get(b.jobId) ?? null,
    recipients: b.recipientUserIds.map((id) => ({ userId: id, name: names.get(id) ?? "Former user" })),
  }));
}
