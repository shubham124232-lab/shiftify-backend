// Linking service — Provider/Coordinator create MANAGED sub-accounts.
//
// A MANAGED account:
//   • Has username + password only (no email, no phone, no OTP).
//   • accountType = MANAGED; parentUserId = creator's user id.
//   • Starts as PENDING (Admin can bulk-approve; avoids bypassing review).
//   • Holds exactly one role (SUPPORT_WORKER or PARTICIPANT).

import { randomBytes } from "crypto";
import { prisma } from "../../lib/prisma";
import { hashPassword } from "../../lib/hash";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, BadRequestError } from "../../lib/errors";
import * as profileService from "../profiles/profile.service";
import * as documentService from "../documents/document.service";
import { REQUIRED_DOCS_BY_ROLE } from "../../middleware/marketplace.middleware";
import { notify } from "../../lib/notify";
import type { WorkerProfileInput } from "../../validators/profile-worker.schema";
import type { ParticipantProfileInput } from "../../validators/profile-participant.schema";
import type { UploadDocumentInput } from "../../validators/document.schema";
import type { UserRole, UserStatus } from "@prisma/client";

const INTERNAL_USERNAME_PREFIX = "managed-";

export interface ManagedAccountResult {
  id: string;
  username: string;
  name: string;
  accountType: string;
  status: string;
  roles: UserRole[];
  parentUserId: string;
  suburb?: string | null;
  state?: string | null;
}

// Generic creator. Called by the two public wrappers below.
async function createManagedAccount(input: {
  parentUserId: string;
  username: string;
  password: string;
  name: string;
  role: UserRole;
  status?: UserStatus;
}): Promise<ManagedAccountResult> {
  if (await prisma.user.findUnique({ where: { username: input.username } })) {
    throw new ConflictError("That username is already taken.");
  }

  const passwordHash = await hashPassword(input.password);

  const user = await prisma.user.create({
    data: {
      username: input.username,
      passwordHash,
      name: input.name,
      accountType: "MANAGED",
      status: input.status ?? "ACTIVE",
      parentUserId: input.parentUserId,
      roles: { create: { role: input.role, isActiveDefault: true } },
    },
  });

  return {
    id: user.id,
    username: user.username!,
    name: user.name,
    accountType: user.accountType,
    status: user.status,
    roles: [input.role],
    parentUserId: input.parentUserId,
  };
}

// POST /linking/workers — Provider creates a MANAGED SUPPORT_WORKER as a DRAFT.
// The provider completes the profile, availability, service area and compliance
// documents afterwards against this draft (each step persists independently —
// no partial-creation rollback needed). The worker only becomes visible for job
// matching once explicitly activated via activateWorker.
export async function createWorker(input: {
  parentUserId: string;
  username: string;
  password: string;
  name: string;
}): Promise<ManagedAccountResult> {
  return createManagedAccount({ ...input, role: "SUPPORT_WORKER", status: "DRAFT" });
}

export interface WorkerOnboardingStatus {
  isComplete: boolean;
  missing: string[];
}

// Server-side completeness check — the authoritative gate for activation.
// Mirrors the client-side checklist but must never trust client state.
async function checkWorkerOnboarding(workerId: string): Promise<WorkerOnboardingStatus> {
  const worker = await prisma.user.findUnique({
    where: { id: workerId },
    include: {
      workerProfile: { include: { availability: true } },
      documents:     { select: { docType: true } },
    },
  });
  if (!worker) throw new NotFoundError("Worker not found");

  const wp = worker.workerProfile;
  const missing: string[] = [];

  if (!wp || !Array.isArray(wp.servicesOffered) || wp.servicesOffered.length === 0) {
    missing.push("Services offered");
  }
  if (!wp?.experienceLevel) missing.push("Experience level");
  // Required by the marketplace gate — activation must not pass while browsing would still be blocked.
  if (!wp?.rightToWork) missing.push("Right to work");
  if (!wp || wp.availability.length === 0) missing.push("Availability");
  if (!wp || !Array.isArray(wp.serviceAreas) || wp.serviceAreas.length === 0) {
    missing.push("Service areas");
  }
  if (wp?.travelRadiusKm == null) missing.push("Travel radius");

  const uploadedTypes = new Set(worker.documents.map((d) => d.docType));
  for (const docType of REQUIRED_DOCS_BY_ROLE.SUPPORT_WORKER ?? []) {
    if (!uploadedTypes.has(docType)) missing.push(`${docType.replace(/_/g, " ")} document`);
  }

  return { isComplete: missing.length === 0, missing };
}

