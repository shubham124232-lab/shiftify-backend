import { randomUUID } from "crypto";
import { prisma } from "../../lib/prisma";
import { NotFoundError, ForbiddenError, ConflictError, BadRequestError } from "../../lib/errors";
import { notify } from "../../lib/notify";
import { computeApplicationScore } from "../jobs/job-scoring";
import { assertNotDoNotInvite } from "../saved-professionals/saved-professional.service";
import { getCapacitySummary } from "../provider-org/provider-org.service";
import { hasActiveAddOn, subscriptionGated } from "../subscriptions/subscription.service";
import type { UserRole } from "@prisma/client";
import type { CreateJobInviteInput, RespondJobInviteInput } from "../../validators/job-invite.schema";

const INCLUDE = {
  invitedUser: { select: { id: true, name: true, avatarUrl: true } },
  invitedBy:   { select: { id: true, name: true } },
  job:         { select: { id: true, title: true, status: true, postedByUserId: true, urgency: true, category: true, suburb: true, state: true, scheduledStartAt: true, totalHours: true, budgetPerHour: true, isRecurring: true, applicationDeadlineAt: true } },
} as const;

// Provider feature guide (5 Nov 2026): Direct Connect is included in every paid Provider plan, with no connection fee,
// checkout or action deduction (recorded as $0.00 so the row still reads as a Provider Direct Connect). Free and
// Pay-as-you-go Providers must subscribe to initiate it. It always starts from an active external staffing request.
// A Coordinator's SC-F01-06 invite and a Participant's invite are free and unchanged.

// ─── Poster invites one specific worker/provider to their job (free for a ─────
// Coordinator's SC-F01-06 invite, paid for a Provider's Direct Connect, §9).

export async function createInvite(
  jobId: string,
  invitedByUserId: string,
  activeRole: UserRole,
  input: CreateJobInviteInput,
) {
  // SW doc Window 19 — participants can send direct invitations too, not just
  // Coordinators/Providers; a participant's invite is free, same as a Coordinator's.
  if (!["PARTICIPANT", "COORDINATOR", "PROVIDER", "PLAN_MANAGER"].includes(activeRole)) {
    throw new ForbiddenError("Only participants, coordinators, providers and plan managers can invite someone to a job");
  }

  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("We couldn't find that job. It may have been removed.");
  if (job.postedByUserId !== invitedByUserId) {
    throw new ForbiddenError("Only the poster can invite someone to this job");
  }
  if (job.status !== "OPEN") throw new BadRequestError("This request is no longer open for invitations");
  if (activeRole === "PROVIDER" && job.scheduledStartAt && job.scheduledStartAt.getTime() <= Date.now()) {
    throw new BadRequestError("Direct Connect needs an active external staffing request that has not started yet");
  }

  const invited = await prisma.user.findUnique({
    where: { id: input.invitedUserId },
    include: { roles: true },
  });
  if (!invited || !invited.roles.some((r) => ["SUPPORT_WORKER", "PROVIDER"].includes(r.role))) {
    throw new NotFoundError("That user isn't a support worker or provider");
  }
  await assertNotDoNotInvite(invitedByUserId, invited.id, job.forParticipantUserId);

  // Plan Manager demo "Invite professional": needs active Basic and the participant's sourcing permission. No fee.
  if (activeRole === "PLAN_MANAGER") {
    if (!(await subscriptionGated(invitedByUserId, "PLAN_MANAGER"))) throw new ForbiddenError("Activate Basic to invite professionals. Existing cases and records stay available.");
    const { requirePmPermission } = await import("../pm/pm-workspace.service");
    await requirePmPermission(invitedByUserId, job.forParticipantUserId, "SOURCE");
  }

  // SC feature guide (27 Oct 2026): a Coordinator's Direct Invite needs active Pro + Growth; no per-invitation fee.
  if (activeRole === "COORDINATOR" && !(await hasActiveAddOn(invitedByUserId, "COORDINATOR", "COORDINATOR_GROWTH"))) {
    throw new ForbiddenError("Direct Invite needs active Pro and the Growth add-on. It isn't available with free posts or a Shift Pass.");
  }

  let amountAud: number | null = null;
  if (activeRole === "PROVIDER") {
    if (!(await getCapacitySummary(invitedByUserId))) {
      throw new ForbiddenError("Direct Connect is included in paid Provider plans. Subscribe to a Provider plan to send a Direct Connect invitation.");
    }
    amountAud = 0;
  }

  const existing = await prisma.jobInvite.findUnique({
    where: { jobId_invitedUserId: { jobId, invitedUserId: input.invitedUserId } },
  });
  if (existing?.status === "PENDING") throw new ConflictError("An invitation is already pending for this person");

  // The historical three-invite fee safeguard is deliberately not enforced: the guide says the final invitation /
  // concurrency limit is still an operational decision. Overfilling is prevented at offer/confirmation time instead.

  if (existing) {
    if (existing.status === "ACCEPTED") throw new ConflictError("This person has already accepted an invitation to this job");
    // Previously declined/withdrawn — allow a fresh invite.
    const reopened = await prisma.jobInvite.update({
      where: { id: existing.id },
      data:  { status: "PENDING", message: input.message ?? null, amountAud, mockReceiptRef: null, respondedAt: null },
      include: INCLUDE,
    });
    notifyInvited(reopened);
    return reopened;
  }

  const created = await prisma.jobInvite.create({
    data: { jobId, invitedByUserId, invitedUserId: input.invitedUserId, message: input.message ?? null, amountAud },
    include: INCLUDE,
  });
  notifyInvited(created);
  return created;
}

