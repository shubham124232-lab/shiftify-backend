// Worker Checks (worker verification guide, 30 Oct 2026; SC feature guide, 27 Oct 2026).
//
// Builds each individual worker's check summary from the evidence Shiftify already holds (verified documents
// and profile confirmations), and records the engaging party's suitability review. Rules from the guide:
//  • Upload alone never becomes Checked — only an admin-verified document does.
//  • Missing or expired core checks restrict new work; a service-specific problem restricts only that service.
//  • An organisation's registration does not verify the individual workers it supplies.
//  • Engagers see scoped summaries only: no raw documents, screening numbers, dates of birth or addresses.
//  • The review snapshot goes stale when a required check changes.
// Not built here (production items in the guide): official register / screening database integration and the
// restricted admin reviewer queue for checks that have no document (e.g. banning-order searches).

import { createHash } from "crypto";
import { prisma } from "../../lib/prisma";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../lib/errors";
import type { DocumentType, UserRole } from "@prisma/client";

const db = prisma;

export type CheckStatus =
  | "NOT_SUBMITTED" | "SUBMITTED" | "UNDER_REVIEW" | "CHECKED" | "MORE_INFO_NEEDED"
  | "UNABLE_TO_VERIFY" | "EXPIRED" | "SUSPENDED" | "REVOKED" | "NOT_APPLICABLE";

export const STATUS_LABEL: Record<CheckStatus, string> = {
  NOT_SUBMITTED: "Not submitted", SUBMITTED: "Submitted", UNDER_REVIEW: "Under review", CHECKED: "Checked",
  MORE_INFO_NEEDED: "More information needed", UNABLE_TO_VERIFY: "Unable to verify", EXPIRED: "Expired",
  SUSPENDED: "Suspended", REVOKED: "Revoked", NOT_APPLICABLE: "Not applicable",
};

export interface WorkerCheck {
  key: string;
  label: string;
  scope: "CORE" | "SERVICE";
  appliesTo: string;
  explanation: string;
  status: CheckStatus;
  statusLabel: string;
  checkedAt: string | null;
  expiresAt: string | null;
  nextAction: string | null;
}

const DAY = 24 * 60 * 60 * 1000;
const iso = (d?: Date | null) => (d ? d.toISOString() : null);
const SCOPE_NOTE = "Scope and evidence must match the claimed service.";

function docStatus(doc: { status: string; expiryDate: Date | null } | undefined): CheckStatus {
  if (!doc) return "NOT_SUBMITTED";
  if (doc.status === "EXPIRED" || (doc.expiryDate && doc.expiryDate.getTime() < Date.now())) return "EXPIRED";
  if (doc.status === "VERIFIED") return "CHECKED";
  if (doc.status === "REJECTED") return "MORE_INFO_NEEDED";
  return "UNDER_REVIEW"; // UPLOADED: submitted and waiting for an authorised reviewer — upload is not verification
}

const NEXT: Partial<Record<CheckStatus, string>> = {
  NOT_SUBMITTED: "Worker to submit evidence",
  UNDER_REVIEW: "Awaiting authorised Shiftify review",
  MORE_INFO_NEEDED: "Worker to correct and resubmit",
  EXPIRED: "Worker to submit replacement evidence for a fresh check",
};

function isChildRelated(ageGroups: unknown): boolean {
  return Array.isArray(ageGroups) && ageGroups.some((g) => typeof g === "string" && /child|young/i.test(g));
}