// GET /linking/workers/:id/onboarding-status — completeness check for a draft worker.
export async function getWorkerOnboardingStatus(input: {
  parentUserId: string;
  workerId: string;
}): Promise<WorkerOnboardingStatus> {
  const target = await prisma.user.findUnique({ where: { id: input.workerId } });
  if (!target || target.parentUserId !== input.parentUserId) {
    throw new NotFoundError("Worker not found");
  }
  return checkWorkerOnboarding(input.workerId);
}

// POST /linking/workers/:id/activate — flips a DRAFT worker to ACTIVE.
// Re-validates completeness server-side regardless of what the client believes —
// defense in depth against stale or tampered client state.
export async function activateWorker(input: {
  parentUserId: string;
  workerId: string;
}): Promise<ManagedAccountResult> {
  const target = await prisma.user.findUnique({
    where: { id: input.workerId },
    include: { roles: { select: { role: true } } },
  });
  if (!target || target.parentUserId !== input.parentUserId || !target.roles.some((r) => r.role === "SUPPORT_WORKER")) {
    throw new NotFoundError("Worker not found");
  }
  if (target.status !== "DRAFT") {
    throw new ConflictError("This worker has already been activated.");
  }

  const onboarding = await checkWorkerOnboarding(input.workerId);
  if (!onboarding.isComplete) {
    throw new ValidationError("Worker setup is incomplete", onboarding.missing.map((m) => ({ path: m, message: `${m} is required` })));
  }

  const user = await prisma.user.update({
    where: { id: input.workerId },
    data: { status: "ACTIVE" },
    include: { roles: { select: { role: true } } },
  });

  return {
    id: user.id,
    username: user.username!,
    name: user.name,
    accountType: user.accountType,
    status: user.status,
    roles: user.roles.map((r) => r.role),
    parentUserId: user.parentUserId!,
  };
}

// POST /linking/participants — Coordinator creates a MANAGED PARTICIPANT.
// Records the coordinator's declared authority (SC-N01-N04) on the new
// participant's profile at creation time.
export async function createParticipant(input: {
  parentUserId: string;
  username?: string;
  password?: string;
  name: string;
  preferredName: string;
  ageGroup: string;
  suburb: string;
  postcode: string;
  state?: string;
  contactEmail?: string;
  contactPhone?: string;
  participantType: string;
  authorisingPersonName?: string;
  authorisingPersonRelationship?: string;
  authorisingPersonNote?: string;
  fundingManagementType?: string;
  supportNeedsSummary?: string;
  communicationPreferences?: string;
  riskSafetyNotes?: string;
  supportGoal?: string;
}): Promise<ManagedAccountResult> {
  // No credentials supplied (SC-N01–N04 collect none): use an internal identifier
  // and an unguessable password nobody is told, so no usable login exists yet.
  const suffix = randomBytes(6).toString("hex");
  const result = await createManagedAccount({
    parentUserId: input.parentUserId,
    username: input.username ?? `${INTERNAL_USERNAME_PREFIX}${suffix}`,
    password: input.password ?? randomBytes(24).toString("base64url"),
    name: input.name,
    role: "PARTICIPANT",
  });
  // The participant's own location, so requests posted for them use it.
  await prisma.user.update({
    where: { id: result.id },
    data: { defaultSuburb: input.suburb, defaultPostcode: input.postcode, defaultState: input.state ?? null },
  });
  await prisma.participantProfile.create({
    data: {
      userId: result.id,
      preferredName: input.preferredName,
      ageGroup: input.ageGroup,
      suburb: input.suburb,
      postcode: input.postcode,
      state: input.state,
      contactEmail: input.contactEmail,
      contactPhone: input.contactPhone,
      participantType: input.participantType,
      authorisingPersonName: input.authorisingPersonName,
      authorisingPersonRelationship: input.authorisingPersonRelationship,
      authorisingPersonNote: input.authorisingPersonNote,
      fundingManagementType: input.fundingManagementType,
      supportNeedsSummary: input.supportNeedsSummary,
      communicationPreferences: input.communicationPreferences,
      riskSafetyNotes: input.riskSafetyNotes,
      supportGoal: input.supportGoal,
      authorityConfirmedAt: new Date(),
      authorityConfirmedByUserId: input.parentUserId,
      infoAccuracyConfirmedAt: new Date(),
    },
  });
  return result;
}

