// Worker Checks (client demo sites, Nov 2026): reviewer-recorded checks for each individual worker, the
// engaging party's suitability review, and the blocking that follows. Rules live in worker-checks.model.ts.
//
// Blocking is switched on with ENABLE_WORKER_CHECK_GATES=true. Keep it off until the worker "Documents &
// Checks" screen and the Admin review screen are live, otherwise no worker can pass.
//
// Engagers see scoped summaries only: no raw documents, screening numbers, dates of birth or addresses.
// Not built: official register or screening database integration.

import { prisma } from "../../lib/prisma";
import { ApiError, BadRequestError, ForbiddenError, NotFoundError } from "../../lib/errors";
import type { UserRole } from "@prisma/client";
import {
  CHECK_DEFINITIONS, CORE_SCOPE, REVIEW_RESULTS, SELF_RECORDED_CHECKS, SERVICE_FLAGS, STATUS_LABEL,
  effectiveStatus, explanationFor, findDefinition, fingerprint, needsReplacement, requestScope, requiredDefinitions,
  type CheckConfig, type CheckScope, type CheckStatus, type ReviewResult,
} from "./worker-checks.model";

export const workerCheckGatesOn = () => process.env.ENABLE_WORKER_CHECK_GATES === "true";

export interface WorkerCheck {
  key: string;
  label: string;
  explanation: string;
  status: CheckStatus;
  statusLabel: string;
  checkedAt: string | null;
  expiresAt: string | null;
  reviewer: string | null;
  reason: string | null;
  submittedAt: string | null;
  documentId: string | null;
  needsNewEvidence: boolean;
  version: number;
}

interface LoadedWorker {
  id: string;
  name: string;
  avatarUrl: string | null;
  config: CheckConfig;
  checks: Map<string, WorkerCheck>;
}

const iso = (d?: Date | null) => (d ? d.toISOString() : null);

// ── Loading ──────────────────────────────────────────────────────────────────

async function loadWorkers(workerUserIds: string[]): Promise<Map<string, LoadedWorker>> {
  const ids = [...new Set(workerUserIds)];
  const out = new Map<string, LoadedWorker>();
  if (ids.length === 0) return out;

  const [users, records, configs] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ids }, roles: { some: { role: "SUPPORT_WORKER" } } },
      select: {
        id: true, name: true, avatarUrl: true, emailVerified: true, phoneVerified: true, parentUserId: true,
        workerProfile: {
          select: {
            ageGroupsSupported: true, canTransportParticipants: true, servicesOffered: true, subServices: true,
            highIntensitySkills: true, workType: true, declarationStatement: true, ndisCodeAccepted: true,
          },
        },
      },
    }),
    prisma.workerCheckRecord.findMany({ where: { workerUserId: { in: ids } } }),
    prisma.workerCheckConfig.findMany({ where: { workerUserId: { in: ids } } }),
  ]);

  const now = new Date();
  for (const user of users) {
    const profile = user.workerProfile;
    const stored = configs.find((c) => c.workerUserId === user.id);
    const services = requestScope([profile?.servicesOffered, profile?.subServices]);
    const hasHighIntensity = Array.isArray(profile?.highIntensitySkills) && profile.highIntensitySkills.length > 0;
    // A flag is required when the worker ticked it or the profile advertises that kind of service.
    const config: CheckConfig = {
      independent: stored?.independent ?? !(user.parentUserId || /provider|employ/i.test(profile?.workType ?? "")),
      children: !!stored?.children || requestScope([profile?.ageGroupsSupported]).children === true,
      transport: !!stored?.transport || !!profile?.canTransportParticipants,
      professional: !!stored?.professional || services.professional === true,
      specialist: !!stored?.specialist || services.specialist === true || hasHighIntensity,
      qualification: !!stored?.qualification,
    };

    const selfRecorded: Record<string, boolean> = {
      contact: user.emailVerified && user.phoneVerified,
      declaration: !!(profile?.declarationStatement && profile.ndisCodeAccepted),
    };
    const checks = new Map<string, WorkerCheck>();
    for (const definition of CHECK_DEFINITIONS) {
      const record = records.find((r) => r.workerUserId === user.id && r.checkId === definition.id);
      const stateFromRecord = record ? { ...record, status: record.status as CheckStatus } : undefined;
      const status: CheckStatus = !record && SELF_RECORDED_CHECKS.includes(definition.id)
        ? (selfRecorded[definition.id] ? "CHECKED" : "NOT_SUBMITTED")
        : effectiveStatus(stateFromRecord, now);
      checks.set(definition.id, {
        key: definition.id,
        label: definition.label,
        explanation: explanationFor(definition),
        status,
        statusLabel: STATUS_LABEL[status],
        checkedAt: iso(record?.checkedAt),
        expiresAt: iso(record?.expiresAt),
        reviewer: record?.reviewerName ?? null,
        reason: record?.reason ?? null,
        submittedAt: iso(record?.submittedAt),
        documentId: record?.documentId ?? null,
        needsNewEvidence: needsReplacement(stateFromRecord, now),
        version: record?.version ?? 0,
      });
    }
    out.set(user.id, { id: user.id, name: user.name, avatarUrl: user.avatarUrl, config, checks });
  }
  return out;
}

