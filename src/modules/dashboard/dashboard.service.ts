// dashboard.service.ts — role-aware dashboard feed (GET /dashboard).
// Returns real DB data. One call, one response per role.

import { prisma } from "../../lib/prisma";
import type { UserRole } from "@prisma/client";
import type { JobStatus } from "@prisma/client";
import { providerServiceCategories } from "../../lib/provider-categories";

const JOB_SUMMARY = {
  id: true, title: true, category: true, urgency: true,
  suburb: true, state: true, scheduledStartAt: true, totalHours: true,
  status: true, createdAt: true,
} as const;

export async function getSummary(userId: string, activeRole: UserRole) {
  switch (activeRole) {
    case "SUPPORT_WORKER": return workerDashboard(userId);
    case "PARTICIPANT":    return participantDashboard(userId);
    case "COORDINATOR":    return coordinatorDashboard(userId);
    case "PROVIDER":       return providerDashboard(userId);
    case "PLAN_MANAGER":   return planManagerDashboard(userId);
    case "ADMIN":          return adminDashboard();
    default:               return { role: activeRole as string };
  }
}

// ── Shared helpers ────────────────────────────────────────────────────────────

// "Upcoming" = an assigned shift that has not started yet, or one already underway.
// (A shift moves ASSIGNED → IN_PROGRESS when it starts, so an IN_PROGRESS shift can
// never have a start time in the future — filtering both by start >= now hid them all.)
function upcomingWhere(now: Date) {
  return {
    OR: [
      // 3-step flow: an offer that hasn't been accepted yet isn't upcoming work.
      { status: "ASSIGNED" as const, scheduledStartAt: { gte: now }, workerConfirmedAt: { not: null } },
      { status: "IN_PROGRESS" as const },
    ],
  };
}

// Same "party to the job" rule the messages endpoints enforce (getMessages).
function messagePartyWhere(userId: string) {
  return {
    OR: [
      { postedByUserId: userId },
      { forParticipantUserId: userId },
      { selectedApplicantUserId: userId },
      { assignedWorkerUserId: userId },
      { applications: { some: { applicantUserId: userId } } },
    ],
  };
}

// Real unread job-message count (messages from other people newer than the
// reader's lastReadAt for that thread, archived threads excluded) — not notifications.
export async function countUnreadMessages(userId: string): Promise<number> {
  const states = await prisma.jobMessageThreadState.findMany({
    where:  { userId },
    select: { jobId: true, lastReadAt: true, archived: true },
  });
  const archivedIds = states.filter((s) => s.archived).map((s) => s.jobId);
  const readStates  = states.filter((s) => !s.archived && s.lastReadAt);
  return prisma.jobMessage.count({
    where: {
      senderUserId: { not: userId },
      job: { AND: [messagePartyWhere(userId), { id: { notIn: archivedIds } }] },
      AND: [
        // Pair threads: only messages this user may actually read.
        { OR: [{ counterpartUserId: userId }, { job: { postedByUserId: userId } }, { job: { forParticipantUserId: userId } }] },
        { OR: [
          { jobId: { notIn: [...archivedIds, ...readStates.map((s) => s.jobId)] } },
          ...readStates.map((s) => ({ jobId: s.jobId, createdAt: { gt: s.lastReadAt as Date } })),
        ] },
      ],
    },
  });
}

// ── Support Worker ────────────────────────────────────────────────────────────