// POST /linking/participants/:id/invite — SC-N04 "Send invitation now."
// MANAGED accounts have no email/phone of their own (username+password only),
// so this sends to the ParticipantProfile's optional contactEmail/contactPhone
// (SC-N01) — a login shortcut with the username the coordinator set, not a
// token-based claim link (magic-link auth was retired platform-wide).
export async function sendParticipantInvitation(input: {
  parentUserId: string;
  participantId: string;
  method: "EMAIL" | "SMS";
}): Promise<{ sentTo: string }> {
  await assertManagedChild(input.parentUserId, input.participantId, "PARTICIPANT");
  const [user, profile] = await Promise.all([
    prisma.user.findUnique({ where: { id: input.participantId } }),
    prisma.participantProfile.findUnique({ where: { userId: input.participantId } }),
  ]);
  if (!user) throw new NotFoundError("Managed account not found");

  const body = user.username?.startsWith(INTERNAL_USERNAME_PREFIX)
    ? "You've been added to Shiftify by your Support Coordinator, who will arrange access with you."
    : `You've been added to Shiftify. Log in with username "${user.username}" and the password you were given.`;

  if (input.method === "EMAIL") {
    if (!profile?.contactEmail) throw new BadRequestError("No contact email is on file for this participant.");
    await notify.sendEmail(profile.contactEmail, "You've been added to Shiftify", body);
    return { sentTo: profile.contactEmail };
  }
  if (!profile?.contactPhone) throw new BadRequestError("No contact phone is on file for this participant.");
  await notify.sendSms(profile.contactPhone, body);
  return { sentTo: profile.contactPhone };
}

// GET /linking/workers — list MANAGED SUPPORT_WORKERs created by this Provider.
// PR-W01 — the workforce overview also shows compliance status/expiry, Available Now and the roster.
export type ManagedWorkerOverview = ManagedAccountResult & {
  availableNow: boolean;
  compliance: { documents: number; expired: number; expiringSoon: number; nextExpiry: string | null };
  upcomingAssignments: number;
};

export async function listWorkers(parentUserId: string): Promise<ManagedWorkerOverview[]> {
  const users = await prisma.user.findMany({
    where: {
      parentUserId,
      accountType: "MANAGED",
      roles: { some: { role: "SUPPORT_WORKER" } },
    },
    include: { roles: { select: { role: true } } },
    orderBy: { createdAt: "asc" },
  });
  const ids = users.map((u) => u.id);
  const now = new Date();
  const soon = new Date(now.getTime() + 30 * 24 * 3600e3);
  const [profiles, docs, upcoming] = await Promise.all([
    prisma.workerProfile.findMany({ where: { userId: { in: ids } }, select: { userId: true, isAvailableNow: true } }),
    prisma.document.findMany({ where: { userId: { in: ids } }, select: { userId: true, expiryDate: true } }),
    prisma.supportRequest.groupBy({
      by: ["assignedWorkerUserId"],
      where: { assignedWorkerUserId: { in: ids }, status: { in: ["ASSIGNED", "IN_PROGRESS"] }, scheduledStartAt: { gte: now } },
      _count: true,
    }),
  ]);

  return users.map((u) => {
    const mine = docs.filter((d) => d.userId === u.id);
    const dated = mine.filter((d) => d.expiryDate).map((d) => d.expiryDate as Date).sort((a, b) => a.getTime() - b.getTime());
    const nextExpiry = dated.find((d) => d >= now) ?? null;
    return {
      id: u.id,
      username: u.username!,
      name: u.name,
      accountType: u.accountType,
      status: u.status,
      roles: u.roles.map((r) => r.role),
      parentUserId: u.parentUserId!,
      availableNow: profiles.find((p) => p.userId === u.id)?.isAvailableNow ?? false,
      compliance: {
        documents: mine.length,
        expired: dated.filter((d) => d < now).length,
        expiringSoon: dated.filter((d) => d >= now && d <= soon).length,
        nextExpiry: nextExpiry ? nextExpiry.toISOString() : null,
      },
      upcomingAssignments: upcoming.find((x) => x.assignedWorkerUserId === u.id)?._count ?? 0,
    };
  });
}