export async function getWorkerChecks(workerUserId: string) {
  const user = await prisma.user.findUnique({
    where: { id: workerUserId },
    select: { id: true, name: true, avatarUrl: true, emailVerified: true, phoneVerified: true, roles: { select: { role: true } } },
  });
  if (!user || !user.roles.some((r) => r.role === "SUPPORT_WORKER")) throw new NotFoundError("Support worker not found");
  const profile = await prisma.workerProfile.findUnique({ where: { userId: workerUserId } });
  const docs = await prisma.document.findMany({
    where: { userId: workerUserId, supersededAt: null },
    orderBy: { uploadedAt: "desc" },
    select: { docType: true, status: true, expiryDate: true, verifiedAt: true },
  });
  const latest = (t: DocumentType) => docs.find((d) => d.docType === t);
  const fromDoc = (key: string, label: string, scope: WorkerCheck["scope"], appliesTo: string, explanation: string, t: DocumentType): WorkerCheck => {
    const d = latest(t);
    const status = docStatus(d);
    return { key, label, scope, appliesTo, explanation, status, statusLabel: STATUS_LABEL[status],
      checkedAt: status === "CHECKED" || status === "EXPIRED" ? iso(d?.verifiedAt ?? null) : null,
      expiresAt: iso(d?.expiryDate ?? null), nextAction: NEXT[status] ?? null };
  };
  const notApplicable = (key: string, label: string, appliesTo: string, reason: string): WorkerCheck => ({
    key, label, scope: "SERVICE", appliesTo, explanation: reason, status: "NOT_APPLICABLE", statusLabel: STATUS_LABEL.NOT_APPLICABLE,
    checkedAt: null, expiresAt: null, nextAction: null,
  });

  const contactOk = user.emailVerified && user.phoneVerified;
  const declared = !!(profile?.declarationStatement && profile?.ndisCodeAccepted);
  const rtw: CheckStatus = profile?.rightToWork
    ? (profile.visaExpiry && profile.visaExpiry.getTime() < Date.now() ? "EXPIRED" : "UNDER_REVIEW")
    : "NOT_SUBMITTED";

  const checks: WorkerCheck[] = [
    { key: "contact", label: "Email and mobile", scope: "CORE", appliesTo: "All workers",
      explanation: "Email and mobile confirmation does not establish identity.",
      status: contactOk ? "CHECKED" : "NOT_SUBMITTED", statusLabel: STATUS_LABEL[contactOk ? "CHECKED" : "NOT_SUBMITTED"],
      checkedAt: null, expiresAt: null, nextAction: contactOk ? null : "Worker to confirm both contact channels" },
    fromDoc("identity", "Identity", "CORE", "All workers", `Identity verification service or documented identity review. ${SCOPE_NOTE}`, "PHOTO_ID"),
    fromDoc("ndis_screening", "NDIS Worker Screening", "CORE", "All NDIS workers using Shiftify", "Current status through an authorised screening route. A pending application or uploaded card alone does not complete the check.", "NDIS_SCREENING"),
    { key: "banning_orders", label: "NDIS and aged care banning orders", scope: "CORE", appliesTo: "All workers",
      explanation: "Relevant official registers and review of possible matches. Possible matches require human review. Restrictions depend on the order.",
      status: "UNDER_REVIEW", statusLabel: STATUS_LABEL.UNDER_REVIEW, checkedAt: null, expiresAt: null,
      nextAction: "Register search is recorded by an authorised Shiftify reviewer" },
    { key: "right_to_work", label: "Right to work", scope: "CORE", appliesTo: "Workers seeking work",
      explanation: `Permitted evidence review including visa conditions where applicable. ${SCOPE_NOTE}`,
      status: rtw, statusLabel: STATUS_LABEL[rtw], checkedAt: null, expiresAt: iso(profile?.visaExpiry ?? null), nextAction: NEXT[rtw] ?? null },
    fromDoc("first_aid", "First Aid", "CORE", "Direct support workers", `Issuer or reliable certificate validation. ${SCOPE_NOTE}`, "FIRST_AID"),
    fromDoc("cpr", "CPR", "CORE", "Direct support workers", `Issuer or reliable certificate validation. ${SCOPE_NOTE}`, "CPR"),
    { key: "declaration", label: "Worker conduct and accuracy declaration", scope: "CORE", appliesTo: "All workers",
      explanation: `Recorded worker acknowledgement. ${SCOPE_NOTE}`,
      status: declared ? "CHECKED" : "NOT_SUBMITTED", statusLabel: STATUS_LABEL[declared ? "CHECKED" : "NOT_SUBMITTED"],
      checkedAt: null, expiresAt: null, nextAction: declared ? null : "Worker to accept the current declaration" },
    isChildRelated(profile?.ageGroupsSupported)
      ? fromDoc("wwcc", "Working with Children", "SERVICE", "Child-related work", "Relevant state or territory check and work category. An expired check restricts child-related work only.", "WWCC")
      : notApplicable("wwcc", "Working with Children", "Child-related work", "Not offering child-related work."),
    profile?.canTransportParticipants
      ? fromDoc("driver_licence", "Driver licence", "SERVICE", "Driving participants", `Appropriate licence evidence review. ${SCOPE_NOTE}`, "DRIVERS_LICENCE")
      : notApplicable("driver_licence", "Driver licence", "Driving participants", "Not offering participant transport."),
    profile?.canTransportParticipants
      ? fromDoc("vehicle_insurance", "Vehicle and insurance", "SERVICE", "Driving participants", `Evidence covering participant transport. ${SCOPE_NOTE}`, "VEHICLE_INSURANCE")
      : notApplicable("vehicle_insurance", "Vehicle and insurance", "Driving participants", "Not offering participant transport."),
    profile?.abn
      ? fromDoc("abn", "ABN", "SERVICE", "Independent contracting", `Australian Business Register record. ${SCOPE_NOTE} An ABN does not determine employment classification.`, "ABN_CONFIRMATION")
      : notApplicable("abn", "ABN", "Independent contracting", "Not contracting independently."),
    profile?.abn
      ? fromDoc("liability_insurance", "Professional and public liability insurance", "SERVICE", "Independent contracting", `Policy holder scope and currency review. ${SCOPE_NOTE}`, "PUBLIC_LIABILITY_INSURANCE")
      : notApplicable("liability_insurance", "Professional and public liability insurance", "Independent contracting", "Not contracting independently."),
  ];

  const core = checks.filter((c) => c.scope === "CORE");
  const coreComplete = core.every((c) => c.status === "CHECKED");
  // Locked document policy: an admin rejection (MORE_INFO_NEEDED) has no effect on marketplace access, so it
  // neither restricts new work nor reports a service as restricted.
  const blocking = checks.filter((c) => ["EXPIRED", "SUSPENDED", "REVOKED", "UNABLE_TO_VERIFY"].includes(c.status) && c.scope === "CORE");
  const restrictedServices = checks.filter((c) => c.scope === "SERVICE" && !["CHECKED", "NOT_APPLICABLE", "MORE_INFO_NEEDED"].includes(c.status)).map((c) => c.appliesTo);
  const expiringSoon = checks.filter((c) => c.expiresAt && new Date(c.expiresAt).getTime() - Date.now() < 30 * DAY && c.status === "CHECKED").map((c) => c.label);

  return {
    worker: { id: user.id, name: user.name, avatarUrl: user.avatarUrl },
    summary: coreComplete ? "Required checks complete" : blocking.length > 0 ? "New work restricted" : "Checks in progress",
    coreComplete,
    newWorkRestricted: blocking.length > 0,
    restrictedServices: [...new Set(restrictedServices)],
    expiringSoon,
    checks,
    snapshotHash: hashChecks(checks),
  };
}