function notifyInvited(invite: { id: string; invitedUserId: string; job: { title: string } }) {
  void notify.sendPushNotification(
    invite.invitedUserId,
    "You've been invited to a job",
    `You've been invited to "${invite.job.title}".`,
    { jobInviteId: invite.id },
    "JOB_INVITE_RECEIVED",
  );
}

// ─── List invites for a job (poster view) ──────────────────────────────────────

export async function listInvitesForJob(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("We couldn't find that job. It may have been removed.");
  if (job.postedByUserId !== userId) throw new ForbiddenError("Only the poster can view this job's invitations");

  return prisma.jobInvite.findMany({
    where:   { jobId },
    orderBy: { createdAt: "desc" },
    include: INCLUDE,
  });
}

// ─── List invites received by the current user ─────────────────────────────────

export async function listMyInvites(userId: string) {
  return prisma.jobInvite.findMany({
    // A pending invite is only actionable while its request is still open; invites to cancelled,
    // filled or closed requests drop out of the list instead of showing a Connect button that cannot work.
    where:   { invitedUserId: userId, OR: [{ status: { not: "PENDING" } }, { job: { status: "OPEN" } }] },
    orderBy: { createdAt: "desc" },
    include: INCLUDE,
  });
}

// ─── Invited worker/provider accepts or declines ───────────────────────────────

export async function respondToInvite(
  inviteId: string,
  userId: string,
  activeRole: UserRole,
  input: RespondJobInviteInput,
) {
  const invite = await prisma.jobInvite.findUnique({ where: { id: inviteId }, include: INCLUDE });
  if (!invite) throw new NotFoundError("Invitation not found");
  if (invite.invitedUserId !== userId) throw new ForbiddenError("This invitation isn't addressed to you");
  if (invite.status !== "PENDING") throw new BadRequestError("This invitation is already " + invite.status.toLowerCase());

  if (input.action === "ACCEPT" && input.acknowledged !== true) {
    throw new BadRequestError("Please confirm you have reviewed this request and can meet the stated requirements before connecting.");
  }

  if (input.action === "DECLINE") {
    const updated = await prisma.jobInvite.update({
      where: { id: inviteId },
      data:  { status: "DECLINED", respondedAt: new Date() },
      include: INCLUDE,
    });
    return updated;
  }

  if (invite.job.status !== "OPEN") {
    throw new BadRequestError("This request is no longer open");
  }
  const live = await prisma.supportRequest.findUnique({
    where: { id: invite.jobId },
    select: { visibilityTarget: true, applicationDeadlineAt: true, isRecurring: true },
  });
  if (live?.visibilityTarget?.startsWith("PAUSED:")) throw new BadRequestError("This request is paused — the poster has to resume it first");
  if (live?.applicationDeadlineAt && !live.isRecurring && live.applicationDeadlineAt < new Date()) {
    throw new BadRequestError("The response window for this request has closed");
  }

  const mockReceiptRef = invite.amountAud != null && Number(invite.amountAud) > 0 ? `DEV-${randomUUID().toUpperCase()}` : null;

  const [updated] = await prisma.$transaction([
    prisma.jobInvite.update({
      where: { id: inviteId },
      data:  { status: "ACCEPTED", respondedAt: new Date(), mockReceiptRef },
      include: INCLUDE,
    }),
    // §9.3 — accepting one invite auto-withdraws the job's other pending paid invites.
    prisma.jobInvite.updateMany({
      where: { jobId: invite.jobId, status: "PENDING", id: { not: inviteId } },
      data:  { status: "WITHDRAWN", respondedAt: new Date() },
    }),
  ]);

  // Reuse the existing shortlist/select/assign pipeline unchanged — upsert an
  // ordinary JobApplication row so selectApplicant() needs no special-casing.
  const score = await computeApplicationScore(userId, activeRole, null, null);
  const existingApp = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId: invite.jobId, applicantUserId: userId } },
  });
  if (existingApp) {
    await prisma.jobApplication.update({
      where: { id: existingApp.id },
      data:  { status: "INTERESTED", applicationData: { invited: true, jobInviteId: inviteId } as any, score },
    });
  } else {
    await prisma.jobApplication.create({
      data: {
        jobId: invite.jobId,
        applicantUserId: userId,
        applicantRole: activeRole,
        status: "INTERESTED",
        applicationData: { invited: true, jobInviteId: inviteId } as any,
        score,
      },
    });
  }

  void notify.sendPushNotification(
    invite.invitedByUserId,
    "Invitation accepted",
    `${invite.invitedUser.name} accepted your invitation to "${invite.job.title}".`,
    { jobInviteId: inviteId },
    "JOB_INVITE_ACCEPTED",
  );

  return updated;
}