async function loadWorker(workerUserId: string): Promise<LoadedWorker> {
  const worker = (await loadWorkers([workerUserId])).get(workerUserId);
  if (!worker) throw new NotFoundError("Support worker not found");
  return worker;
}

function evaluate(worker: LoadedWorker, scope: CheckScope = {}) {
  const checks = requiredDefinitions(worker.config, scope).map((d) => worker.checks.get(d.id) as WorkerCheck);
  const missing = checks.filter((c) => c.status !== "CHECKED");
  return {
    checks,
    missing: missing.map((c) => c.label),
    ready: missing.length === 0,
    completed: checks.length - missing.length,
    total: checks.length,
    summary: missing.length === 0 ? "Required checks complete" : "Checks need attention",
    snapshotHash: fingerprint(checks.map((c) => ({ id: c.key, status: c.status, version: c.version, expiresAt: c.expiresAt }))),
  };
}

export async function getWorkerChecks(workerUserId: string, scope: CheckScope = {}) {
  const worker = await loadWorker(workerUserId);
  return {
    worker: { id: worker.id, name: worker.name, avatarUrl: worker.avatarUrl },
    requirements: worker.config,
    ...evaluate(worker, scope),
  };
}

// ── Worker: submit, service requirements, request a review ───────────────────

async function writeCheck(input: {
  workerUserId: string; checkId: string; from: CheckStatus; to: CheckStatus; reason: string;
  actorUserId: string; actorLabel: string;
  data: {
    checkedAt?: Date | null; expiresAt?: Date | null; reviewerUserId?: string | null; reviewerName?: string | null;
    reason?: string | null; requiresReplacement?: boolean; documentId?: string | null; consentAt?: Date | null; submittedAt?: Date | null;
  };
}) {
  const { workerUserId, checkId, to, data } = input;
  await prisma.$transaction([
    prisma.workerCheckRecord.upsert({
      where: { workerUserId_checkId: { workerUserId, checkId } },
      create: { workerUserId, checkId, status: to, version: 1, ...data },
      update: { status: to, version: { increment: 1 }, ...data },
    }),
    prisma.workerCheckAudit.create({
      data: {
        workerUserId, checkId, fromStatus: input.from, toStatus: to, reason: input.reason,
        actorUserId: input.actorUserId, actorLabel: input.actorLabel,
      },
    }),
  ]);
}

export async function submitCheck(workerUserId: string, checkId: string, input: { consent?: boolean; documentId?: string | null }) {
  if (!findDefinition(checkId)) throw new NotFoundError("Unknown check");
  if (input.consent !== true) throw new BadRequestError("Confirm that you authorise the described check before submitting.");
  const worker = await loadWorker(workerUserId);
  const current = worker.checks.get(checkId) as WorkerCheck;
  if (current.status === "SUBMITTED" || current.status === "UNDER_REVIEW") {
    throw new BadRequestError("This submission is already waiting for review. Submission does not establish verification.");
  }
  if (input.documentId) {
    const document = await prisma.document.findFirst({
      where: { id: input.documentId, userId: workerUserId, supersededAt: null },
      select: { id: true },
    });
    if (!document) throw new BadRequestError("Choose one of your current uploaded documents as evidence.");
  }
  const now = new Date();
  await writeCheck({
    workerUserId, checkId, from: current.status, to: "SUBMITTED", reason: "Evidence submitted by the worker",
    actorUserId: workerUserId, actorLabel: "Worker",
    data: {
      checkedAt: null, expiresAt: null, reviewerUserId: null, reviewerName: null, reason: null,
      requiresReplacement: false, documentId: input.documentId ?? null, consentAt: now, submittedAt: now,
    },
  });
  return getWorkerChecks(workerUserId);
}