function hashChecks(checks: WorkerCheck[]): string {
  return createHash("sha256").update(JSON.stringify(checks.map((c) => [c.key, c.status, c.expiresAt]))).digest("hex").slice(0, 32);
}

// Workers this engager actually deals with: applicants to their requests, people they invited, saved or assigned.
async function engagedWorkerIds(engagerUserId: string): Promise<string[]> {
  const [apps, invites, saved, assigned] = await Promise.all([
    prisma.jobApplication.findMany({ where: { job: { postedByUserId: engagerUserId } }, select: { applicantUserId: true }, take: 500 }),
    prisma.jobInvite.findMany({ where: { invitedByUserId: engagerUserId }, select: { invitedUserId: true }, take: 500 }),
    prisma.savedProfessional.findMany({ where: { ownerUserId: engagerUserId }, select: { professionalUserId: true }, take: 500 }),
    prisma.supportRequest.findMany({ where: { postedByUserId: engagerUserId, assignedWorkerUserId: { not: null } }, select: { assignedWorkerUserId: true }, take: 500 }),
  ]);
  const ids = new Set<string>([
    ...apps.map((a) => a.applicantUserId), ...invites.map((i) => i.invitedUserId),
    ...saved.map((s) => s.professionalUserId), ...assigned.map((a) => a.assignedWorkerUserId as string),
  ]);
  const workers = await prisma.user.findMany({ where: { id: { in: [...ids] }, roles: { some: { role: "SUPPORT_WORKER" } } }, select: { id: true } });
  return workers.map((w) => w.id);
}

async function assertCanView(engagerUserId: string, workerUserId: string) {
  if (engagerUserId === workerUserId) return;
  const ids = await engagedWorkerIds(engagerUserId);
  if (!ids.includes(workerUserId)) throw new ForbiddenError("You can view checks only for workers connected to your requests, invitations or saved list.");
}

export async function listWorkerChecks(engagerUserId: string) {
  const ids = await engagedWorkerIds(engagerUserId);
  const out = [];
  for (const id of ids.slice(0, 100)) {
    const c = await getWorkerChecks(id);
    const review = await latestReview(engagerUserId, id);
    out.push({ worker: c.worker, summary: c.summary, coreComplete: c.coreComplete, newWorkRestricted: c.newWorkRestricted, restrictedServices: c.restrictedServices, lastReview: review ? { ...review, stale: review.snapshotHash !== c.snapshotHash } : null });
  }
  return out;
}