async function workerDashboard(userId: string) {
  const now = new Date();
  const weekStart = new Date(now);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  weekStart.setHours(0, 0, 0, 0);

  const workerFilter = [{ selectedApplicantUserId: userId }, { assignedWorkerUserId: userId }];

  // Open jobs this worker could be matched to: visible to workers, not their own
  // posts (multi-role accounts), and not ones they have hidden.
  const matchedWhere = {
    status: "OPEN" as const,
    postedByUserId: { not: userId },
    OR: [{ visibilityTarget: "ALL" }, { visibilityTarget: "VERIFIED" }, { visibilityTarget: "WORKERS_ONLY" }, { visibilityTarget: null }],
    bookmarks: { none: { workerUserId: userId, hidden: true } },
  };

  const [
    upcomingShifts,
    allApplications,
    matchedJobs,
    matchedJobCount,
    completedThisWeek,
    savedJobs,
    unreadMessages,
    unreadNotifications,
    upcomingShiftCount,
    activeApplicationCount,
    confirmedShifts,
    availableNowRow,
  ] = await Promise.all([
    prisma.supportRequest.findMany({
      where: { AND: [{ OR: workerFilter }, upcomingWhere(now)] },
      select: { ...JOB_SUMMARY, budgetPerHour: true, isRecurring: true },
      orderBy: { scheduledStartAt: "asc" },
      take: 5,
    }),
    prisma.jobApplication.findMany({
      where: { applicantUserId: userId, status: { not: "WITHDRAWN" } },
      include: {
        job: {
          select: { ...JOB_SUMMARY, budgetPerHour: true, isRecurring: true, shiftType: true, workerConfirmedAt: true, _count: { select: { applications: true } } },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    prisma.supportRequest.findMany({
      where: matchedWhere,
      select: { ...JOB_SUMMARY, budgetPerHour: true, isRecurring: true, shiftType: true, durationType: true, serviceDeliveryMode: true, hideParticipantName: true, postedByUserId: true, _count: { select: { applications: true } } },
      orderBy: [{ urgency: "asc" }, { createdAt: "desc" }],
      take: 20,
    }),
    prisma.supportRequest.count({ where: matchedWhere }),
    prisma.supportRequest.aggregate({
      where: { OR: workerFilter, status: { in: ["COMPLETED", "CONFIRMED"] }, scheduledStartAt: { gte: weekStart } },
      _sum: { totalHours: true },
    }),
    // Bookmarked ("Saved") jobs — the same JobBookmark rows the Saved tab reads.
    prisma.jobBookmark.count({ where: { workerUserId: userId, saved: true } }),
    countUnreadMessages(userId),
    prisma.notification.count({ where: { userId, read: false } }),
    prisma.supportRequest.count({ where: { AND: [{ OR: workerFilter }, upcomingWhere(now)] } }),
    prisma.jobApplication.count({
      where: { applicantUserId: userId, NOT: { status: { in: ["WITHDRAWN", "DECLINED", "REQUEST_FILLED"] } } },
    }),
    prisma.supportRequest.count({ where: { OR: workerFilter, status: { in: ["CONFIRMED", "COMPLETED"] } } }),
    prisma.workerProfile.findUnique({ where: { userId }, select: { isAvailableNow: true, availableNowUntil: true } }),
  ]);

  // totalHours is a Prisma Decimal — Number() converts it (typeof === "number" never held).
  const hoursThisWeek = Number(completedThisWeek._sum.totalHours ?? 0);

  return {
    role: "SUPPORT_WORKER" as const,
    stats: {
      upcomingShifts:     upcomingShiftCount,
      activeApplications: activeApplicationCount,
      matchedJobs:        matchedJobCount,
      hoursThisWeek:      Math.round(hoursThisWeek * 10) / 10,
      completedShifts:    confirmedShifts,
      savedJobs,
      unreadMessages,
    },
    upcomingShifts,
    allApplications: allApplications.map((a) => ({
      applicationId: a.id,
      status:        a.status,
      createdAt:     a.createdAt,
      note:          a.note,
      rateResponse:  a.rateResponse,
      proposedRate:  a.proposedRate,
      job:           a.job,
    })),
    pendingApplications: allApplications
      .filter((a) => a.status === "INTERESTED")
      .map((a) => ({ applicationId: a.id, status: a.status, job: a.job })),
    // Only live decisions: shortlisted on a still-open request, or selected and waiting for this worker to accept.
    shortlistedApplications: allApplications
      .filter((a) =>
        (a.status === "SHORTLISTED" && a.job.status === "OPEN")
        || (a.status === "SELECTED" && a.job.status === "OFFERED"))
      .map((a) => ({ applicationId: a.id, status: a.status, job: a.job })),
    matchedJobs,
    availableNow: {
      isAvailableNow:    availableNowRow?.isAvailableNow ?? false,
      availableNowUntil: availableNowRow?.availableNowUntil ?? null,
    },
    unreadNotifications,
  };
}

// ── Participant ───────────────────────────────────────────────────────────────

async function participantDashboard(userId: string) {
  const now = new Date();
  const pOR = [{ forParticipantUserId: userId }, { postedByUserId: userId }];
  const upcoming = { AND: [{ OR: pOR }, upcomingWhere(now)] };

  const [
    openJobs,
    openCount,
    upcomingShifts,
    upcomingCount,
    awaitingConfirmation,
    awaitingCount,
    draftCount,
    recurringCount,
    urgentCount,
    confirmedCount,
    unreadMessages,
    unreadNotifications,
    applicationsReceived,
  ] = await Promise.all([
    prisma.supportRequest.findMany({ where: { OR: pOR, status: "OPEN" }, select: JOB_SUMMARY, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.supportRequest.count({ where: { OR: pOR, status: "OPEN" } }),
    prisma.supportRequest.findMany({ where: upcoming, select: JOB_SUMMARY, orderBy: { scheduledStartAt: "asc" }, take: 5 }),
    prisma.supportRequest.count({ where: upcoming }),
    prisma.supportRequest.findMany({ where: { OR: pOR, status: "COMPLETED" }, select: JOB_SUMMARY, orderBy: { completedAt: "desc" }, take: 5 }),
    prisma.supportRequest.count({ where: { OR: pOR, status: "COMPLETED" } }),
    prisma.supportRequest.count({ where: { OR: pOR, status: "DRAFT" } }),
    prisma.supportRequest.count({ where: { OR: pOR, isRecurring: true, status: { in: ["OPEN", "OFFERED", "ASSIGNED", "IN_PROGRESS"] } } }),
    prisma.supportRequest.count({ where: { OR: pOR, urgency: "LAST_MINUTE", status: "OPEN" } }),
    prisma.supportRequest.count({ where: { OR: pOR, status: "CONFIRMED" } }),
    countUnreadMessages(userId),
    prisma.notification.count({ where: { userId, read: false } }),
    prisma.jobApplication.count({
      where: {
        job: { OR: [{ forParticipantUserId: userId }, { postedByUserId: userId }], status: { in: ["OPEN", "OFFERED", "ASSIGNED"] } },
        status: { in: ["INTERESTED", "SHORTLISTED"] },
      },
    }),
  ]);

  return {
    role: "PARTICIPANT" as const,
    stats: {
      activeRequests:       openCount,
      applicationsReceived: applicationsReceived,
      confirmedSupports:    confirmedCount,
      upcomingBookings:     upcomingCount,
      awaitingConfirmation: awaitingCount,
      urgentRequests:       urgentCount,
      draftRequests:        draftCount,
      unreadMessages,
      recurringSupports:    recurringCount,
    },
    openJobs,
    upcomingShifts,
    awaitingConfirmation,
    unreadNotifications,
  };
}

// ── Coordinator ───────────────────────────────────────────────────────────────

async function coordinatorDashboard(userId: string) {
  const now = new Date();
  const mine = { postedByUserId: userId };
  const upcoming = { AND: [mine, upcomingWhere(now)] };
  const [
    openJobs, openCount, upcomingShifts, upcomingCount, awaitingConfirmation, awaitingCount,
    managedParticipantCount, unreadMessages, unreadNotifications,
  ] = await Promise.all([
    prisma.supportRequest.findMany({ where: { ...mine, status: "OPEN" }, select: JOB_SUMMARY, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.supportRequest.count({ where: { ...mine, status: "OPEN" } }),
    prisma.supportRequest.findMany({ where: upcoming, select: JOB_SUMMARY, orderBy: { scheduledStartAt: "asc" }, take: 5 }),
    prisma.supportRequest.count({ where: upcoming }),
    prisma.supportRequest.findMany({ where: { ...mine, status: "COMPLETED" }, select: JOB_SUMMARY, orderBy: { completedAt: "desc" }, take: 5 }),
    prisma.supportRequest.count({ where: { ...mine, status: "COMPLETED" } }),
    prisma.user.count({ where: { parentUserId: userId, accountType: "MANAGED", roles: { some: { role: "PARTICIPANT" } } } }),
    countUnreadMessages(userId),
    prisma.notification.count({ where: { userId, read: false } }),
  ]);

  // SC-D03 / SC-D05 — connected participants, new responses, confirmed support, and the latest responses.
  const [connectedParticipants, newResponses, confirmedSupport, recentResponseRows] = await Promise.all([
    prisma.coordinatorParticipantConnection.count({ where: { coordinatorUserId: userId, status: "ACCEPTED" } }),
    prisma.jobApplication.count({ where: { job: { postedByUserId: userId, status: "OPEN" }, status: "INTERESTED" } }),
    prisma.supportRequest.count({ where: { postedByUserId: userId, status: "CONFIRMED" } }),
    prisma.jobApplication.findMany({
      where: { job: { postedByUserId: userId, status: { in: ["OPEN", "OFFERED", "ASSIGNED"] } }, status: { in: ["INTERESTED", "SHORTLISTED"] } },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true, jobId: true, status: true, proposedRate: true, introduction: true, createdAt: true,
        job: { select: { title: true } },
        applicant: { select: { id: true, name: true, avatarUrl: true, roles: { select: { role: true } } } },
      },
    }),
  ]);
  const recentResponses = recentResponseRows.map((a) => ({
    id: a.id, jobId: a.jobId, jobTitle: a.job.title, status: a.status,
    proposedRate: a.proposedRate != null ? Number(a.proposedRate) : null,
    message: a.introduction ?? null, createdAt: a.createdAt,
    applicant: { id: a.applicant.id, name: a.applicant.name, avatarUrl: a.applicant.avatarUrl },
    applicantType: a.applicant.roles.some((r) => r.role === "PROVIDER") ? "Provider" : "Support worker",
  }));

  const [draftCount, urgentCount, unfilledCount] = await Promise.all([
    prisma.supportRequest.count({ where: { postedByUserId: userId, status: "DRAFT" } }),
    prisma.supportRequest.count({ where: { postedByUserId: userId, urgency: "LAST_MINUTE", status: "OPEN" } }),
    prisma.supportRequest.count({ where: { postedByUserId: userId, status: "OPEN", applications: { none: {} } } }),
  ]);

  return {
    role: "COORDINATOR" as const,
    stats: {
      activeRequests:       openCount,
      draftRequests:        draftCount,
      urgentRequests:       urgentCount,
      unfilledRequests:     unfilledCount,
      upcomingShifts:       upcomingCount,
      awaitingConfirmation: awaitingCount,
      managedParticipants:  managedParticipantCount,
      connectedParticipants,
      newResponses,
      confirmedSupport,
      unreadMessages,
    },
    recentResponses,
    openJobs,
    upcomingShifts,
    awaitingConfirmation,
    managedParticipantCount,
    unreadNotifications,
  };
}

// ── Provider ──────────────────────────────────────────────────────────────────
// A Provider is two things at once, and the dashboard keeps them apart:
//   • poster   — staffing requests it posted (postedByUserId) and the responses to them
//   • supplier — opportunities it responded to / was selected for (applicantUserId / selectedApplicantUserId)

async function providerDashboard(userId: string) {
  const now = new Date();
  // Responses *received* on the Provider's own requests (not withdrawn/declined).
  const incoming = {
    job: { postedByUserId: userId },
    status: { notIn: ["WITHDRAWN", "DECLINED", "REQUEST_FILLED"] as ("WITHDRAWN" | "DECLINED" | "REQUEST_FILLED")[] },
  };
  // Legacy only: bookings confirmed before the Provider had to choose its employee on acceptance.
  const awaitingAllocation = { selectedApplicantUserId: userId, status: "ASSIGNED" as const, assignedWorkerUserId: null, workerConfirmedAt: { not: null } };
  // Upcoming work: shifts this Provider was booked for, and its own staffing requests that a worker has filled.
  const active = { AND: [{ OR: [{ selectedApplicantUserId: userId }, { postedByUserId: userId }] }, upcomingWhere(now)] };

  const [
    workerResponses,
    workerResponseCount,
    newResponseCount,
    shortlistedCount,
    myRequests,
    openRequestCount,
    requestsWithResponses,
    pendingExpressions,
    outgoingPendingCount,
    activeShifts,
    unassignedAccepted,
    unassignedCount,
    confirmedIntakesCount,
    unreadMessages,
    unreadNotifications,
    replacementNeeded,
    expiryProfile,
    expiringListings,
    serviceListings,
    recentEnquiries,
    recentConfirmed,
    newInquiryCount,
  ] = await Promise.all([
    prisma.jobApplication.findMany({
      where: incoming,
      include: {
        job: { select: JOB_SUMMARY },
        applicant: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
    prisma.jobApplication.count({ where: incoming }),
    prisma.jobApplication.count({ where: { job: { postedByUserId: userId }, status: "INTERESTED" } }),
    prisma.jobApplication.count({ where: { job: { postedByUserId: userId }, status: "SHORTLISTED" } }),
    prisma.supportRequest.findMany({ where: { postedByUserId: userId, status: "OPEN" }, select: JOB_SUMMARY, orderBy: { createdAt: "desc" }, take: 5 }),
    // A live request whose start has passed is expired, not open (the dashboard board lists the same set).
    prisma.supportRequest.count({ where: { postedByUserId: userId, status: "OPEN", scheduledStartAt: { gt: now } } }),
    prisma.supportRequest.count({ where: { postedByUserId: userId, applications: { some: { status: incoming.status } } } }),
    prisma.jobApplication.findMany({ where: { applicantUserId: userId, status: "INTERESTED" }, include: { job: { select: JOB_SUMMARY } }, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.jobApplication.count({ where: { applicantUserId: userId, status: "INTERESTED" } }),
    prisma.supportRequest.findMany({ where: active, select: { ...JOB_SUMMARY, selectedApplicant: { select: { name: true } }, assignedWorker: { select: { name: true } } }, orderBy: { scheduledStartAt: "asc" }, take: 5 }),
    prisma.supportRequest.findMany({ where: awaitingAllocation, select: JOB_SUMMARY, orderBy: { scheduledStartAt: "asc" }, take: 5 }),
    prisma.supportRequest.count({ where: awaitingAllocation }),
    prisma.supportRequest.count({ where: { selectedApplicantUserId: userId, status: { in: ["CONFIRMED", "COMPLETED"] } } }),
    countUnreadMessages(userId),
    prisma.notification.count({ where: { userId, read: false } }),
    // PD02 "Replacement needed" — own open requests created because a booked shift fell through.
    prisma.supportRequest.findMany({
      where: { postedByUserId: userId, status: "OPEN", OR: [{ promotedFromCancellation: true }, { requestPurposeCategory: "REPLACEMENT" }] },
      select: JOB_SUMMARY, orderBy: { scheduledStartAt: "asc" }, take: 5,
    }),
    prisma.providerProfile.findUnique({
      where: { userId },
      select: { publicLiabilityExpiryDate: true, professionalIndemnityExpiryDate: true, workersCompExpiryDate: true },
    }),
    prisma.providerListing.findMany({
      where: { providerUserId: userId, listingCategory: "HOUSING", status: "ACTIVE", listingExpiresAt: { not: null, lte: new Date(now.getTime() + 14 * 86400000) } },
      select: { id: true, title: true, listingExpiresAt: true },
    }),
    // Live service listings → the categories this Provider can service (drives Relevant opportunities).
    prisma.providerListing.findMany({
      where: { providerUserId: userId, listingCategory: "SERVICE", status: "ACTIVE" },
      select: { serviceCategory: true, serviceCategories: true },
    }),
    // Recent activity feed: enquiries received and confirmed starts (applications come from workerResponses).
    prisma.directInquiry.findMany({
      where: { recipientUserId: userId, parentInquiryId: null },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { id: true, createdAt: true, kind: true, sender: { select: { name: true } } },
    }),
    prisma.supportRequest.findMany({
      where: { selectedApplicantUserId: userId, status: { in: ["CONFIRMED", "COMPLETED"] } },
      orderBy: { updatedAt: "desc" },
      take: 3,
      select: { id: true, title: true, updatedAt: true },
    }),
    // Direct/capacity/housing enquiries still waiting for a first response.
    prisma.directInquiry.count({ where: { recipientUserId: userId, parentInquiryId: null, status: "NEW" } }),
  ]);

  // Relevant opportunities — other people's open, upcoming requests in a category this Provider services.
  const serviceCategoryValues = providerServiceCategories(serviceListings);
  const relevantOpportunities = serviceCategoryValues.length === 0 ? [] : await prisma.supportRequest.findMany({
    where: {
      status: "OPEN",
      postedByUserId: { not: userId },
      scheduledStartAt: { gt: now },
      category: { in: serviceCategoryValues },
    },
    select: JOB_SUMMARY,
    orderBy: { scheduledStartAt: "asc" },
    take: 4,
  });

  // Recent activity — newest first across applications, enquiries and confirmations.
  const recentActivity = [
    ...workerResponses.map((a) => ({
      id: `app-${a.id}`, type: "APPLICATION" as const, at: a.createdAt,
      text: `${a.applicant.name ?? "A worker"} applied to ${a.job.title}`,
    })),
    ...recentEnquiries.map((e) => ({
      id: `enq-${e.id}`, type: "ENQUIRY" as const, at: e.createdAt,
      text: `New ${e.kind === "HOME_LIVING" ? "housing" : e.kind === "CAPACITY" ? "service" : ""} enquiry from ${e.sender.name ?? "a user"}`.replace("  ", " "),
    })),
    ...recentConfirmed.map((r) => ({
      id: `conf-${r.id}`, type: "CONFIRMATION" as const, at: r.updatedAt,
      text: `${r.title} confirmed`,
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 6);

  // 3-step flow (18 Nov 2026): offers sent to this Provider that it still has to accept (choosing an employee).
  const offersToAnswer = await prisma.supportRequest.count({ where: { selectedApplicantUserId: userId, status: "OFFERED" } });

  // PR-D03 — insurance (30 days) and Home and Living listing (14 days) expiries needing attention.
  const soon = new Date(now.getTime() + 30 * 86400000);
  const expiringSoon: { label: string; date: Date }[] = [];
  const addIfSoon = (label: string, date: Date | null | undefined) => { if (date && date <= soon) expiringSoon.push({ label, date }); };
  // Insurance reminders hidden 2026-11-30 (code kept); listing expiries stay.
  const insuranceRemindersEnabled: boolean = false;
  if (insuranceRemindersEnabled) {
    addIfSoon("Public liability insurance", expiryProfile?.publicLiabilityExpiryDate);
    addIfSoon("Professional indemnity insurance", expiryProfile?.professionalIndemnityExpiryDate);
    addIfSoon("Workers compensation insurance", expiryProfile?.workersCompExpiryDate);
  }
  for (const l of expiringListings) addIfSoon(`Listing: ${l.title}`, l.listingExpiresAt);

  return {
    role: "PROVIDER" as const,
    stats: {
      // Incoming responses on the Provider's own requests.
      newEnquiries:          newResponseCount,
      shortlistedCount,
      // Own requests that have received at least one response.
      matchedRequests:       requestsWithResponses,
      confirmedIntakes:      confirmedIntakesCount,
      unfilledWorkforceGaps: unassignedCount,
      unreadMessages,
      // Additive fields.
      openRequests:          openRequestCount,
      responsesReceived:     workerResponseCount,
      outgoingPendingApplications: outgoingPendingCount,
      newInquiries:          newInquiryCount,
    },
    // Responses to the Provider's own requests (what the "Worker responses" card shows).
    workerResponses: workerResponses.map((a) => ({
      applicationId: a.id,
      status:        a.status,
      applicantName: a.applicant.name,
      job:           a.job,
    })),
    myRequests,
    replacementNeeded,
    expiringSoon,
    // The Provider's OWN outgoing expressions of interest on other people's requests.
    pendingExpressions: pendingExpressions.map((a) => ({ applicationId: a.id, job: a.job })),
    activeShifts,
    unassignedAccepted,
    unreadNotifications,
    // Provider demo — Service pipeline strip, Relevant opportunities and Recent activity cards.
    pipeline: {
      awaitingAcceptance: outgoingPendingCount,
      offersToAnswer,
      awaitingIntake:     unassignedCount,
      startConfirmed:     confirmedIntakesCount,
    },
    relevantOpportunities,
    recentActivity,
  };
}

// ── Plan Manager ──────────────────────────────────────────────────────────────

async function planManagerDashboard(userId: string) {
  const [recentInvoices, connectionCounts, unreadMessages, unreadNotifications] = await Promise.all([
    prisma.invoice.findMany({
      where: { planManagerUserId: userId },
      orderBy: { sentAt: "desc" },
      take: 10,
      include: {
        sender:      { select: { id: true, name: true } },
        participant: { select: { id: true, name: true } },
        job:         { select: { id: true, title: true, suburb: true, scheduledStartAt: true } },
      },
    }),
    prisma.planManagerConnection.groupBy({ by: ["status"], where: { planManagerUserId: userId }, _count: { _all: true } }),
    countUnreadMessages(userId),
    prisma.notification.count({ where: { userId, read: false } }),
  ]);

  const counts: Record<string, number> = {};
  for (const row of connectionCounts) {
    counts[row.status] = row._count._all;
  }

  const acceptedConns = await prisma.planManagerConnection.findMany({
    where: { planManagerUserId: userId, status: "ACCEPTED" },
    select: { clientUserId: true },
  });
  const clientIds = acceptedConns.map((c) => c.clientUserId);

  let openReferrals = 0;
  let urgentReferrals = 0;
  let unfilledReferrals = 0;

  if (clientIds.length > 0) {
    const idFilter = { in: clientIds };
    const refs = await Promise.all([
      prisma.supportRequest.count({ where: { forParticipantUserId: idFilter, status: "OPEN" } }),
      prisma.supportRequest.count({ where: { forParticipantUserId: idFilter, urgency: "LAST_MINUTE", status: "OPEN" } }),
      prisma.supportRequest.count({ where: { forParticipantUserId: idFilter, status: "OPEN", applications: { none: {} } } }),
    ]);
    openReferrals = refs[0];
    urgentReferrals = refs[1];
    unfilledReferrals = refs[2];
  }

  return {
    role: "PLAN_MANAGER" as const,
    stats: {
      activeParticipantCases: counts["ACCEPTED"] ?? 0,
      openReferrals,
      urgentReferrals,
      unfilledReferrals,
      recentInvoiceCount: recentInvoices.length,
      unreadMessages,
    },
    recentInvoices,
    connectionCounts: {
      pending:  counts["PENDING"]  ?? 0,
      accepted: counts["ACCEPTED"] ?? 0,
      declined: counts["DECLINED"] ?? 0,
    },
    unreadNotifications,
  };
}

// ── Admin ─────────────────────────────────────────────────────────────────────

async function adminDashboard() {
  const activeStatuses: JobStatus[] = [
  "OPEN",
  "DRAFT",
  "OFFERED",
  "ASSIGNED",
  "IN_PROGRESS",
];

  const [pendingUsers, totalUsers, openJobs, activeJobs, urgentJobs, completedToday, totalInvoices] = await Promise.all([
    prisma.user.count({ where: { status: "PENDING" } }),
    prisma.user.count(),
    prisma.supportRequest.count({ where: { status: "OPEN" } }),
    prisma.supportRequest.count({ where: { status: { in: activeStatuses } } }),
    prisma.supportRequest.count({ where: { status: "OPEN", urgency: "LAST_MINUTE" } }),
    prisma.supportRequest.count({ where: { status: "CONFIRMED", confirmedAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) } } }),
    prisma.invoice.count(),
  ]);

  return {
    role: "ADMIN" as const,
    stats: { pendingUsers, totalUsers, openJobs, activeJobs, urgentJobs, completedToday, totalInvoices },
  };
}