export async function saveRequirements(workerUserId: string, input: Record<string, unknown>) {
  await loadWorker(workerUserId);
  const data = {
    independent: input.independent !== false,
    ...(Object.fromEntries(SERVICE_FLAGS.map((flag) => [flag, input[flag] === true])) as Record<(typeof SERVICE_FLAGS)[number], boolean>),
  };
  await prisma.workerCheckConfig.upsert({ where: { workerUserId }, create: { workerUserId, ...data }, update: data });
  return getWorkerChecks(workerUserId);
}

/** Records the request only. The check status does not change. */
export async function requestCheckReview(workerUserId: string, input: { checkId?: string; reason?: string }) {
  const checkId = input.checkId || "screening";
  if (!findDefinition(checkId)) throw new NotFoundError("Unknown check");
  const reason = (input.reason ?? "").trim().slice(0, 300) || "Worker requested a review";
  const worker = await loadWorker(workerUserId);
  const status = (worker.checks.get(checkId) as WorkerCheck).status;
  await prisma.workerCheckAudit.create({
    data: { workerUserId, checkId, fromStatus: status, toStatus: status, reason, actorUserId: workerUserId, actorLabel: "Worker" },
  });
  return { recorded: true };
}

// ── Admin review ─────────────────────────────────────────────────────────────

export async function listReviewQueue() {
  const waiting = await prisma.workerCheckRecord.findMany({
    where: { status: { in: ["SUBMITTED", "UNDER_REVIEW"] } },
    orderBy: { submittedAt: "asc" },
    take: 200,
  });
  const workers = await prisma.user.findMany({
    where: { id: { in: [...new Set(waiting.map((r) => r.workerUserId))] } },
    select: { id: true, name: true, avatarUrl: true },
  });
  return waiting.map((r) => ({
    worker: workers.find((w) => w.id === r.workerUserId) ?? null,
    checkId: r.checkId,
    label: findDefinition(r.checkId)?.label ?? r.checkId,
    status: r.status as CheckStatus,
    statusLabel: STATUS_LABEL[r.status as CheckStatus],
    submittedAt: iso(r.submittedAt),
    documentId: r.documentId,
  }));
}

export async function getWorkerChecksForReviewer(workerUserId: string) {
  const [checks, history] = await Promise.all([
    getWorkerChecks(workerUserId),
    prisma.workerCheckAudit.findMany({ where: { workerUserId }, orderBy: { createdAt: "desc" }, take: 50 }),
  ]);
  return {
    ...checks,
    history: history.map((h) => ({ ...h, label: findDefinition(h.checkId)?.label ?? h.checkId })),
  };
}

export async function reviewCheck(
  adminUserId: string, workerUserId: string, checkId: string,
  input: { result?: string; reason?: string; expiresAt?: string | null },
) {
  const definition = findDefinition(checkId);
  if (!definition) throw new NotFoundError("Unknown check");
  if (adminUserId === workerUserId) throw new ForbiddenError("You can't review your own checks.");
  const result = input.result as ReviewResult;
  if (!REVIEW_RESULTS.includes(result)) throw new BadRequestError("Choose a review result.");
  const reason = (input.reason ?? "").trim();
  if (!reason || reason.length > 300) throw new BadRequestError("Enter a review reason of up to 300 characters.");

  const worker = await loadWorker(workerUserId);
  const current = worker.checks.get(checkId) as WorkerCheck;
  if (result === "CHECKED" && current.needsNewEvidence) {
    throw new BadRequestError("Replacement evidence must be submitted before this check can be completed.");
  }
  let expiresAt: Date | null = null;
  if (result === "CHECKED" && definition.hasExpiry) {
    expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date()) {
      throw new BadRequestError(checkId === "banning" ? "Enter a future review due date." : "Enter a future valid-until date.");
    }
  }
  const admin = await prisma.user.findUnique({ where: { id: adminUserId }, select: { name: true } });
  await writeCheck({
    workerUserId, checkId, from: current.status, to: result, reason,
    actorUserId: adminUserId, actorLabel: admin?.name ?? "Reviewer",
    data: {
      reason,
      requiresReplacement: current.needsNewEvidence || result === "REVOKED",
      reviewerUserId: adminUserId,
      reviewerName: admin?.name ?? "Reviewer",
      // A later non-Checked result keeps the earlier expiry so the history stays readable.
      ...(result === "CHECKED" ? { checkedAt: new Date(), expiresAt } : {}),
    },
  });
  return getWorkerChecksForReviewer(workerUserId);
}

// ── Engagers ─────────────────────────────────────────────────────────────────