export async function getWorkerChecksForEngager(engagerUserId: string, workerUserId: string) {
  await assertCanView(engagerUserId, workerUserId);
  const checks = await getWorkerChecks(workerUserId);
  const reviews = await db.engagementReview.findMany({ where: { reviewerUserId: engagerUserId, workerUserId }, orderBy: { createdAt: "desc" }, take: 20 });
  return { ...checks, reviews: reviews.map((r: { snapshotHash: string }) => ({ ...r, stale: r.snapshotHash !== checks.snapshotHash })) };
}

async function latestReview(reviewerUserId: string, workerUserId: string, jobId?: string | null) {
  return db.engagementReview.findFirst({
    where: { reviewerUserId, workerUserId, ...(jobId ? { OR: [{ jobId }, { jobId: null }] } : {}) },
    orderBy: { createdAt: "desc" },
  });
}

export async function recordEngagementReview(reviewerUserId: string, reviewerRole: UserRole, workerUserId: string, input: { jobId?: string | null; engagingParty?: string; acknowledged?: boolean }) {
  await assertCanView(reviewerUserId, workerUserId);
  if (!input.acknowledged) throw new BadRequestError("Confirm the suitability acknowledgement before recording the review.");
  const party = (input.engagingParty ?? "").trim();
  if (party.length < 2 || party.length > 200) throw new BadRequestError("Enter the engaging person or organisation.");
  if (input.jobId) {
    const job = await prisma.supportRequest.findUnique({ where: { id: input.jobId }, select: { postedByUserId: true } });
    if (!job || job.postedByUserId !== reviewerUserId) throw new ForbiddenError("You can record a review only for your own request.");
  }
  const checks = await getWorkerChecks(workerUserId);
  return db.engagementReview.create({
    data: {
      reviewerUserId, reviewerRole, workerUserId, jobId: input.jobId ?? null, engagingParty: party, acknowledged: true,
      checksSnapshot: checks.checks.map((c) => ({ key: c.key, status: c.status, expiresAt: c.expiresAt })),
      snapshotHash: checks.snapshotHash,
    },
  });
}

// Coordinator individual-worker confirmation gate: a current (non-stale) recorded suitability review is required,
// and a worker whose core checks are expired, suspended or revoked cannot be confirmed for new work (a rejected document does not block).
export async function assertEngagementReady(reviewerUserId: string, workerUserId: string, jobId: string) {
  const checks = await getWorkerChecks(workerUserId);
  if (checks.newWorkRestricted) {
    const bad = checks.checks.filter((c) => c.scope === "CORE" && ["EXPIRED", "SUSPENDED", "REVOKED", "UNABLE_TO_VERIFY"].includes(c.status)).map((c) => `${c.label}: ${c.statusLabel}`);
    throw new ForbiddenError(`This worker can't be confirmed for new work until their checks are current (${bad.join("; ")}).`);
  }
  const review = await latestReview(reviewerUserId, workerUserId, jobId);
  if (!review) throw new BadRequestError("Record an engagement suitability review for this worker before confirming them.");
  if (review.snapshotHash !== checks.snapshotHash) throw new BadRequestError("This worker's checks changed since your last engagement review. Review them again before confirming.");
}

// ── Plain document list (2026-11-30) ─────────────────────────────────────────
// Documents are submit-only, so the routes serve what each connected worker has uploaded, with no
// statuses or restrictions. Files open only from an application (jobs/applicant-documents.service).
// The check and review functions above are kept but are no longer used by any route or gate.
const SUBMITTED_DOC_SELECT = { id: true, docType: true, title: true, uploadedAt: true, expiryDate: true } as const;

export async function listWorkerDocuments(engagerUserId: string) {
  const ids = (await engagedWorkerIds(engagerUserId)).slice(0, 100);
  const [workers, counts] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, avatarUrl: true }, orderBy: { name: "asc" } }),
    prisma.document.groupBy({ by: ["userId"], where: { userId: { in: ids }, supersededAt: null }, _count: { _all: true } }),
  ]);
  return workers.map((worker) => ({ worker, documentCount: counts.find((c) => c.userId === worker.id)?._count._all ?? 0 }));
}

export async function getWorkerDocumentsForEngager(engagerUserId: string, workerUserId: string) {
  await assertCanView(engagerUserId, workerUserId);
  const worker = await prisma.user.findUnique({ where: { id: workerUserId }, select: { id: true, name: true, avatarUrl: true } });
  if (!worker) throw new NotFoundError("Worker not found");
  const documents = await prisma.document.findMany({
    where: { userId: workerUserId, supersededAt: null },
    orderBy: { uploadedAt: "desc" },
    select: SUBMITTED_DOC_SELECT,
  });
  return { worker, documents };
}
