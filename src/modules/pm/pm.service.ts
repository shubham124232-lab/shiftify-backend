import { prisma } from "../../lib/prisma";
import {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  BadRequestError,
  ApiError,
} from "../../lib/errors";
import { subscriptionGated } from "../subscriptions/subscription.service";
import { requirePmPermission } from "./pm-workspace.service";
import { createInvite } from "../job-invites/job-invite.service";
import type { UserRole, JobCategory, JobUrgency, FundingType, JobStatus } from "@prisma/client";
import { Prisma } from "@prisma/client";
import type {
  CreatePmConnectionInput,
  RespondPmConnectionInput,
} from "../../validators/pm.schema";
import { SCHEDULE_TBC_START, SCHEDULE_TBC_END } from "../../lib/schedule";

// ─── Request a PM connection ──────────────────────────────────────────────────

export async function createConnection(
  initiatorId: string,
  activeRole: UserRole,
  input: CreatePmConnectionInput,
) {
  let planManagerUserId: string;
  let clientUserId: string;
  let initiatedBy: "CLIENT" | "PLAN_MANAGER";

  if (activeRole === "PLAN_MANAGER") {
    planManagerUserId = initiatorId;
    clientUserId      = input.planManagerUserId;
    initiatedBy       = "PLAN_MANAGER";
    const client = await prisma.user.findUnique({ where: { id: clientUserId } });
    if (!client) throw new NotFoundError("Client not found");
  } else {
    planManagerUserId = input.planManagerUserId;
    clientUserId      = initiatorId;
    initiatedBy       = "CLIENT";
    const pm = await prisma.user.findUnique({
      where: { id: planManagerUserId },
      include: { roles: true },
    });
    if (!pm || !pm.roles.some((r) => r.role === "PLAN_MANAGER")) {
      throw new NotFoundError("Plan manager not found");
    }
  }

  const existing = await prisma.planManagerConnection.findUnique({
    where: { planManagerUserId_clientUserId: { planManagerUserId, clientUserId } },
  });
  if (existing) {
    if (existing.status === "ACCEPTED") throw new ConflictError("Connection already accepted");
    if (existing.status === "PENDING")  throw new ConflictError("Connection request already pending");
  }

  return prisma.planManagerConnection.upsert({
    where: { planManagerUserId_clientUserId: { planManagerUserId, clientUserId } },
    create: { planManagerUserId, clientUserId, initiatedBy, status: "PENDING" },
    update: { initiatedBy, status: "PENDING", updatedAt: new Date() },
    include: {
      planManager: { select: { id: true, name: true, email: true } },
      client:      { select: { id: true, name: true, email: true } },
    },
  });
}

// ─── List linked participants (PLAN_MANAGER only) ─────────────────────────────

export async function listLinkedParticipants(planManagerUserId: string, activeRole: UserRole) {
  if (activeRole !== "PLAN_MANAGER") {
    throw new ForbiddenError("Only plan managers can list linked participants");
  }

  const connections = await prisma.planManagerConnection.findMany({
    where:   { planManagerUserId, status: "ACCEPTED" },
    orderBy: { updatedAt: "desc" },
    include: {
      client: {
        select: {
          id:   true,
          name: true,
          email: true,
          phone: true,
          avatarUrl: true,
          participantProfile: {
            select: {
              ndisNumber:            true,
              fundingManagementType: true,
              primaryDisability:     true,
              ndisStartDate:         true,
              ndisEndDate:           true,
              seekingPlanManager:    true,
            },
          },
        },
      },
    },
  });

  const clientIds = connections.map((c) => c.clientUserId);
  const [openJobCounts, invoiceCounts] = clientIds.length > 0
    ? await Promise.all([
        prisma.supportRequest.groupBy({
          by:    ["forParticipantUserId"],
          where: { forParticipantUserId: { in: clientIds }, status: "OPEN" },
          _count: { _all: true },
        }),
        prisma.invoice.groupBy({
          by:    ["participantUserId"],
          where: { planManagerUserId, participantUserId: { in: clientIds } },
          _count: { _all: true },
        }),
      ])
    : [[], []];

  const openJobMap: Record<string, number> = {};
  for (const r of openJobCounts) {
    openJobMap[r.forParticipantUserId] = r._count._all;
  }
  const invoiceMap: Record<string, number> = {};
  for (const r of invoiceCounts) {
    invoiceMap[r.participantUserId] = r._count._all;
  }

  return connections.map((c) => ({
    connectionId: c.id,
    linkedSince:  c.updatedAt,
    participant:  c.client,
    openJobs:     openJobMap[c.clientUserId] ?? 0,
    invoiceCount: invoiceMap[c.clientUserId]  ?? 0,
  }));
}