// Workers this engager actually deals with: applicants to their requests, people they invited, saved or assigned.
async function connectedUserIds(engagerUserId: string): Promise<string[]> {
  const [apps, invites, saved, assigned, team] = await Promise.all([
    prisma.jobApplication.findMany({ where: { job: { postedByUserId: engagerUserId } }, select: { applicantUserId: true }, take: 500 }),
    prisma.jobInvite.findMany({ where: { invitedByUserId: engagerUserId }, select: { invitedUserId: true }, take: 500 }),
    prisma.savedProfessional.findMany({ where: { ownerUserId: engagerUserId }, select: { professionalUserId: true }, take: 500 }),
    prisma.supportRequest.findMany({ where: { postedByUserId: engagerUserId, assignedWorkerUserId: { not: null } }, select: { assignedWorkerUserId: true }, take: 500 }),
    prisma.user.findMany({ where: { parentUserId: engagerUserId }, select: { id: true }, take: 500 }),
  ]);
  const ids = new Set<string>([
    ...apps.map((a) => a.applicantUserId), ...invites.map((i) => i.invitedUserId),
    ...saved.map((s) => s.professionalUserId), ...assigned.map((a) => a.assignedWorkerUserId as string),
    ...team.map((t) => t.id),
  ]);
  return [...ids];
}

async function assertCanView(engagerUserId: string, workerUserId: string) {
  if (engagerUserId === workerUserId) return;
  // loadWorker refuses anyone who is not a Support Worker, so connection is the only check needed here.
  const ids = await connectedUserIds(engagerUserId);
  if (!ids.includes(workerUserId)) throw new ForbiddenError("You can view checks only for workers connected to your requests, invitations or saved list.");
}

const SUBMITTED_DOC_SELECT = { id: true, docType: true, title: true, uploadedAt: true, expiryDate: true } as const;

/** Connected workers with their check summary and how many documents they have uploaded. */
export async function listWorkerDocuments(engagerUserId: string) {
  // loadWorkers keeps Support Workers only, which saves a separate round trip for that filter.
  const ids = await connectedUserIds(engagerUserId);
  const [workers, counts] = await Promise.all([
    loadWorkers(ids),
    prisma.document.groupBy({ by: ["userId"], where: { userId: { in: ids }, supersededAt: null }, _count: { _all: true } }),
  ]);
  return [...workers.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 100)
    .map((w) => {
      const { ready, summary, missing } = evaluate(w);
      return {
        worker: { id: w.id, name: w.name, avatarUrl: w.avatarUrl },
        documentCount: counts.find((c) => c.userId === w.id)?._count._all ?? 0,
        ready, summary, missing,
      };
    });
}

/** Strips the evidence reference: engagers get the summary, never the file behind it. */
const forEngager = ({ documentId: _documentId, reason: _reason, ...check }: WorkerCheck) => check;