// ── Parent-managed onboarding ──────────────────────────────────────────────
// The creating Provider/Coordinator fills the profile and uploads documents on
// behalf of their MANAGED sub-accounts — the sub-account itself is blocked from
// the self-service routes (see blockManagedSelfService middleware).

// Ownership guard shared by all parent-managed operations.
async function assertManagedChild(
  parentUserId: string,
  targetId: string,
  expectedRole: UserRole,
): Promise<void> {
  const target = await prisma.user.findUnique({
    where: { id: targetId },
    include: { roles: { select: { role: true } } },
  });
  if (
    !target ||
    target.parentUserId !== parentUserId ||
    target.accountType !== "MANAGED" ||
    !target.roles.some((r) => r.role === expectedRole)
  ) {
    throw new NotFoundError("Managed account not found");
  }
}

// POST /linking/workers/:id/profile — Provider upserts the managed worker's profile.
export async function upsertManagedWorkerProfile(input: {
  parentUserId: string;
  workerId: string;
  data: WorkerProfileInput;
}) {
  await assertManagedChild(input.parentUserId, input.workerId, "SUPPORT_WORKER");
  return profileService.upsertWorkerProfile(input.workerId, input.data);
}

// POST /linking/workers/:id/documents — Provider uploads a compliance document
// for the managed worker. The document row belongs to the worker.
export async function uploadManagedWorkerDocument(input: {
  parentUserId: string;
  workerId: string;
  file: Express.Multer.File;
  data: UploadDocumentInput;
}) {
  await assertManagedChild(input.parentUserId, input.workerId, "SUPPORT_WORKER");
  return documentService.uploadDocument(input.workerId, input.file, input.data);
}

// GET /linking/workers/:id/documents
export async function listManagedWorkerDocuments(input: {
  parentUserId: string;
  workerId: string;
}) {
  await assertManagedChild(input.parentUserId, input.workerId, "SUPPORT_WORKER");
  return documentService.listDocuments(input.workerId);
}

// DELETE /linking/workers/:id/documents/:docId
export async function deleteManagedWorkerDocument(input: {
  parentUserId: string;
  workerId: string;
  documentId: string;
}): Promise<void> {
  await assertManagedChild(input.parentUserId, input.workerId, "SUPPORT_WORKER");
  await documentService.deleteDocument(input.workerId, input.documentId);
}

// POST /linking/participants/:id/profile — Coordinator upserts the managed
// participant's profile.
export async function upsertManagedParticipantProfile(input: {
  parentUserId: string;
  participantId: string;
  data: ParticipantProfileInput;
}) {
  await assertManagedChild(input.parentUserId, input.participantId, "PARTICIPANT");
  return profileService.upsertParticipantProfile(input.participantId, input.data);
}

// GET /linking/participants/:id/profile — Coordinator reads a managed participant's
// profile (used to prefill a job posting made on the participant's behalf).
export async function getManagedParticipantProfile(input: {
  parentUserId: string;
  participantId: string;
}) {
  await assertManagedChild(input.parentUserId, input.participantId, "PARTICIPANT");
  return profileService.getParticipantProfile(input.participantId);
}