// ─── Post a referral (support request) on behalf of a linked participant ───────

export interface PostReferralInput {
  participantUserId: string;
  title:             string;
  description:       string;
  category:          string;
  suburb:            string;
  state:             string;
  scheduledStartAt:  string;
  scheduledEndAt:    string;
  urgency?:          string;
  fundingType?:      string;
  totalHours?:       number;
  // Plan Manager guide (5 Nov 2026) — nine-step referral fields.
  postcode?:          string;
  responseDeadline?:  string;
  isRecurring?:       boolean;
  recurrenceEnd?:     string;
  recurrenceDays?:    string[];
  discovery?:         boolean;
  supportType?:       string;
  tasks?:             string[];
  requirements?:      Record<string, unknown>;
  visibility?:        string;
  adminNote?:         string;
  declarations?:      boolean;
  asDraft?:           boolean;
  scheduleTbc?:       boolean;
  sharePhone?:        boolean;
}

// Scheduled urgency bands from the start time (never changed by any paid feature).
function bandFor(start: Date): JobUrgency {
  const h = (start.getTime() - Date.now()) / 3600000;
  return (h <= 2 ? "LAST_MINUTE" : h <= 6 ? "URGENT" : h <= 48 ? "SHORT_NOTICE" : "ROUTINE") as JobUrgency;
}

export async function postReferral(
  planManagerUserId: string,
  activeRole: UserRole,
  input: PostReferralInput,
) {
  const data = await referralData(planManagerUserId, activeRole, input);
  const job = await prisma.supportRequest.create({ data: { postedByUserId: planManagerUserId, ...data }, select: REFERRAL_SELECT });
  if (input.visibility === "PREFERRED_NETWORK" && !input.asDraft) await inviteNetwork(planManagerUserId, activeRole, job.id);
  return job;
}

// Plan Manager demo visibility "Preferred network only" and "Invited professionals only": the referral stays off every
// board (INVITE_ONLY) and only invited professionals can respond. The chosen option is kept in workerPreferences.reach.
const INVITE_REACH = ["PREFERRED_NETWORK", "INVITED_ONLY"];

async function preferredNetworkIds(planManagerUserId: string): Promise<string[]> {
  const rows = await prisma.savedProfessional.findMany({
    where: { ownerUserId: planManagerUserId, listType: "GENERAL", networkActive: true, professional: { roles: { some: { role: { in: ["SUPPORT_WORKER", "PROVIDER"] } } } } },
    select: { professionalUserId: true },
  });
  return [...new Set(rows.map((r) => r.professionalUserId))];
}

/** Invites the active preferred network. People already invited (any status) are left as they are. */
async function inviteNetwork(planManagerUserId: string, activeRole: UserRole, jobId: string) {
  const invited = new Set((await prisma.jobInvite.findMany({ where: { jobId }, select: { invitedUserId: true } })).map((i) => i.invitedUserId));
  for (const invitedUserId of await preferredNetworkIds(planManagerUserId)) {
    if (invited.has(invitedUserId)) continue;
    // One professional who can't be invited (for example "do not invite") must not stop the others or the publish.
    await createInvite(jobId, planManagerUserId, activeRole, { invitedUserId }).catch((e) => console.error("Preferred network invite failed", jobId, invitedUserId, e));
  }
}

/** Invites the current preferred network into the Plan Manager's live "Preferred network only" referrals (or just one of
 *  them): used when someone joins the network and when a paused referral is resumed. */
export async function syncNetworkInvites(planManagerUserId: string, jobId?: string) {
  const jobs = await prisma.supportRequest.findMany({
    where: { postedByUserId: planManagerUserId, status: "OPEN", selectedApplicantUserId: null, ...(jobId ? { id: jobId } : {}) },
    select: { id: true, visibilityTarget: true, workerPreferences: true },
  });
  for (const job of jobs) {
    if ((job.workerPreferences as { reach?: string } | null)?.reach !== "PREFERRED_NETWORK" || job.visibilityTarget?.startsWith("PAUSED:")) continue;
    await inviteNetwork(planManagerUserId, "PLAN_MANAGER", job.id);
  }
}

const REFERRAL_SELECT = {
  id: true, status: true, title: true, category: true, urgency: true, suburb: true, state: true, scheduledStartAt: true, scheduledEndAt: true, createdAt: true,
} as const;

/** Plan Manager demo "Edit" / "Continue draft": the referral wizard saves over its own draft, or over a live referral
 *  that has no selected professional yet. A draft saved without asDraft is published (same checks as posting). */