export async function getWorkerDocumentsForEngager(engagerUserId: string, workerUserId: string) {
  await assertCanView(engagerUserId, workerUserId);
  const worker = await loadWorker(workerUserId);
  const [documents, reviews] = await Promise.all([
    prisma.document.findMany({ where: { userId: workerUserId, supersededAt: null }, orderBy: { uploadedAt: "desc" }, select: SUBMITTED_DOC_SELECT }),
    prisma.engagementReview.findMany({ where: { reviewerUserId: engagerUserId, workerUserId }, orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  const current = evaluate(worker);
  return {
    worker: { id: worker.id, name: worker.name, avatarUrl: worker.avatarUrl },
    documents,
    ...current,
    checks: current.checks.map(forEngager),
    reviews: reviews.map(({ checksSnapshot, snapshotHash, ...review }) => ({
      ...review,
      stale: !isCurrent(worker, { checksSnapshot, snapshotHash }),
    })),
  };
}

function snapshotScope(snapshot: unknown): CheckScope {
  const scope = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) ? (snapshot as { scope?: unknown }).scope : null;
  return scope && typeof scope === "object" ? (scope as CheckScope) : {};
}

/** A review stays current while the worker is ready and nothing in its recorded scope has changed. */
function isCurrent(worker: LoadedWorker, review: { checksSnapshot: unknown; snapshotHash: string }) {
  const now = evaluate(worker, snapshotScope(review.checksSnapshot));
  return now.ready && now.snapshotHash === review.snapshotHash;
}

export async function recordEngagementReview(
  reviewerUserId: string, reviewerRole: UserRole, workerUserId: string,
  input: { jobId?: string | null; engagingParty?: string; acknowledged?: boolean },
) {
  await assertCanView(reviewerUserId, workerUserId);
  if (!input.acknowledged) throw new BadRequestError("Confirm the suitability acknowledgement before recording the review.");
  const party = (input.engagingParty ?? "").trim();
  if (!party || party.length > 100) throw new BadRequestError("Enter the engaging person or organisation (up to 100 characters).");

  let scope: CheckScope = {};
  if (input.jobId) {
    const job = await prisma.supportRequest.findUnique({ where: { id: input.jobId }, select: JOB_SCOPE_SELECT });
    if (!job || job.postedByUserId !== reviewerUserId) throw new ForbiddenError("You can record a review only for your own request.");
    scope = jobScope(job);
  }
  const worker = await loadWorker(workerUserId);
  const result = evaluate(worker, scope);
  if (!result.ready) throw new BadRequestError("Resolve the outstanding requirements before recording a completed engagement review.");
  return prisma.engagementReview.create({
    data: {
      reviewerUserId, reviewerRole, workerUserId, jobId: input.jobId ?? null, engagingParty: party, acknowledged: true,
      checksSnapshot: { scope: { ...scope }, checks: result.checks.map((c) => ({ key: c.key, status: c.status, expiresAt: c.expiresAt })) },
      snapshotHash: result.snapshotHash,
    },
  });
}

// ── Blocking (only when ENABLE_WORKER_CHECK_GATES=true) ──────────────────────

const JOB_SCOPE_SELECT = {
  postedByUserId: true, title: true, description: true, category: true, subcategory: true,
  selectedTasks: true, workerPreferences: true, travelRequired: true,
} as const;

type ScopedJob = {
  title: string; description: string; category: string; subcategory: string | null;
  selectedTasks: unknown; workerPreferences: unknown; travelRequired: string | null;
};

function jobScope(job: ScopedJob): CheckScope {
  // "No transport needed" must not require a licence, so only affirmative transport settings are read.
  const prefs = job.workerPreferences && typeof job.workerPreferences === "object"
    ? Object.entries(job.workerPreferences as Record<string, unknown>).filter(([, v]) => v !== false && v !== null && v !== "" && v !== "NO")
    : [];
  const travel = job.travelRequired === "PARTICIPANT_TRANSPORT" ? "transport" : null;
  return { ...CORE_SCOPE, ...requestScope([job.title, job.description, job.category, job.subcategory, job.selectedTasks, prefs, travel]) };
}

const blocked = (message: string) => new ApiError(403, "WORKER_CHECKS_REQUIRED", message);

async function scopeForJob(jobId?: string): Promise<CheckScope> {
  if (!jobId) return {};
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_SCOPE_SELECT });
  return job ? jobScope(job) : {};
}

/**
 * Worker's own gate. With a jobId only that request's requirements apply; without one (publishing a profile,
 * offering availability) every advertised service must be cleared.
 */
export async function assertWorkerChecksReady(workerUserId: string, jobId?: string) {
  if (!workerCheckGatesOn()) return;
  const result = evaluate(await loadWorker(workerUserId), await scopeForJob(jobId));
  if (!result.ready) {
    throw blocked(`Complete required checks first. Your required checks are incomplete or no longer current: ${result.missing.join(", ")}. Open Documents & Checks.`);
  }
}

/** An engager offering or confirming work for an individual worker: checks ready and a current suitability review. */
export async function assertEngagementReady(reviewerUserId: string, workerUserId: string, jobId: string) {
  if (!workerCheckGatesOn()) return;
  const worker = await loadWorker(workerUserId);
  const result = evaluate(worker, await scopeForJob(jobId));
  if (!result.ready) {
    throw blocked(`Required worker checks need attention. ${worker.name} can't proceed while these need attention: ${result.missing.join(", ")}.`);
  }
  const reviews = await prisma.engagementReview.findMany({
    where: { reviewerUserId, workerUserId, OR: [{ jobId }, { jobId: null }] },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  if (!reviews.some((review) => isCurrent(worker, review))) {
    throw new ApiError(403, "ENGAGEMENT_REVIEW_REQUIRED", `Record an engagement suitability review for ${worker.name} before continuing.`);
  }
}

/** For discovery lists: the subset of these workers who may be shown. Everyone, while blocking is off. */
export async function visibleWorkerIds(workerUserIds: string[]): Promise<string[]> {
  if (!workerCheckGatesOn()) return workerUserIds;
  const workers = await loadWorkers(workerUserIds);
  return workerUserIds.filter((id) => {
    const worker = workers.get(id);
    return !!worker && evaluate(worker).ready;
  });
}