// Generic unlink. Called by the two public wrappers below.
// Does NOT delete — sets parentUserId null + SUSPENDED so data is kept.
async function unlinkManagedAccount(input: {
  callerId: string;       // must be the parentUserId OR an admin
  callerIsAdmin: boolean;
  targetId: string;
  expectedRole: UserRole;
  auditAdminId: string;
}): Promise<void> {
  const target = await prisma.user.findUnique({
    where: { id: input.targetId },
    include: { roles: { select: { role: true } } },
  });
  if (!target) throw new NotFoundError("Managed account not found");
  if (!target.roles.some((r) => r.role === input.expectedRole)) {
    throw new NotFoundError("Managed account not found");
  }
  // Caller must be the account's parent OR an admin.
  if (!input.callerIsAdmin && target.parentUserId !== input.callerId) {
    throw new ForbiddenError("You are not the parent of this account");
  }
  await prisma.$transaction([
    prisma.user.update({
      where: { id: input.targetId },
      data: { parentUserId: null, status: "SUSPENDED" },
    }),
    prisma.auditLog.create({
      data: {
        adminUserId: input.auditAdminId,
        action: "USER_SUSPENDED",
        targetUserId: input.targetId,
        reason: "Unlinked by parent",
      },
    }),
  ]);
}

// DELETE /linking/workers/:id
export async function unlinkWorker(input: {
  callerId: string;
  callerIsAdmin: boolean;
  workerId: string;
}): Promise<void> {
  return unlinkManagedAccount({
    callerId: input.callerId,
    callerIsAdmin: input.callerIsAdmin,
    targetId: input.workerId,
    expectedRole: "SUPPORT_WORKER",
    auditAdminId: input.callerId,
  });
}

// DELETE /linking/participants/:id
export async function unlinkParticipant(input: {
  callerId: string;
  callerIsAdmin: boolean;
  participantId: string;
}): Promise<void> {
  return unlinkManagedAccount({
    callerId: input.callerId,
    callerIsAdmin: input.callerIsAdmin,
    targetId: input.participantId,
    expectedRole: "PARTICIPANT",
    auditAdminId: input.callerId,
  });
}

// POST /linking/participants/:id/transfer — move a managed participant to
// another Coordinator. Gated by ENABLE_MANAGED_TRANSFER in the controller.
// Past jobs keep their original postedBy (old Coordinator).
export async function transferParticipant(input: {
  callerId: string;
  callerIsAdmin: boolean;
  participantId: string;
  newCoordinatorUserId: string;
}): Promise<void> {
  const target = await prisma.user.findUnique({
    where: { id: input.participantId },
    include: { roles: { select: { role: true } } },
  });
  if (
    !target ||
    target.accountType !== "MANAGED" ||
    !target.roles.some((r) => r.role === "PARTICIPANT")
  ) {
    throw new NotFoundError("Managed account not found");
  }
  if (!input.callerIsAdmin && target.parentUserId !== input.callerId) {
    throw new ForbiddenError("You are not the parent of this account");
  }
  if (target.parentUserId === input.newCoordinatorUserId) {
    throw new BadRequestError("Participant already belongs to that coordinator");
  }
  const newParent = await prisma.user.findUnique({
    where: { id: input.newCoordinatorUserId },
    include: { roles: { select: { role: true } } },
  });
  if (
    !newParent ||
    newParent.accountType === "MANAGED" ||
    newParent.status !== "ACTIVE" ||
    !newParent.roles.some((r) => r.role === "COORDINATOR")
  ) {
    throw new NotFoundError("Coordinator not found");
  }
  await prisma.user.update({
    where: { id: input.participantId },
    data: { parentUserId: input.newCoordinatorUserId },
  });
}

// GET /linking/participants — list MANAGED PARTICIPANTs created by this Coordinator.
export async function listParticipants(parentUserId: string): Promise<ManagedAccountResult[]> {
  const users = await prisma.user.findMany({
    where: {
      parentUserId,
      accountType: "MANAGED",
      roles: { some: { role: "PARTICIPANT" } },
    },
    include: { roles: { select: { role: true } }, participantProfile: { select: { suburb: true, state: true } } },
    orderBy: { createdAt: "asc" },
  });

  return users.map((u) => ({
    id: u.id,
    username: u.username!,
    name: u.name,
    accountType: u.accountType,
    status: u.status,
    roles: u.roles.map((r) => r.role),
    parentUserId: u.parentUserId!,
    suburb: u.defaultSuburb ?? u.participantProfile?.suburb ?? null,
    state: u.defaultState ?? u.participantProfile?.state ?? null,
  }));
}