export async function updateReferral(planManagerUserId: string, activeRole: UserRole, jobId: string, input: PostReferralInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { postedByUserId: true, status: true, selectedApplicantUserId: true, forParticipantUserId: true, visibilityTarget: true } });
  if (!job || job.postedByUserId !== planManagerUserId) throw new NotFoundError("Referral not found");
  const live = job.status === "OPEN" && !job.selectedApplicantUserId;
  if (job.status !== "DRAFT" && !live) throw new BadRequestError("Only a draft, or a live referral with no selected professional, can be edited.");
  if (live && input.asDraft) throw new BadRequestError("A live referral can't go back to a draft. Save your changes instead.");
  if (live && input.participantUserId !== job.forParticipantUserId) throw new BadRequestError("The participant of a live referral can't be changed.");
  const data = await referralData(planManagerUserId, activeRole, input);
  // Saving an edit never resumes a paused referral: the pause marker stays on the visibility value.
  if (job.visibilityTarget?.startsWith("PAUSED:")) data.visibilityTarget = `PAUSED:${data.visibilityTarget}`;
  const saved = await prisma.supportRequest.update({ where: { id: jobId }, data, select: REFERRAL_SELECT });
  if (input.visibility === "PREFERRED_NETWORK" && !input.asDraft && !job.visibilityTarget?.startsWith("PAUSED:")) await inviteNetwork(planManagerUserId, activeRole, jobId);
  return saved;
}

async function referralData(planManagerUserId: string, activeRole: UserRole, input: PostReferralInput) {
  if (activeRole !== "PLAN_MANAGER") {
    throw new ForbiddenError("Only plan managers can post referrals");
  }

  const conn = await prisma.planManagerConnection.findUnique({
    where: {
      planManagerUserId_clientUserId: {
        planManagerUserId,
        clientUserId: input.participantUserId,
      },
    },
  });
  if (!conn || conn.status !== "ACCEPTED") {
    throw new BadRequestError("Participant is not linked to this plan manager");
  }
  const asDraft = !!input.asDraft;
  // "Schedule to be agreed": no start or end yet, so the response deadline is the only date that has to hold.
  const tbc = !!input.scheduleTbc;
  const start = tbc ? SCHEDULE_TBC_START : new Date(input.scheduledStartAt);
  const end = tbc ? SCHEDULE_TBC_END : new Date(input.scheduledEndAt);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) throw new BadRequestError("Choose a valid start and a later end.");
  const deadline = input.responseDeadline ? new Date(input.responseDeadline) : null;
  if (!asDraft) {
    // Plan Manager guide (5 Nov 2026): publish only under current participant authority and an active Basic plan.
    if (!(await subscriptionGated(planManagerUserId, "PLAN_MANAGER"))) {
      throw new ApiError(403, "SUBSCRIPTION_REQUIRED", "Publishing a referral needs an active Basic membership. Save it as a draft — your details are kept.");
    }
    await requirePmPermission(planManagerUserId, input.participantUserId, "SOURCE");
    if (start <= new Date()) throw new BadRequestError("The start time must be in the future.");
    if (!deadline || isNaN(deadline.getTime()) || deadline <= new Date() || deadline >= start) throw new BadRequestError("Set a future response deadline before the start time.");
    if (input.isRecurring && input.recurrenceEnd && new Date(input.recurrenceEnd) <= (tbc ? deadline : start)) {
      throw new BadRequestError(tbc ? "The recurrence end date must be after the response deadline." : "The recurrence end date must be after the first start.");
    }
    if (input.isRecurring && !input.recurrenceEnd) throw new BadRequestError("Add an end date for the recurring referral.");
    const req = input.requirements ?? {};
    if (req.ageGroup === "CHILD" && !req.childScreening) throw new BadRequestError("Working with children screening is required for a child participant.");
    if (!input.visibility) throw new BadRequestError("Choose who can see this referral.");
    if (!input.declarations) throw new BadRequestError("Confirm the sharing declarations before publishing.");
    if (input.visibility === "PREFERRED_NETWORK" && !(await preferredNetworkIds(planManagerUserId)).length) {
      throw new BadRequestError("Add an active professional to your preferred network first, or choose another visibility option.");
    }
  }
  const reach = INVITE_REACH.includes(input.visibility ?? "") ? input.visibility! : null;
  const visibility = reach ? "INVITE_ONLY" : ["ALL", "PROVIDERS_ONLY", "WORKERS_ONLY", "VERIFIED"].includes(input.visibility ?? "") ? input.visibility! : "ALL";

  return {
      forParticipantUserId: input.participantUserId,
      title:                input.title,
      description:          input.description,
      category:             input.category as JobCategory,
      urgency:              bandFor(start), // an undecided schedule is never an immediate-start band
      status:               (asDraft ? "DRAFT" : "OPEN") as JobStatus,
      suburb:               input.suburb,
      state:                input.state,
      scheduledStartAt:     start,
      scheduledEndAt:       end,
      totalHours:           input.totalHours ?? null,
      fundingType:          input.fundingType ? (input.fundingType as FundingType) : null,
      visibilityTarget:     visibility,
      postcode:             input.postcode?.trim() || null,
      applicationDeadlineAt: deadline && !isNaN(deadline.getTime()) ? deadline : null,
      isRecurring:          !!input.isRecurring,
      recurrencePattern:    input.isRecurring ? ({ days: input.recurrenceDays ?? [], endDate: input.recurrenceEnd ?? null } as Prisma.InputJsonValue) : Prisma.DbNull,
      selectedTasks:        input.tasks?.length ? (input.tasks as Prisma.InputJsonValue) : Prisma.DbNull,
      workerPreferences:    ({ ...(input.requirements ?? {}), supportType: input.supportType ?? null, discovery: !!input.discovery, reach } as Prisma.InputJsonValue),
      internalNote:         input.adminNote?.trim() || null,
      contactPreferences:   ({ sharePhone: !!input.sharePhone } as Prisma.InputJsonValue),
  };
}
// ─── Get budget statement for a linked participant ─────────────────────────────

export async function getParticipantBudgetStatement(
  planManagerUserId: string,
  participantUserId: string,
  activeRole: UserRole,
) {
  if (activeRole !== "PLAN_MANAGER") {
    throw new ForbiddenError("Only plan managers can view budget statements");
  }

  const conn = await prisma.planManagerConnection.findUnique({
    where: {
      planManagerUserId_clientUserId: {
        planManagerUserId,
        clientUserId: participantUserId,
      },
    },
  });
  if (!conn || conn.status !== "ACCEPTED") {
    throw new NotFoundError("Participant not linked to this plan manager");
  }

  const [invoices, openJobs, completedJobs, participant] = await Promise.all([
    prisma.invoice.findMany({
      where:   { planManagerUserId, participantUserId },
      orderBy: { sentAt: "desc" },
      include: {
        sender: { select: { id: true, name: true } },
        job:    { select: { id: true, title: true, category: true, scheduledStartAt: true } },
      },
    }),
    prisma.supportRequest.count({
      where: { forParticipantUserId: participantUserId, status: "OPEN" },
    }),
    prisma.supportRequest.count({
      where: { forParticipantUserId: participantUserId, status: { in: ["COMPLETED", "CONFIRMED"] } },
    }),
    prisma.user.findUnique({
      where: { id: participantUserId },
      select: {
        id:   true,
        name: true,
        email: true,
        participantProfile: {
          select: {
            ndisNumber:            true,
            fundingManagementType: true,
            ndisStartDate:         true,
            ndisEndDate:           true,
          },
        },
      },
    }),
  ]);

  const totalHoursInvoiced = invoices.reduce(
    (sum, inv) => sum + (inv.hours ? Number(inv.hours) : 0),
    0,
  );

  return {
    participant,
    linkedSince:       conn.updatedAt,
    invoices,
    invoiceCount:      invoices.length,
    totalHoursInvoiced,
    openJobCount:      openJobs,
    completedJobCount: completedJobs,
  };
}

// ─── List referrals posted by this PM ────────────────────────────────────────

export async function listReferrals(
  planManagerUserId: string,
  activeRole: UserRole,
  params: { status?: string; page: number; limit: number },
) {
  if (activeRole !== "PLAN_MANAGER") {
    throw new ForbiddenError("Only plan managers can list referrals");
  }

  const { page, limit } = params;
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = { postedByUserId: planManagerUserId };
  if (params.status) where.status = params.status;

  const [referrals, total] = await Promise.all([
    prisma.supportRequest.findMany({
      where,
      select: {
        id:               true,
        title:            true,
        category:         true,
        urgency:          true,
        status:           true,
        suburb:           true,
        state:            true,
        scheduledStartAt: true,
        scheduledEndAt:   true,
        totalHours:       true,
        createdAt:        true,
        forParticipant:   { select: { id: true, name: true } },
        _count:           { select: { applications: true } },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.supportRequest.count({ where }),
  ]);

  return { referrals, total, page, limit };
}

// ─── Browse load board ────────────────────────────────────────────────────────

export async function browseLoadBoard(
  planManagerUserId: string,
  activeRole: UserRole,
  params: { category?: string; urgency?: string; suburb?: string; page: number; limit: number },
) {
  if (activeRole !== "PLAN_MANAGER") {
    throw new ForbiddenError("Only plan managers can browse the load board");
  }

  const acceptedConns = await prisma.planManagerConnection.findMany({
    where: { planManagerUserId, status: "ACCEPTED" },
    select: { clientUserId: true },
  });
  const clientIds = acceptedConns.map((c) => c.clientUserId);

  const { page, limit } = params;
  const skip = (page - 1) * limit;

  // Shared summaries only: requests visible to connected professionals (no invite-only, internal or paused records).
  const where: Record<string, unknown> = { status: "OPEN", OR: [{ visibilityTarget: "ALL" }, { visibilityTarget: "VERIFIED" }, { visibilityTarget: "PROVIDERS_ONLY" }, { visibilityTarget: null }] };
  if (params.category) where.category = params.category;
  if (params.urgency)  where.urgency  = params.urgency;
  if (params.suburb) {
    where.suburb = { contains: params.suburb, mode: "insensitive" };
  }

  const [requests, total] = await Promise.all([
    prisma.supportRequest.findMany({
      where,
      select: {
        id:               true,
        title:            true,
        description:      true,
        category:         true,
        urgency:          true,
        status:           true,
        suburb:           true,
        state:            true,
        scheduledStartAt: true,
        scheduledEndAt:   true,
        totalHours:       true,
        createdAt:        true,
        forParticipant:   { select: { id: true, name: true } },
        postedBy:         { select: { id: true, name: true } },
        _count:           { select: { applications: true } },
      },
      orderBy: [{ urgency: "asc" }, { createdAt: "desc" }],
      skip,
      take: limit,
    }),
    prisma.supportRequest.count({ where }),
  ]);

  const clientIdSet = new Set(clientIds);
  // Public summaries exclude full names: a participant is named only when they are this Plan Manager's linked participant.
  const tagged = requests.map((r) => {
    const linked = r.forParticipant ? clientIdSet.has(r.forParticipant.id) : false;
    return { ...r, forParticipant: linked ? r.forParticipant : null, isLinkedParticipant: linked };
  });

  return { requests: tagged, total, page, limit };
}

// ─── List connections ─────────────────────────────────────────────────────────

export async function listConnections(userId: string, activeRole: UserRole) {
  const where =
    activeRole === "PLAN_MANAGER"
      ? { planManagerUserId: userId }
      : { clientUserId: userId };

  return prisma.planManagerConnection.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      planManager: {
        select: {
          id:   true,
          name: true,
          email: true,
          planManagerProfile: {
            select: { businessName: true, stateCoverage: true, acceptingClients: true },
          },
        },
      },
      client: { select: { id: true, name: true, email: true } },
    },
  });
}

// ─── Respond to connection ────────────────────────────────────────────────────

export async function respondToConnection(
  connectionId: string,
  userId: string,
  activeRole: UserRole,
  input: RespondPmConnectionInput,
) {
  const conn = await prisma.planManagerConnection.findUnique({ where: { id: connectionId } });
  if (!conn) throw new NotFoundError("Connection not found");

  const isPm     = activeRole === "PLAN_MANAGER" && conn.planManagerUserId === userId;
  const isClient = activeRole !== "PLAN_MANAGER" && conn.clientUserId === userId;

  if (!isPm && !isClient) {
    throw new ForbiddenError("You are not a party to this connection");
  }
  if (conn.status !== "PENDING") {
    throw new BadRequestError("Connection is already " + conn.status.toLowerCase());
  }
  // Nobody approves their own request: a Plan Manager-initiated connection is answered by the participant.
  if (input.action === "ACCEPT" && ((isPm && conn.initiatedBy === "PLAN_MANAGER") || (isClient && conn.initiatedBy === "CLIENT"))) {
    throw new ForbiddenError("The other party has to accept this connection request.");
  }

  // PM has no free tier — accepting a connection requires an active subscription.
  if (isPm && input.action === "ACCEPT" && !(await subscriptionGated(userId, "PLAN_MANAGER"))) {
    throw new ApiError(
      403,
      "SUBSCRIPTION_REQUIRED",
      "An active subscription is required to accept connection requests. Choose a plan on the Subscription page to continue.",
    );
  }

  const newStatus = input.action === "ACCEPT" ? "ACCEPTED" : "DECLINED";
  return prisma.planManagerConnection.update({
    where: { id: connectionId },
    data:  { status: newStatus },
    include: {
      planManager: { select: { id: true, name: true } },
      client:      { select: { id: true, name: true } },
    },
  });
}
