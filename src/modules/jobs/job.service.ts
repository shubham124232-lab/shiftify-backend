import { randomUUID } from "crypto";
import { offerDeadline, offerIsLive, OFFER_EXPIRED_MESSAGE } from "../../lib/offer-window";
import { prisma } from "../../lib/prisma";
import {
  ApiError,
  NotFoundError,
  ForbiddenError,
  BadRequestError,
  ConflictError,
} from "../../lib/errors";
import { notify } from "../../lib/notify";
import { ROLE_LABELS } from "../../config/constants";
import { canAccessMarketplace, missingRequiredDocs } from "../../middleware/marketplace.middleware";
import { assertEngagementReady, assertWorkerChecksReady } from "../worker-checks/worker-checks.service";
import { authorityLapsed } from "../../lib/authority";
import { assertProviderVerified, assertNdiaEligible, ndiaEligibility, NDIA_RULE_FUNDING_TYPES } from "../provider-verification/provider-verification.service";
import {
  subscriptionGated, getActiveBasePlanKey, hasUnconsumedShiftPass, consumeShiftPass,
  introductoryActionsUsed, incrementIntroductoryActions, INTRODUCTORY_ACTION_LIMIT, hasActiveAddOn, responsesUseFreeActions,
} from "../subscriptions/subscription.service";
import { computeApplicationScore, EXPERIENCE_LEVEL_RANK } from "./job-scoring";
import {
  INTERNAL_ONLY, INTERNAL_MODES, isProviderStaffing, distributionMode, offerData, offerStage,
  assertWorkerFreeAndEligible, confirmedSlotCount, staffingSummaries,
} from "./provider-staffing";
import { notifyMatchingSavedSearches } from "../saved-searches/saved-search.service";
import { assertCoordinatorPermission } from "../coordinator-connections/coordinator-connection.service";
import { assertNotDoNotInvite, listDoNotInviteIds } from "../saved-professionals/saved-professional.service";
import { pauseSchedulesOnBooking } from "../availability-listings/availability-listing.service";
import { isBlockedFromMessaging } from "../users/block.service";
import { resolveJobCentroid } from "../../lib/au-postcode-centroids";
import { haversineKm } from "../../lib/geo";
import type { UserRole, JobCategory, JobUrgency, JobStatus, SupportRequest } from "@prisma/client";
import { ShiftType, FundingType } from "@prisma/client";
import type {
  CreateJobInput,
  JobFiltersInput,
  LiveDashboardFiltersInput,
  ApplyJobInput,
  CancelJobInput,
  AssignWorkerInput,
  SendMessageInput,
  CreateInvoiceInput,
  CreateReplacementInput,
  ProposeMeetAndGreetInput,
  RespondMeetAndGreetInput,
  CreateChangeRequestInput,
  CompleteJobInput,
  RespondChangeRequestInput,
  CloseConnectionInput,
  ExtendJobInput,
  NotifyRunningLateInput,
  SaveWorkerNoteInput,
  BookmarkJobInput,
  UpdateDraftJobInput,
} from "../../validators/job.schema";
import { Prisma } from "@prisma/client";
import { assertCanPostFor } from "../provider-cases/provider-case.service";
import { assertWorkerInAssignScope, type AssignScope } from "./provider-permissions";
import { openWorkerWindow } from "../provider-workspace/provider-workspace.service";

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Full include — used only for GET (read) operations.
const JOB_DETAIL_INCLUDE = {
  postedBy:          { select: { id: true, name: true, avatarUrl: true } },
  forParticipant:    { select: { id: true, name: true, avatarUrl: true } },
  selectedApplicant: { select: { id: true, name: true, avatarUrl: true } },
  assignedWorker:    { select: { id: true, name: true, avatarUrl: true } },
  applications: {
    include: {
      applicant: {
        select: {
          id: true, name: true, avatarUrl: true, phoneVerified: true,
          documents: { select: { docType: true, expiryDate: true, status: true } },
          workerProfile: {
            select: { rating: true, totalReviews: true, hourlyRate: true, servicesOffered: true, experienceLevel: true, suburb: true, state: true, travelRadiusKm: true },
          },
          providerProfile: {
            select: { averageRating: true, totalRatings: true, coreServices: true, businessName: true },
          },
        },
      },
    },
    orderBy: [{ score: "desc" }, { id: "asc" }] as Prisma.JobApplicationOrderByWithRelationInput[],
    take: 10,
  },
  _count: { select: { messages: true, applications: true } },
  meetAndGreets: {
    include: { proposedBy: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" as const },
  },
  changeRequests: {
    include: { requestedBy: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" as const },
  },
} as const;

// Lean select — used for write (mutation) responses.
const JOB_WRITE_SELECT = {
  id:                      true,
  status:                  true,
  title:                   true,
  postedByUserId:          true,
  forParticipantUserId:    true,
  selectedApplicantUserId: true,
  assignedWorkerUserId:    true,
  workerConfirmedAt:       true,
  updatedAt:               true,
  closedOutcome:           true,
  closedReasonCategory:    true,
  closedFeedback:          true,
  closedAt:                true,
  runningLateNotifiedAt:   true,
  runningLateMinutes:      true,
} as const;

// workerPrivateNote is deliberately excluded from JOB_WRITE_SELECT (shared by
// poster-facing writes like assignWorker/cancelJob) — it must never be returned
// to anyone but the worker who wrote it. saveWorkerNote selects it explicitly.
const JOB_WRITE_SELECT_WITH_NOTE = { ...JOB_WRITE_SELECT, workerPrivateNote: true } as const;

// Summary select — used for list views. Exported for public-shiftboard.service.ts
// to spread + extend (lat/lng added, participant-identifying fields excluded).
export const JOB_SUMMARY_SELECT = {
  id:                  true,
  title:               true,
  category:            true,
  subcategory:         true,
  workerPreferences:   true,
  urgency:             true,
  shiftType:           true,
  durationType:        true,
  isRecurring:         true,
  suburb:              true,
  state:               true,
  serviceDeliveryMode: true,
  scheduledStartAt:    true,
  scheduledEndAt:      true,
  totalHours:          true,
  budgetPerHour:       true,
  totalBudget:         true,
  budgetType:          true,
  fundingType:         true,
  visibilityTarget:    true,
  hideParticipantName: true,
  forParticipantUserId: true,
  createdAt:           true,
  status:              true,
  featuredUntil:       true,
  applicationDeadlineAt: true,
} as const;

const CONTACT_VISIBLE_STATUSES: JobStatus[] = ["ASSIGNED", "IN_PROGRESS", "COMPLETED", "CONFIRMED"];

function withContactDetails<T extends {
  status: JobStatus;
  assignedWorkerUserId: string | null;
  selectedApplicantUserId: string | null;
  workerConfirmedAt: Date | null;
  postedByUserId: string;
  addressLine: string | null;
  hideParticipantName: boolean;
  forParticipant: { id: string; name: string; avatarUrl: string | null } | null;
  workerPrivateNote?: string | null;
  lat?: unknown;
  lng?: unknown;
}>(job: T, userId: string, participantContact: { phone: string | null; email: string | null } | null) {
  // The worker/provider "party" on a job is whichever of the two identity fields
  // is set — assignedWorkerUserId only gets set when a Provider hands the job to
  // one of their own team members; a directly-selected Support Worker only ever
  // has selectedApplicantUserId. Checking just one of the two silently locked a
  // directly-hired worker out of contact/address info forever.
  const workerPartyId = job.assignedWorkerUserId ?? job.selectedApplicantUserId;
  // Window 33 private note — only the worker who wrote it may ever read it back.
  const canSeeWorkerNote = workerPartyId === userId;

  // Address/contact release requires BOTH: the job reached an active status AND
  // the worker/provider explicitly accepted the assignment (mutual confirmation,
  // SC-M05/M06/M07) — a one-sided "selected" state is never enough.
  const mutuallyConfirmed =
    CONTACT_VISIBLE_STATUSES.includes(job.status) && job.workerConfirmedAt !== null;

  // A Provider that was selected and then nominated a team worker is a party in its own right (it
  // confirmed the assignment), alongside the worker actually delivering — both are released.
  const isWorkerSide = userId === job.assignedWorkerUserId || userId === job.selectedApplicantUserId;
  const canSeeContact =
    job.postedByUserId === userId || (mutuallyConfirmed && isWorkerSide);

  // The poster always sees the address they entered; a worker/provider only
  // sees it once both sides have confirmed (suburb/state are shown separately
  // and are never redacted).
  const canSeeAddress = canSeeContact;

  // SW doc §4-5 — a poster can opt to keep the participant's name hidden until
  // the same mutual-confirmation point that already gates address/contact.
  // `hideParticipantName` was previously stored and surfaced in list views but
  // never enforced anywhere — it had no effect on what a worker actually saw.
  const shouldMaskName = job.hideParticipantName && !canSeeContact;

  return {
    ...job,
    addressLine: canSeeAddress ? job.addressLine : null,
    // Job-location coordinates are the same "shown only after booking" tier as
    // addressLine — a suburb centroid is still precise enough to be a privacy
    // concern before mutual confirmation. See withContactDetails' addressLine
    // gating above; this mirrors it exactly.
    lat: canSeeAddress ? job.lat : null,
    lng: canSeeAddress ? job.lng : null,
    workerPrivateNote: canSeeWorkerNote ? (job.workerPrivateNote ?? null) : null,
    // "Filled externally" carries the poster's private note: applicants never receive it.
    ...("closedReasonCategory" in job && PRIVATE_CLOSE_CATEGORIES.includes(String(job.closedReasonCategory)) && userId !== job.postedByUserId
      ? { closedFeedback: null }
      : {}),
    forParticipant: job.forParticipant
      ? {
          ...job.forParticipant,
          ...(shouldMaskName ? { name: "Participant" } : {}),
          ...(canSeeContact && participantContact
            ? { phone: participantContact.phone, email: participantContact.email }
            : {}),
        }
      : null,
  };
}

function requireJob(job: { status: JobStatus } | null, jobId: string) {
  if (!job) throw new NotFoundError("We couldn't find that job. It may have been removed.");
  return job;
}

// Posting-allowance gate shared by createJob and publishJob. Returns true when
// the action must be paid for with an unconsumed Shift Pass instead of the
// introductory allowance.
// SC feature guide (27 Oct 2026): a private "Invited professionals only" request is the Growth add-on's Direct
// Invite — it needs active Pro + Growth, is not available with free posts or a Shift Pass, and never uses a free post.
export function isCoordinatorDirectInvite(role: UserRole, visibilityTarget?: string | null): boolean {
  return role === "COORDINATOR" && visibilityTarget === "INVITE_ONLY";
}

async function assertPostingAllowance(userId: string, role: UserRole, visibilityTarget?: string | null): Promise<boolean> {
  if (role !== "COORDINATOR" && role !== "PROVIDER") return false;

  if (role === "PROVIDER") await assertProviderVerified(userId);

  if (isCoordinatorDirectInvite(role, visibilityTarget)) {
    if (!(await hasActiveAddOn(userId, "COORDINATOR", "COORDINATOR_GROWTH"))) {
      throw new ApiError(
        403,
        "SUBSCRIPTION_REQUIRED",
        "A private invited-professionals request uses Direct Invite, which needs active Pro and the Growth add-on. It isn't available with free posts or a Shift Pass.",
      );
    }
    return false;
  }

  if (role === "COORDINATOR" && !(await subscriptionGated(userId, role))) {
    throw new ApiError(
      403,
      "SUBSCRIPTION_REQUIRED",
      "An active subscription is required to post jobs. Choose a plan on the Subscription page to continue.",
    );
  }

  const planKey = await getActiveBasePlanKey(userId, role);
  const freeTier = role === "PROVIDER" ? (!planKey || planKey.endsWith("_FREE")) : !!planKey?.endsWith("_FREE");
  if (!freeTier) return false;

  if ((await introductoryActionsUsed(userId, role)) < INTRODUCTORY_ACTION_LIMIT) return false;
  if (!(await hasUnconsumedShiftPass(userId, role))) {
    throw new ApiError(
      403,
      "SUBSCRIPTION_LIMIT",
      "You've used your 10 introductory actions. Subscribe to a plan or buy a Shift Pass to post more.",
    );
  }
  return true;
}

async function chargePostingAction(userId: string, role: UserRole, jobId: string, useShiftPass: boolean, visibilityTarget?: string | null) {
  if (role !== "COORDINATOR" && role !== "PROVIDER") return;
  if (isCoordinatorDirectInvite(role, visibilityTarget)) return; // Direct Invite never uses a free post
  if (useShiftPass) {
    await consumeShiftPass(userId, role, jobId);
    return;
  }
  const planKey = await getActiveBasePlanKey(userId, role);
  const freeTier = role === "PROVIDER" ? (!planKey || planKey.endsWith("_FREE")) : !!planKey?.endsWith("_FREE");
  if (freeTier) await incrementIntroductoryActions(userId, role);
}

// ─── Create job ───────────────────────────────────────────────────────────────

// Posting-journey timing groups (Last Minute now–2 h, Urgent over 2–6 h,
// Short Notice over 6–48 h, Routine more than 48 h). The forms steer people to the
// right tier, but the API is shared with Flutter, so each tier's window is enforced
// here too. A few minutes of slack covers the gap between choosing a time and
// pressing Post; the lower bounds get a wider slack because a person can legitimately
// spend a while in the form after picking a start time.
const TIER_WINDOWS: Record<JobUrgency, { minMinutes: number; maxMinutes: number | null; label: string; earlier: string; later: string }> = {
  LAST_MINUTE:       { minMinutes: 0,       maxMinutes: 2 * 60,  label: "Last Minute",       earlier: "",                    later: "an Urgent, Short Notice or Routine" },
  URGENT:      { minMinutes: 2 * 60,  maxMinutes: 6 * 60,  label: "Urgent",      earlier: "a Last Minute",             later: "a Short Notice or Routine" },
  SHORT_NOTICE: { minMinutes: 6 * 60,  maxMinutes: 48 * 60, label: "Short Notice", earlier: "a Last Minute or Urgent",   later: "a Routine" },
  ROUTINE:     { minMinutes: 48 * 60, maxMinutes: null,    label: "Routine",     earlier: "a Last Minute, Urgent or Short Notice", later: "" },
};
const TIER_UPPER_SLACK_MINUTES = 10;
const TIER_LOWER_SLACK_MINUTES = 30;

function describeMinutes(minutes: number): string {
  return minutes >= 120 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

// `checkLowerBound` is false when an existing draft is published: time has moved on
// since it was saved, so a start that is now closer than the tier minimum is fine —
// only a start that has passed, or is now beyond the tier maximum, is rejected.
function assertStartMatchesTier(urgency: JobUrgency, scheduledStartAt: Date, checkLowerBound = true): void {
  const tier = TIER_WINDOWS[urgency];
  if (!tier) return;
  const leadMinutes = (scheduledStartAt.getTime() - Date.now()) / 60_000;
  if (leadMinutes < -TIER_UPPER_SLACK_MINUTES) {
    throw new BadRequestError("The start time has already passed. Choose a start time from now onwards.");
  }
  if (tier.maxMinutes !== null && leadMinutes > tier.maxMinutes + TIER_UPPER_SLACK_MINUTES) {
    throw new BadRequestError(
      `${tier.label} support must start within ${describeMinutes(tier.maxMinutes)}. For a later start, post ${tier.later} request instead.`,
    );
  }
  if (checkLowerBound && tier.minMinutes > 0 && leadMinutes < tier.minMinutes - TIER_LOWER_SLACK_MINUTES) {
    throw new BadRequestError(
      `${tier.label} support must start more than ${describeMinutes(tier.minMinutes)} from now. For an earlier start, post ${tier.earlier} request instead.`,
    );
  }
}

export async function createJob(
  posterId: string,
  activeRole: UserRole,
  input: CreateJobInput,
  actorUserId?: string,
) {
  if (activeRole !== "PARTICIPANT" && activeRole !== "COORDINATOR" && activeRole !== "PROVIDER") {
    throw new ForbiddenError("Only participants, coordinators and providers can post requests");
  }

  // A request posted from a Provider participant case needs current authority on that case and an active branch.
  if (input.providerCaseId) {
    if (activeRole !== "PROVIDER") throw new ForbiddenError("Only a Provider can post for a participant case");
    await assertCanPostFor(posterId, input.providerCaseId);
  }

  // A retry or double click of the same posting attempt returns the request that already exists.
  if (input.clientRequestId) {
    const existing = await prisma.supportRequest.findUnique({
      where: { postedByUserId_clientRequestId: { postedByUserId: posterId, clientRequestId: input.clientRequestId } },
      select: JOB_WRITE_SELECT,
    });
    if (existing) return existing;
  }

  const access = await canAccessMarketplace(posterId, activeRole);
  // PR-R06 — a Provider whose minimum verification is incomplete never loses the request: it is saved
  // as a draft ("Ready to post — verification required") and published later from the completed review.
  let asDraft = !!input.asDraft;
  if (!access.canPost) {
    if (activeRole !== "PROVIDER") {
      throw new ForbiddenError(
        `Complete your profile before posting: ${access.missing.join("; ")}`,
      );
    }
    asDraft = true;
  }

  if (!asDraft) {
    assertPriceSet(input.budgetType, input.budgetPerHour, input.totalBudget);
    assertStartMatchesTier((input.urgency ?? "ROUTINE") as JobUrgency, new Date(input.scheduledStartAt));
  }

  // Pricing V2 §2/§6 — Coordinators and Providers get 10 lifetime introductory
  // actions (no expiry); once used, a free-tier account needs a paid plan or an
  // unconsumed Shift Pass. An action is consumed only when a request is
  // published, so saving a draft is free and never blocked.
  // Provider feature guide: an internal-first staffing record is an internal availability check — it stays off
  // external feeds (INTERNAL_ONLY) and uses no introductory action until "Publish externally".
  const internalOnly = activeRole === "PROVIDER" && INTERNAL_MODES.includes(distributionMode(input.distribution) ?? "");
  const shiftPassToConsume = asDraft || internalOnly
    ? false
    : await assertPostingAllowance(posterId, activeRole, input.visibilityTarget);

  let forParticipantUserId: string;
  let createdInlineUserId: string | null = null;

  if ((activeRole === "PARTICIPANT" || activeRole === "PROVIDER") && !input.forParticipantUserId && !input.inlineParticipant) {
    // A Provider staffing request is raised for the Provider's own operational
    // need, not for a named participant, so the poster stands in for the column.
    forParticipantUserId = posterId;
  } else {
    if (input.forParticipantUserId) {
      const participant = await prisma.user.findUnique({
        where: { id: input.forParticipantUserId },
        include: { roles: true },
      });
      if (!participant) throw new NotFoundError("Participant not found");
      if (!participant.roles.some((r) => r.role === "PARTICIPANT")) {
        throw new BadRequestError("That user is not a participant");
      }
      if (participant.parentUserId !== posterId) {
        // Not a MANAGED account under this coordinator — fall back to checking
        // whether this is an INDEPENDENT participant who's connected and granted
        // posting permission (CoordinatorParticipantConnection.canPostRequests).
        if (activeRole === "COORDINATOR") {
          await assertCoordinatorPermission(posterId, input.forParticipantUserId, "canPostRequests");
        } else {
          throw new ForbiddenError("You can only post for a participant you manage");
        }
      }
      forParticipantUserId = input.forParticipantUserId;

    } else if (input.inlineParticipant) {
      const { name, phone, suburb } = input.inlineParticipant;
      // Phone numbers are unique across accounts — say so plainly instead of failing with a server error.
      if (phone) {
        const clash = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
        if (clash) throw new ConflictError("That phone number already belongs to a Shiftify account. Leave the phone blank, or use a different number.");
      }
      const newParticipant = await prisma.user.create({
        data: {
          name,
          phone:        phone ?? null,
          accountType:  "MANAGED",
          status:       "ACTIVE",
          parentUserId: posterId,
          defaultSuburb: suburb ?? null,
          roles: { create: { role: "PARTICIPANT", isActiveDefault: true } },
        },
      });
      await prisma.participantProfile.create({
        data: { userId: newParticipant.id },
      });
      forParticipantUserId = newParticipant.id;
      createdInlineUserId = newParticipant.id;

    } else {
      throw new BadRequestError(
        "Please select which participant this job is for.",
      );
    }
  }

  const status: JobStatus = asDraft ? "DRAFT" : "OPEN";

  // No posting-flow UI collects lat/lng today — fall back to a suburb/postcode
  // centroid so the public Live Shiftboard's map/radius search has something
  // to show. Suburb-level precision only, never street-address.
  const fallbackCentroid = input.lat == null || input.lng == null
    ? resolveJobCentroid(input.suburb, input.state, input.postcode)
    : null;

  let created;
  try {
  created = await prisma.supportRequest.create({
    data: {
      postedByUserId:       posterId,
      createdByActorUserId: actorUserId ?? null, // M1: the human who created it (null if unknown)
      clientRequestId:      input.clientRequestId ?? null,
      forParticipantUserId,
      // Step 1
      title:                input.title,
      description:          input.description ?? "",
      category:             input.category as JobCategory,
      subcategory:          input.subcategory ?? null,
      supportGoal:          input.supportGoal ?? null,
      durationType:         input.durationType ?? null,
      participantPostedAs:  input.participantPostedAs ?? null,
      // Step 2
      urgency:              (input.urgency ?? "ROUTINE") as JobUrgency,
      shiftType:            input.shiftType ? (input.shiftType as ShiftType) : null,
      timeFlexibility:      input.timeFlexibility ?? null,
      scheduledStartAt:     new Date(input.scheduledStartAt),
      scheduledEndAt:       new Date(input.scheduledEndAt),
      totalHours:           input.totalHours ?? null,
      isRecurring:          input.isRecurring ?? false,
      recurrencePattern:    input.recurrencePattern ? (input.recurrencePattern as Prisma.InputJsonValue) : undefined,
      applicationDeadlineAt: input.applicationDeadlineAt ? new Date(input.applicationDeadlineAt) : null,
      // Step 3
      suburb:               input.suburb,
      state:                input.state,
      postcode:             input.postcode ?? null,
      addressLine:          input.addressLine ?? null,
      serviceDeliveryMode:  input.serviceDeliveryMode ?? null,
      locationNotes:        input.locationNotes ?? null,
      lat:                  input.lat ?? fallbackCentroid?.lat ?? null,
      lng:                  input.lng ?? fallbackCentroid?.lng ?? null,
      travelRequired:       input.travelRequired ?? null,
      // Step 6
      fundingType:          input.fundingType ? (input.fundingType as FundingType) : null,
      budgetType:           input.budgetType ?? null,
      budgetPerHour:        input.budgetPerHour ?? null,
      totalBudget:          input.totalBudget ?? null,
      travelReimbursement:  input.travelReimbursement ?? null,
      // Step 7
      visibilityTarget:     internalOnly && !asDraft ? INTERNAL_ONLY : (input.visibilityTarget ?? "ALL"),
      maxApplicants:        input.maxApplicants ?? null,
      hideParticipantName:  input.hideParticipantName ?? false,
      allowQuotes:          input.allowQuotes ?? false,
      allowDirectMessages:  input.allowDirectMessages ?? true,
      // Coordinator extras
      workerPreferences:
  input.workerPreferences
    ? (input.workerPreferences as Prisma.InputJsonValue)
    : undefined,
      selectedTasks:
  input.selectedTasks
    ? (input.selectedTasks as Prisma.InputJsonValue)
    : undefined,
      internalNote:         input.internalNote ?? null,
      branchId:               input.branchId ?? null,
      providerCaseId:         input.providerCaseId ?? null,
      requestType:            input.requestType ?? null,
      responsibleAdminUserId: input.responsibleAdminUserId ?? null,
      workersRequired:        input.workersRequired ?? 1,
      distribution:           input.distribution
        ? ({ ...input.distribution, externalTarget: input.visibilityTarget ?? "ALL" } as Prisma.InputJsonValue)
        : undefined,
      caseReference:        input.caseReference ?? null,
      requestPurposeCategory: input.requestPurposeCategory ?? null,
      // Step 4 (safety-critical)
      riskSafetyNotes:      input.riskSafetyNotes ?? null,
      medicalNotes:         input.medicalNotes ?? null,
      behaviourNotes:       input.behaviourNotes ?? null,
      safetyFlags:
  input.safetyFlags
    ? (input.safetyFlags as Prisma.InputJsonValue)
    : undefined,
      emergencyContactName:         input.emergencyContactName ?? null,
      emergencyContactPhone:        input.emergencyContactPhone ?? null,
      emergencyContactRelationship: input.emergencyContactRelationship ?? null,
      planManagerName:      input.planManagerName ?? null,
      contactPreferences:
  input.contactPreferences
    ? (input.contactPreferences as Prisma.InputJsonValue)
    : undefined,
      responsePreferences:
  input.responsePreferences
    ? (input.responsePreferences as Prisma.InputJsonValue)
    : undefined,
      status,
    },
    select: JOB_WRITE_SELECT,
  });
  } catch (err) {
    // Two submissions of the same attempt raced past the lookup above: keep the first request,
    // drop the person record this one just made, and return the request that won.
    if (input.clientRequestId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      if (createdInlineUserId) {
        await prisma.participantProfile.deleteMany({ where: { userId: createdInlineUserId } }).catch(() => undefined);
        await prisma.userRoleAssignment.deleteMany({ where: { userId: createdInlineUserId } }).catch(() => undefined);
        await prisma.user.delete({ where: { id: createdInlineUserId } }).catch(() => undefined);
      }
      const winner = await prisma.supportRequest.findUnique({
        where: { postedByUserId_clientRequestId: { postedByUserId: posterId, clientRequestId: input.clientRequestId } },
        select: JOB_WRITE_SELECT,
      });
      if (winner) return winner;
    }
    throw err;
  }

  if (status === "OPEN" && !internalOnly) await chargePostingAction(posterId, activeRole, created.id, shiftPassToConsume, input.visibilityTarget);

  return created;
}

// ─── Publish a draft ─────────────────────────────────────────────────────────

// Every live request carries a price. NDIS-rate requests are left as they are (client decision pending).
function assertPriceSet(budgetType: string | null | undefined, budgetPerHour: unknown, totalBudget?: unknown) {
  if (budgetType === "NDIS") return;
  if (budgetType === "TOTAL" && Number(totalBudget ?? 0) > 0) return;
  if (!(Number(budgetPerHour ?? 0) > 0)) throw new BadRequestError("Enter the hourly price before posting.");
}

export async function publishJob(jobId: string, posterId: string, activeRole?: UserRole, opts: { authorityConfirmed?: boolean } = {}) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can publish this job");
  if (job!.status !== "DRAFT") throw new BadRequestError("Only a draft job can be published.");
  const review = repostReviewOf(job!.responsePreferences);
  if (review?.dates) throw new BadRequestError("This is a copy of an earlier request. Update the dates and times before publishing.");
  if (review?.authority && !opts.authorityConfirmed) throw new BadRequestError("Confirm you're still authorised to post this request before publishing.");
  if (activeRole) {
    const access = await canAccessMarketplace(posterId, activeRole);
    if (!access.canPost) throw new ForbiddenError(`Verification required before this request can be posted: ${access.missing.join("; ")}`);
  }
  assertPriceSet(job!.budgetType, job!.budgetPerHour, job!.totalBudget);
  assertStartMatchesTier(job!.urgency, job!.scheduledStartAt, false);
  const internalOnly = activeRole === "PROVIDER" && INTERNAL_MODES.includes(distributionMode(job!.distribution) ?? "");
  const shiftPassToConsume = activeRole && !internalOnly ? await assertPostingAllowance(posterId, activeRole, job!.visibilityTarget) : false;
  if (review) {
    const { repostReview: _r, ...rest } = job!.responsePreferences as Record<string, unknown>;
    await prisma.supportRequest.update({ where: { id: jobId }, data: { responsePreferences: rest as Prisma.InputJsonValue } });
  }
  const published = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  internalOnly
      ? {
          status: "OPEN",
          visibilityTarget: INTERNAL_ONLY,
          distribution: { ...offerData({ applicationData: job!.distribution }), externalTarget: job!.visibilityTarget === INTERNAL_ONLY ? "ALL" : (job!.visibilityTarget ?? "ALL") } as Prisma.InputJsonValue,
        }
      : { status: "OPEN" },
    select: JOB_WRITE_SELECT,
  });

  if (activeRole && !internalOnly) await chargePostingAction(posterId, activeRole, jobId, shiftPassToConsume, job!.visibilityTarget);

  // Best-effort — a notify bug should never block the publish itself.
  if (!internalOnly) {
    notifyMatchingSavedSearches(job!).catch((err) =>
      console.error("[saved-search] notify failed:", err),
    );
  }

  return published;
}

// ─── Publish an internal-first staffing record externally ───────────────────
// Provider feature guide: "Internal records offer Publish externally." This is a new external publication, so it
// uses one introductory action (or a Shift Pass / plan access) exactly like posting externally from the start.
export async function publishJobExternally(jobId: string, posterId: string, activeRole: UserRole) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the request owner can publish it externally");
  if (job!.status !== "OPEN") throw new BadRequestError("Only a live internal request can be published externally.");
  if (job!.visibilityTarget === `PAUSED:${INTERNAL_ONLY}`) throw new BadRequestError("Resume this request before publishing it externally.");
  if (job!.visibilityTarget !== INTERNAL_ONLY) throw new BadRequestError("This request is already published externally.");
  if (job!.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started.");
  const access = await canAccessMarketplace(posterId, activeRole);
  if (!access.canPost) throw new ForbiddenError(`Verification required before this request can be posted: ${access.missing.join("; ")}`);

  const dist = offerData({ applicationData: job!.distribution });
  const target = typeof dist.externalTarget === "string" && dist.externalTarget !== INTERNAL_ONLY ? dist.externalTarget : "ALL";
  const shiftPassToConsume = await assertPostingAllowance(posterId, activeRole, target);
  const published = await prisma.supportRequest.update({
    where: { id: jobId },
    data: {
      visibilityTarget: target,
      distribution: { ...dist, mode: "INTERNAL_THEN_EXTERNAL", externalPublishedAt: new Date().toISOString() } as Prisma.InputJsonValue,
    },
    select: JOB_WRITE_SELECT,
  });
  await chargePostingAction(posterId, activeRole, jobId, shiftPassToConsume, target);
  notifyMatchingSavedSearches(job!).catch((err) => console.error("[saved-search] notify failed:", err));
  return published;
}

// ─── List jobs (role-based, with spec filters) ────────────────────────────────

// SW doc §4-5 profile-match indicator. Only the two fields with a real,
// typed value-space shared between SupportRequest and WorkerProfile are
// compared — job.category (JobCategory enum, identical strings to
// WorkerProfile.servicesOffered) and workerPreferences.experienceLevel (the
// same BEGINNER..EXPERT enum as WorkerProfile.experienceLevel, per the
// existing client-side filter in Web/app/(dashboard)/jobs/page.tsx).
// workerPreferences/selectedTasks/safetyFlags are otherwise untyped JSON
// blobs with no fixed key contract, so they're deliberately not used here —
// guessing at their shape would produce a "match" indicator that's just noise.
function computeMatchSummary(
  job: { category: JobCategory; workerPreferences: unknown },
  worker: { servicesOffered: unknown; experienceLevel: string | null },
): { met: string[]; missing: string[] } {
  const met: string[] = [];
  const missing: string[] = [];

  const servicesOffered = Array.isArray(worker.servicesOffered) ? worker.servicesOffered : [];
  if (servicesOffered.includes(job.category)) {
    met.push("Service category");
  } else {
    missing.push("Service category");
  }

  const requiredLevel = (job.workerPreferences as { experienceLevel?: string } | null)?.experienceLevel;
  if (requiredLevel && requiredLevel in EXPERIENCE_LEVEL_RANK) {
    const workerRank = EXPERIENCE_LEVEL_RANK[worker.experienceLevel ?? ""] ?? -1;
    if (workerRank >= EXPERIENCE_LEVEL_RANK[requiredLevel]) {
      met.push("Experience level");
    } else {
      missing.push("Experience level");
    }
  }

  return { met, missing };
}

// SW doc Windows 17-18 — "Posted by role". A request carries no stored poster role, so it is read from the
// poster's own roles: someone posting for a different participant is a Coordinator or Provider; otherwise Participant.
type PosterRoleLabel = "Participant" | "Support Coordinator" | "Provider" | "Plan Manager";
async function resolvePosterRoles(
  jobs: { postedByUserId: string; forParticipantUserId: string | null }[],
): Promise<Map<string, PosterRoleLabel>> {
  const ids = [...new Set(jobs.map((j) => j.postedByUserId))];
  const rows = ids.length
    ? await prisma.userRoleAssignment.findMany({ where: { userId: { in: ids } }, select: { userId: true, role: true } })
    : [];
  const byUser = new Map<string, Set<string>>();
  for (const r of rows) byUser.set(r.userId, (byUser.get(r.userId) ?? new Set()).add(r.role));
  const out = new Map<string, PosterRoleLabel>();
  for (const j of jobs) {
    const roles = byUser.get(j.postedByUserId) ?? new Set<string>();
    const forOther = j.forParticipantUserId != null && j.forParticipantUserId !== j.postedByUserId;
    out.set(j.postedByUserId + "|" + (j.forParticipantUserId ?? ""),
      forOther && roles.has("PLAN_MANAGER") ? "Plan Manager"
      : forOther && roles.has("PROVIDER") ? "Provider"
      : forOther && roles.has("COORDINATOR") ? "Support Coordinator"
      : !forOther && roles.has("PROVIDER") && !roles.has("PARTICIPANT") ? "Provider"
      : "Participant");
  }
  return out;
}

export async function listJobs(
  userId: string,
  activeRole: UserRole,
  filters: JobFiltersInput,
) {
  const {
    suburb, state, category, urgency, status, shiftType, fundingType,
    isRecurring, visibilityTarget, startFrom, startTo, postedWithinHours,
    postedByRole, page, limit, sortBy, savedOnly, includeHidden,
    search, duration, minRate, maxDistanceKm, timeOfDay, participantTransport,
    ageGroup, workerPreference, qualification, originSuburb,
  } = filters;
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = {};
  const andClauses: Record<string, unknown>[] = [];

  // ── Text / location ──────────────────────────────────────────────────────
  if (suburb) where.suburb = { contains: suburb, mode: "insensitive" };
  if (state)  where.state  = { contains: state,  mode: "insensitive" };
  // SW doc Window 16 — one box for suburb or postcode
  if (search) andClauses.push({ OR: [{ suburb: { contains: search, mode: "insensitive" } }, { postcode: { startsWith: search } }] });
  if (duration === "SHORT")  andClauses.push({ totalHours: { lte: 2 } });
  if (duration === "MEDIUM") andClauses.push({ totalHours: { gt: 2, lte: 6 } });
  if (duration === "LONG")   andClauses.push({ totalHours: { gt: 6 } });
  if (minRate) andClauses.push({ budgetPerHour: { gte: minRate } });
  if (participantTransport) andClauses.push({ travelRequired: "PARTICIPANT_TRANSPORT" });

  // ── Category / type filters ──────────────────────────────────────────────
  if (category)    where.category    = category;
  if (urgency)     where.urgency     = urgency;
  if (shiftType)   where.shiftType   = shiftType;
  if (fundingType) where.fundingType = fundingType;
  if (typeof isRecurring === "boolean") where.isRecurring = isRecurring;

  // ── Date window ──────────────────────────────────────────────────────────
  if (startFrom || startTo) {
    where.scheduledStartAt = {
      ...(startFrom ? { gte: new Date(startFrom) } : {}),
      ...(startTo   ? { lte: new Date(startTo) }   : {}),
    };
  }
  if (postedWithinHours) {
    const cutoff = new Date(Date.now() - postedWithinHours * 60 * 60 * 1000);
    where.createdAt = { gte: cutoff };
  }

  // ── Poster role filter ───────────────────────────────────────────────────
  if (postedByRole) {
    where.postedBy = { roles: { some: { role: postedByRole } } };
  }

  // ── Role-based scoping ───────────────────────────────────────────────────
  // Worker shiftboard: only shifts in the worker's service areas (same rule as the external offer gate).
  // A worker with no service areas set sees all shifts.
  if (activeRole === "SUPPORT_WORKER") {
    const areas = await workerServiceAreas(userId);
    if (areas.length > 0) andClauses.push({ OR: areas.map((a) => ({ suburb: { equals: a, mode: "insensitive" } })) });
  }
  switch (activeRole) {
    case "PARTICIPANT":
      where.OR = [{ forParticipantUserId: userId }, { postedByUserId: userId }];
      if (status) where.status = status;
      break;

    case "COORDINATOR":
      where.postedByUserId = userId;
      if (status) where.status = status;
      break;

    case "SUPPORT_WORKER":
      where.status = status ?? "OPEN";
      // Only show posts the worker can see
      where.OR = [
        { visibilityTarget: "ALL" },
        { visibilityTarget: "VERIFIED" },
        { visibilityTarget: "WORKERS_ONLY" },
        { visibilityTarget: null },
      ];
      // SW doc Windows 16-17 — Saved tab / hidden-jobs handling
      if (savedOnly) {
        where.bookmarks = { some: { workerUserId: userId, saved: true } };
      } else if (!includeHidden) {
        where.bookmarks = { none: { workerUserId: userId, hidden: true } };
      }
      break;

    case "PROVIDER":
      where.status = status ?? "OPEN";
      where.OR = [
        { visibilityTarget: "ALL" },
        { visibilityTarget: "VERIFIED" },
        { visibilityTarget: "PROVIDERS_ONLY" },
        { visibilityTarget: null },
      ];
      break;

    case "PLAN_MANAGER": {
      const conns = await prisma.planManagerConnection.findMany({
        where: { planManagerUserId: userId, status: "ACCEPTED" },
        select: { clientUserId: true },
      });
      where.forParticipantUserId = { in: conns.map((c) => c.clientUserId) };
      if (status) where.status = status;
      break;
    }

    case "ADMIN":
      if (status) where.status = status;
      break;

    default:
      where.status = "OPEN";
  }

  // Freshness (SW doc Window 17) — a one-off request whose shift has already finished, or whose
  // response window has closed, is no longer an opportunity on the worker/provider board.
  if ((activeRole === "SUPPORT_WORKER" || activeRole === "PROVIDER") && where.status === "OPEN") {
    const now = new Date();
    andClauses.push(
      { OR: [{ isRecurring: true }, { scheduledEndAt: { gt: now } }] },
      { OR: [{ applicationDeadlineAt: null }, { applicationDeadlineAt: { gt: now } }] },
    );
  }
  if (andClauses.length) where.AND = andClauses;

  // ── Visibility override if caller passed it explicitly ───────────────────
  if (visibilityTarget && (activeRole === "ADMIN" || activeRole === "COORDINATOR")) {
    where.visibilityTarget = visibilityTarget;
  }

  // ── Sort ─────────────────────────────────────────────────────────────────
  // Featured Shift (Pricing V2 §8) only pins within its own urgency tier — a
  // paid promotion must never outrank a genuinely more urgent, unpaid post.
  const orderBy: Record<string, unknown>[] =
    sortBy === "newest"    ? [{ featuredUntil: "desc" }, { createdAt: "desc" }]
    : sortBy === "startDate" ? [{ scheduledStartAt: "asc" }]
    : sortBy === "rate"      ? [{ budgetPerHour: { sort: "desc", nulls: "last" } }, { scheduledStartAt: "asc" }]
    : sortBy === "bestMatch" ? [{ urgency: "asc" }, { featuredUntil: "desc" }, { scheduledStartAt: "asc" }]
    : /* urgency (default) */ [{ urgency: "asc" }, { featuredUntil: "desc" }, { scheduledStartAt: "asc" }];

  // Distance and time-of-day cannot be expressed in the query, so these resolve a candidate id list
  // first (display/matching only — never GPS tracking), then page through it.
  const workerGeo = activeRole === "SUPPORT_WORKER" && (sortBy === "nearest" || maxDistanceKm)
    ? await prisma.workerProfile.findUnique({ where: { userId }, select: { lat: true, lng: true, suburb: true, postcode: true } })
    : null;
  let origin: { lat: number; lng: number } | null = null;
  if (workerGeo && originSuburb) {
    origin = resolveJobCentroid(originSuburb, undefined) as { lat: number; lng: number } | null;
  } else if (workerGeo) {
    origin = workerGeo.lat != null && workerGeo.lng != null
      ? { lat: workerGeo.lat, lng: workerGeo.lng }
      : (workerGeo.suburb ? resolveJobCentroid(workerGeo.suburb, undefined, workerGeo.postcode ?? undefined) : null) as { lat: number; lng: number } | null;
  }
  const distanceById = new Map<string, number>();
  let idPage: string[] | null = null;
  let candidateTotal = 0;
  if ((origin && (sortBy === "nearest" || maxDistanceKm)) || timeOfDay || ageGroup || workerPreference || qualification) {
    const cands = await prisma.supportRequest.findMany({
      where: where as any, take: 1000, orderBy: orderBy as any,
      select: { id: true, lat: true, lng: true, scheduledStartAt: true, workerPreferences: true },
    });
    const HOUR_BANDS: Record<string, (h: number) => boolean> = {
      MORNING: (h) => h >= 6 && h < 12, AFTERNOON: (h) => h >= 12 && h < 17,
      EVENING: (h) => h >= 17 && h < 22, OVERNIGHT: (h) => h >= 22 || h < 6,
    };
    let kept = cands.filter((c) => {
      const wp = (c.workerPreferences ?? {}) as { participantAgeGroup?: string; genderRequired?: boolean; genderValue?: string; qualification?: unknown };
      if (ageGroup && wp.participantAgeGroup !== ageGroup) return false;
      if (qualification && !wp.qualification) return false;
      if (workerPreference) {
        const g = wp.genderRequired ? (wp.genderValue ?? "").toUpperCase().replace("-", "_") : "";
        if (workerPreference === "ANY" ? !!g : g !== workerPreference) return false;
      }
      if (!timeOfDay) return true;
      const h = Number(new Intl.DateTimeFormat("en-AU", { hour: "numeric", hour12: false, timeZone: "Australia/Sydney" }).format(c.scheduledStartAt)) % 24;
      return HOUR_BANDS[timeOfDay](h);
    });
    if (origin) {
      for (const c of kept) {
        if (c.lat != null && c.lng != null) distanceById.set(c.id, haversineKm(origin.lat, origin.lng, Number(c.lat), Number(c.lng)));
      }
      if (maxDistanceKm) kept = kept.filter((c) => (distanceById.get(c.id) ?? Infinity) <= maxDistanceKm);
      if (sortBy === "nearest") kept = [...kept].sort((a, b) => (distanceById.get(a.id) ?? Infinity) - (distanceById.get(b.id) ?? Infinity));
    }
    candidateTotal = kept.length;
    idPage = kept.slice(skip, skip + limit).map((c) => c.id);
  }

  const [rawJobsUnordered, totalQuery] = await Promise.all([
    prisma.supportRequest.findMany({
      where:   (idPage ? { id: { in: idPage } } : where) as any,
      ...(idPage ? {} : { skip, take: limit, orderBy: orderBy as any }),
      select:  {
        ...JOB_SUMMARY_SELECT,
        // Include own application status for workers/providers
        applications: {
          where:  { applicantUserId: userId },
          select: { id: true, status: true },
          take:   1,
        },
        bookmarks: {
          where:  { workerUserId: userId },
          select: { saved: true, hidden: true },
          take:   1,
        },
        _count: { select: { applications: true } },
        postedByUserId: true,
      },
    }),
    idPage ? Promise.resolve(candidateTotal) : prisma.supportRequest.count({ where: where as any }),
  ]);
  const total = totalQuery;
  const rawJobs = idPage
    ? idPage.map((id) => rawJobsUnordered.find((j) => j.id === id)).filter((j): j is (typeof rawJobsUnordered)[number] => !!j)
    : rawJobsUnordered;

  // SW doc §4-5 — only meaningful for the browsing worker's own profile.
  const workerSelf = activeRole === "SUPPORT_WORKER"
    ? await prisma.workerProfile.findUnique({
        where:  { userId },
        select: { servicesOffered: true, experienceLevel: true },
      })
    : null;

  const posterRoles = await resolvePosterRoles(rawJobs);
  const jobs = rawJobs.map(({ applications, bookmarks, createdAt, totalHours, postedByUserId: _poster, ...rest }) => ({
    ...rest,
    postedByRoleLabel: posterRoles.get(_poster + "|" + (rest.forParticipantUserId ?? "")),
    postedAt:       createdAt,
    estimatedHours: totalHours,
    ownApplication: applications[0] ?? null,
    saved:          bookmarks?.[0]?.saved ?? false,
    hidden:         bookmarks?.[0]?.hidden ?? false,
    matchSummary:   workerSelf ? computeMatchSummary(rest, workerSelf) : undefined,
    ...(distanceById.has(rest.id) ? { distanceKm: Math.round(distanceById.get(rest.id)!) } : {}),
    // Support Worker demo "Nearby shifts" map: the public suburb centre, never the request's own coordinates.
    ...(distanceById.has(rest.id) ? { suburbCentre: resolveJobCentroid(rest.suburb, rest.state) } : {}),
  }));

  return { jobs, total, page, limit, pages: Math.ceil(total / limit) };
}

// ─── Live Dashboard (universal cross-role board) ──────────────────────────────
// Deliberately NOT built on top of listJobs()/its `where` construction above —
// that function's role-based scoping is a `switch` that also backs Coordinator's
// "Urgent Requests" (own-posted-only) and other ownership-scoped call sites.
// The Live Dashboard's whole point is to drop that ownership scoping (every
// role sees every open job, not just their own), so it needs its own `where`
// logic to avoid ever leaking the universal behavior into those existing paths.
// It DOES still apply the same visibilityTarget gate listJobs() uses for
// Worker/Provider viewers — the Live Dashboard removes ownership scoping, not
// the Workers-only/Providers-only restriction (confirmed decision, see plan).
export async function listLiveDashboardJobs(
  userId: string,
  activeRole: UserRole,
  filters: LiveDashboardFiltersInput,
) {
  const {
    suburb, state, category, urgency, shiftType, fundingType,
    isRecurring, startFrom, startTo, postedWithinHours,
    postedByRole, page, limit, sortBy,
  } = filters;
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = { status: "OPEN" };

  if (suburb) where.suburb = { contains: suburb, mode: "insensitive" };
  if (state)  where.state  = { contains: state,  mode: "insensitive" };

  if (category)    where.category    = category;
  if (urgency)     where.urgency     = urgency;
  if (shiftType)   where.shiftType   = shiftType;
  if (fundingType) where.fundingType = fundingType;
  if (typeof isRecurring === "boolean") where.isRecurring = isRecurring;

  if (startFrom || startTo) {
    where.scheduledStartAt = {
      ...(startFrom ? { gte: new Date(startFrom) } : {}),
      ...(startTo   ? { lte: new Date(startTo) }   : {}),
    };
  }
  if (postedWithinHours) {
    const cutoff = new Date(Date.now() - postedWithinHours * 60 * 60 * 1000);
    where.createdAt = { gte: cutoff };
  }

  if (postedByRole) {
    where.postedBy = { roles: { some: { role: postedByRole } } };
  }

  if (activeRole === "SUPPORT_WORKER") {
    where.OR = [
      { visibilityTarget: "ALL" },
      { visibilityTarget: "VERIFIED" },
      { visibilityTarget: "WORKERS_ONLY" },
      { visibilityTarget: null },
    ];
  } else if (activeRole === "PROVIDER") {
    where.OR = [
      { visibilityTarget: "ALL" },
      { visibilityTarget: "VERIFIED" },
      { visibilityTarget: "PROVIDERS_ONLY" },
      { visibilityTarget: null },
    ];
  }
  // Participant/Coordinator/Plan Manager/Admin viewers: no visibilityTarget
  // filter — that flag was never meant to restrict those roles.
  // A paused request takes no new responses, so it leaves the shared feed for
  // everyone except its poster.
  where.AND = [{ OR: [{ visibilityTarget: null }, { NOT: { visibilityTarget: { startsWith: "PAUSED:" } } }, { postedByUserId: userId }] }];

  const orderBy: Record<string, string>[] =
    sortBy === "newest"    ? [{ featuredUntil: "desc" }, { createdAt: "desc" }]
    : sortBy === "startDate" ? [{ scheduledStartAt: "asc" }]
    : /* urgency/bestMatch (default) */ [{ urgency: "asc" }, { featuredUntil: "desc" }, { scheduledStartAt: "asc" }];

  const [rawJobs, total] = await Promise.all([
    prisma.supportRequest.findMany({
      where:   where as any,
      skip,
      take:    limit,
      orderBy: orderBy as any,
      select:  {
        ...JOB_SUMMARY_SELECT,
        postedByUserId: true,
        _count: { select: { applications: true } },
      },
    }),
    prisma.supportRequest.count({ where: where as any }),
  ]);

  const jobs = rawJobs.map(({ createdAt, totalHours, ...rest }) => ({
    ...rest,
    postedAt:       createdAt,
    estimatedHours: totalHours,
    isOwnRequest:   rest.postedByUserId === userId,
  }));

  return { jobs, total, page, limit, pages: Math.ceil(total / limit) };
}

// ─── My jobs ─────────────────────────────────────────────────────────────────

// Shared role-scoping for "jobs I'm involved in" — used by both listMyJobs
// and listMessageThreads (a message thread only ever exists on a job the
// caller is already a party to, so the same scoping applies).
async function buildMyJobsWhere(userId: string, activeRole: UserRole, status?: string) {
  let where: Record<string, unknown> = {};
  if (status) where.status = status;

  switch (activeRole) {
    case "SUPPORT_WORKER":
      where.OR = [
        { assignedWorkerUserId: userId },
        { selectedApplicantUserId: userId },
        { applications: { some: { applicantUserId: userId } } },
      ];
      break;

    case "PROVIDER": {
      const teamWorkerIds = (
        await prisma.user.findMany({
          where: { parentUserId: userId },
          select: { id: true },
        })
      ).map((u) => u.id);

      where.OR = [
        { postedByUserId: userId },
        { selectedApplicantUserId: userId },
        { applications: { some: { applicantUserId: userId } } },
        ...(teamWorkerIds.length > 0
          ? [{ assignedWorkerUserId: { in: teamWorkerIds } }]
          : []),
      ];
      break;
    }

    case "PARTICIPANT":
      where.OR = [{ forParticipantUserId: userId }, { postedByUserId: userId }];
      break;

    case "COORDINATOR":
      where.postedByUserId = userId;
      break;

    default:
      where.postedByUserId = userId;
  }

  return where;
}

// Participant demo statuses: Open · Responses received · Awaiting allocation · Awaiting worker acceptance · Ready to confirm ·
// Confirmed · In progress · Completion reported · Completed · Cancelled (plus Draft, which the demo keeps separately).
export function participantStage(
  job: { status: JobStatus; workerConfirmedAt: Date | null; assignedWorkerUserId: string | null; selectedApplicantUserId: string | null },
  applications: number,
  _selectedIsProvider: boolean,
): string {
  // 3-step flow statuses (client demos, 18 Nov 2026). An offer is accepted and confirmed in one step, so the old
  // "Awaiting allocation", "Awaiting worker acceptance" and "Ready to confirm" stages no longer exist.
  switch (job.status) {
    case "DRAFT": return "Draft";
    case "OPEN": return applications > 0 ? "Responses received" : "Open";
    case "OFFERED": return "Offer sent";
    case "ASSIGNED": return job.workerConfirmedAt ? "Confirmed" : "Offer sent";
    case "IN_PROGRESS": return "In progress";
    case "COMPLETED": return "Completion reported";
    case "CONFIRMED": return "Completed";
    case "CANCELLED": return "Cancelled";
    default: return "Open";
  }
}

// `page` is opt-in: callers that send no `limit` keep the original single list (newest 100) so aggregating screens
// (calendar, reports, dashboards) are unchanged. Paged callers also get `total` and per-status `counts`.
export async function listMyJobs(userId: string, activeRole: UserRole, status?: string, page?: { limit: number; offset: number }) {
  const where = await buildMyJobsWhere(userId, activeRole, status);
  const countsPromise = page
    ? buildMyJobsWhere(userId, activeRole).then((all) =>
        prisma.supportRequest.groupBy({ by: ["status"], where: all as any, _count: { _all: true } }))
    : null;

  const jobs = await prisma.supportRequest.findMany({
    relationLoadStrategy: "join", // one SQL statement instead of one round trip per relation (Neon is ~0.5 s per trip)
    where:   where as any,
    select:  {
      ...JOB_SUMMARY_SELECT,
      _count: { select: { applications: true } },
      // SW doc Window 31 — worker-confirmation stage, poster, and cancellation for the My Support cards.
      workerConfirmedAt: true, selectedApplicantUserId: true, assignedWorkerUserId: true,
      cancelledAt: true, cancelledByRole: true, postedByUserId: true,
      workersRequired: true, responsibleAdminUserId: true, requestType: true,
      postedBy:       { select: { name: true } },
      forParticipant: { select: { name: true } },
      selectedApplicant: { select: { name: true, roles: { select: { role: true } } } },
      assignedWorker:    { select: { name: true } },
      applications:   { where: { applicantUserId: userId }, select: { status: true }, take: 1 },
    },
    orderBy: [{ scheduledStartAt: "desc" }, { id: "asc" }],
    take:    page ? page.limit : 100,
    ...(page ? { skip: page.offset } : {}),
  });
  const statusCounts = countsPromise ? await countsPromise : null;

  // SC-M01 "Shortlisted" view — how many responses on each request the poster has shortlisted.
  // Independent of the poster-role lookup, so both round trips run together.
  const [posterRoles, shortlistRows] = await Promise.all([
    resolvePosterRoles(jobs),
    jobs.length
      ? prisma.jobApplication.groupBy({ by: ["jobId"], where: { jobId: { in: jobs.map((j) => j.id) }, status: "SHORTLISTED" }, _count: { _all: true } })
      : Promise.resolve([] as { jobId: string; _count: { _all: number } }[]),
  ]);
  const shortlistedByJob = new Map(shortlistRows.map((r) => [r.jobId, r._count._all]));
  // Provider feature guide — real slot counts, offer stages, owner and the demo status list for the poster's own requests.
  const staffing = await staffingSummaries(jobs.filter((j) => j.postedByUserId === userId));
  const counts = statusCounts ? Object.fromEntries(statusCounts.map((r) => [r.status, r._count._all])) : undefined;
  const total  = counts ? (status ? counts[status] ?? 0 : Object.values(counts).reduce((a, b) => a + b, 0)) : undefined;
  return {
    ...(page ? { total, counts, hasMore: page.offset + jobs.length < (total ?? 0) } : {}),
    jobs: jobs.map(({ createdAt, totalHours, _count, postedBy, forParticipant, selectedApplicant, assignedWorker, applications, postedByUserId, responsibleAdminUserId: _owner, ...rest }) => {
      const mutuallyConfirmed = rest.workerConfirmedAt != null;
      const isPoster = postedByUserId === userId;
      const isMyDelivery = rest.selectedApplicantUserId === userId || rest.assignedWorkerUserId === userId;
      return {
        ...rest,
        postedAt:      createdAt,
        totalHours,
        _count,
        postedByName:      postedBy?.name ?? null,
        postedByRoleLabel: posterRoles.get(postedByUserId + "|" + (rest.forParticipantUserId ?? "")),
        // The participant's name is only shown to the worker once both sides have confirmed.
        participantName:   activeRole === "SUPPORT_WORKER" && isMyDelivery && mutuallyConfirmed && !rest.hideParticipantName ? (forParticipant?.name ?? null)
          : isPoster && activeRole !== "SUPPORT_WORKER" ? (forParticipant?.name ?? null) : null,
        // SC-D04 — the poster sees who is delivering.
        deliveredByName:   isPoster ? (assignedWorker?.name ?? selectedApplicant?.name ?? null) : null,
        ownApplicationStatus: applications[0]?.status ?? null,
        shortlistedCount: shortlistedByJob.get(rest.id) ?? 0,
        staffing: isPoster ? staffing.get(rest.id) ?? null : null,
        // Participant workspace (client demo, 5 Nov 2026): one stage label per request for the request-status filter.
        requestStage: isPoster ? participantStage(rest, _count?.applications ?? 0, !!selectedApplicant?.roles.some((r) => r.role === "PROVIDER")) : null,
        // Server-side ownership for Web (replaces hard-coded own flags): POSTER, DELIVERY (selected or assigned), or APPLIED.
        viewerRelation: isPoster ? "POSTER" : isMyDelivery ? "DELIVERY" : "APPLIED",
      };
    }),
  };
}

// ─── Get single job ───────────────────────────────────────────────────────────

// How the viewer relates to a job. Drives both whether they may open it and which
// private fields they get back.
type JobViewerRelation =
  | "ADMIN" | "POSTER" | "PARTICIPANT" | "MANAGER"   // full request context (applications, safety, change requests)
  | "WORKER_PARTY"                                    // applicant / selected / assigned worker or provider
  | "BROWSE";                                         // not involved — open-board visibility only

const WORKER_BOARD_VISIBILITY: Partial<Record<UserRole, string[]>> = {
  SUPPORT_WORKER: ["ALL", "VERIFIED", "WORKERS_ONLY"],
  PROVIDER:       ["ALL", "VERIFIED", "PROVIDERS_ONLY"],
};

async function resolveJobViewerRelation(
  job: {
    id: string; status: JobStatus; visibilityTarget: string | null;
    postedByUserId: string; forParticipantUserId: string | null;
    selectedApplicantUserId: string | null; assignedWorkerUserId: string | null;
    applications: { applicantUserId: string }[];
  },
  userId: string,
  activeRole: UserRole,
): Promise<JobViewerRelation | null> {
  if (activeRole === "ADMIN") return "ADMIN";
  if (job.postedByUserId === userId) return "POSTER";
  if (job.forParticipantUserId === userId) return "PARTICIPANT";

  if (
    job.selectedApplicantUserId === userId ||
    job.assignedWorkerUserId === userId ||
    job.applications.some((a) => a.applicantUserId === userId)
  ) return "WORKER_PARTY";

  // A Provider oversees jobs assigned to its own team workers.
  if (activeRole === "PROVIDER" && job.assignedWorkerUserId) {
    const member = await prisma.user.findFirst({
      where:  { id: job.assignedWorkerUserId, parentUserId: userId },
      select: { id: true },
    });
    if (member) return "WORKER_PARTY";
  }

  if (job.forParticipantUserId) {
    if (activeRole === "COORDINATOR") {
      const managed = await prisma.user.findFirst({
        where:  { id: job.forParticipantUserId, parentUserId: userId },
        select: { id: true },
      });
      const connected = managed ? null : await prisma.coordinatorParticipantConnection.findFirst({
        where:  { coordinatorUserId: userId, participantUserId: job.forParticipantUserId, status: "ACCEPTED", canViewInfo: true },
        select: { id: true, authorityReviewAt: true },
      });
      if (managed || (connected && !authorityLapsed(connected))) return "MANAGER";
    }
    if (activeRole === "PLAN_MANAGER") {
      const conn = await prisma.planManagerConnection.findFirst({
        where:  { planManagerUserId: userId, clientUserId: job.forParticipantUserId, status: "ACCEPTED" },
        select: { id: true },
      });
      if (conn) return "MANAGER";
    }
  }

  // Someone holding a live invitation may read the open request they were invited to, including an invite-only one.
  if (job.status === "OPEN") {
    const invited = await prisma.jobInvite.count({ where: { jobId: job.id, invitedUserId: userId, status: { in: ["PENDING", "ACCEPTED"] } } });
    if (invited > 0) return "BROWSE";
  }

  // Everyone else may only see what the open board shows them (same visibility
  // gate as listJobs / the Live Dashboard).
  if (job.status !== "OPEN") return null;
  const allowed = WORKER_BOARD_VISIBILITY[activeRole];
  if (allowed && job.visibilityTarget !== null && !allowed.includes(job.visibilityTarget)) return null;
  return "BROWSE";
}

async function resolveCoordinatorViewerPermissions(
  job: { postedByUserId: string; forParticipantUserId: string | null },
  userId: string,
): Promise<{ canShortlist: boolean; canMessage: boolean; canConfirmBookings: boolean; canManageReplacements: boolean }> {
  const all = { canShortlist: true, canMessage: true, canConfirmBookings: true, canManageReplacements: true };
  const participantId = job.forParticipantUserId;
  if (!participantId || participantId === userId || job.postedByUserId !== userId) return all;
  const conn = await prisma.coordinatorParticipantConnection.findUnique({
    where:  { coordinatorUserId_participantUserId: { coordinatorUserId: userId, participantUserId: participantId } },
    select: { status: true, authorityReviewAt: true, canShortlist: true, canMessage: true, canConfirmBookings: true, canManageReplacements: true },
  });
  if (!conn) return all;
  const ok = conn.status === "ACCEPTED" && !authorityLapsed(conn);
  return {
    canShortlist: ok && conn.canShortlist, canMessage: ok && conn.canMessage,
    canConfirmBookings: ok && conn.canConfirmBookings, canManageReplacements: ok && conn.canManageReplacements,
  };
}

/**
 * Name of the worker on a confirmed booking. A Provider's booking shows its assigned worker (null until one is set).
 * A Support Worker's own booking has no assignedWorker: the worker who accepted is the booking's worker.
 */
async function bookedWorkerNameOf(
  job: { id: string; status: JobStatus; assignedWorkerUserId: string | null; selectedApplicantUserId: string | null },
  detail: { assignedWorker?: { name: string } | null; selectedApplicant?: { name: string } | null },
): Promise<string | null> {
  if (job.status !== "ASSIGNED") return null;
  if (job.assignedWorkerUserId) return detail.assignedWorker?.name ?? null;
  if (!job.selectedApplicantUserId) return null;
  const booked = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: job.selectedApplicantUserId } },
    select: { applicantRole: true },
  });
  return booked?.applicantRole === "SUPPORT_WORKER" ? detail.selectedApplicant?.name ?? null : null;
}

export async function getJob(jobId: string, userId: string, activeRole: UserRole) {
  const job = await prisma.supportRequest.findUnique({
    where:   { id: jobId },
    include: JOB_DETAIL_INCLUDE,
  });
  requireJob(job, jobId);

  if (job!.status === "DRAFT" && job!.postedByUserId !== userId) {
    throw new NotFoundError("We couldn't find that job. It may have been removed.");
  }

  const relation = await resolveJobViewerRelation(job!, userId, activeRole);
  if (!relation) throw new ForbiddenError("You don't have access to view this job.");

  const participantContact = job!.forParticipantUserId
    ? await prisma.user.findUnique({
        where:  { id: job!.forParticipantUserId },
        select: { phone: true, email: true },
      })
    : null;

  const detail = withContactDetails(job!, userId, participantContact);

  const seesRequestContext = relation === "ADMIN" || relation === "POSTER" || relation === "PARTICIPANT" || relation === "MANAGER";
  const seesSafetyAndHistory = seesRequestContext || relation === "WORKER_PARTY";
  // WORKER_PARTY also covers every applicant — only the selected provider/worker (or the team worker
  // they were assigned) may receive the private care info, never someone who was passed over.
  // A multi-worker Provider request has one confirmed application per worker; each of them is a delivery party.
  const isDeliveryParty = userId === job!.selectedApplicantUserId || userId === job!.assignedWorkerUserId
    || detail.applications.some((a) => a.applicantUserId === userId && offerStage(a) === "CONFIRMED");
  const canSeePrivateCareInfo = seesRequestContext || (relation === "WORKER_PARTY" && isDeliveryParty && detail.workerConfirmedAt !== null && CONTACT_VISIBLE_STATUSES.includes(job!.status));
  // Coordinator posting for a connected participant: tell the UI which actions the participant has granted
  // so prohibited buttons are not offered (the server still enforces every one of them).
  const viewerPermissions = await resolveCoordinatorViewerPermissions(job!, userId);
  // Provider doc PR-LV01 — live control centre numbers for the owner of an open request.
  if (relation === "POSTER") {
    // PR-N01 — an organisation response that the poster opens for the first time notifies its sender once.
    void (async () => {
      const unseen = await prisma.jobApplication.findMany({
        where: { jobId: job!.id, viewedAt: null },
        select: { id: true, applicantUserId: true, applicationData: true },
      });
      if (unseen.length === 0) return;
      await prisma.jobApplication.updateMany({ where: { id: { in: unseen.map((u) => u.id) } }, data: { viewedAt: new Date() } });
      for (const a of unseen) {
        const data = a.applicationData as Record<string, unknown> | null;
        if (!data?.providerResponse) continue;
        void notify.sendPushNotification(
          a.applicantUserId,
          "Your proposal was viewed",
          `The poster has opened your response to "${job!.title}".`,
          { jobId: job!.id },
          "JOB_APPLICATION_VIEWED",
        );
      }
    })().catch((err) => console.error("[getJob] viewedAt update failed:", err));
  }
  const liveStats = relation === "POSTER" && job!.status === "OPEN"
    ? {
        eligibleWorkers: await prisma.workerProfile.count({ where: { user: { status: "ACTIVE", accountType: "SELF" } } }),
        responses: detail.applications.filter((a) => !["WITHDRAWN", "DECLINED"].includes(a.status)).length,
      }
    : null;
  const posterRoles = await resolvePosterRoles([job!]);
  // SW doc Window 18 — profile match summary for the browsing worker, against their own saved profile only.
  const workerSelf = activeRole === "SUPPORT_WORKER"
    ? await prisma.workerProfile.findUnique({ where: { userId }, select: { servicesOffered: true, experienceLevel: true } })
    : null;
  const staffing = relation === "POSTER" || relation === "ADMIN" ? (await staffingSummaries([job!])).get(job!.id) ?? null : null;
  const ownOffer = detail.applications.find((a) => a.applicantUserId === userId);
  // Demo "Call": the poster's number, only when the poster allowed it and has shortlisted or selected this person.
  const sharesPhone = (job!.contactPreferences as Record<string, unknown> | null)?.sharePhone === true;
  const connectedToPoster = isDeliveryParty || ownOffer?.status === "SHORTLISTED" || ownOffer?.status === "SELECTED";
  const posterPhone = sharesPhone && connectedToPoster && userId !== job!.postedByUserId && job!.status !== "CANCELLED"
    ? (await prisma.user.findUnique({ where: { id: job!.postedByUserId }, select: { phone: true } }))?.phone ?? null
    : null;
  // Part C: the final terms the poster sent to this viewer, shown on the accept panel.
  const myOffer = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: userId } }, select: { applicationData: true } });
  const myOfferTerms = (myOffer?.applicationData as { offerTerms?: unknown } | null)?.offerTerms ?? null;
  // Part B: a Provider sees whether it can respond to this request, and why not, instead of a failing click.
  let ndiaEligible: { eligible: boolean; reason: string | null } | null = null;
  if (activeRole === "PROVIDER") {
    const profile = await prisma.providerProfile.findUnique({
      where: { userId }, select: { ndisRegistered: true, registeredSupports: true, registrationExpiryDate: true },
    });
    ndiaEligible = ndiaEligibility(profile, job!);
  }
  return {
    ...detail,
    posterPhone,
    staffing,
    ndiaEligible,
    // The viewer's own response on this job (null if none). Lets the UI show "already applied" instead of Respond.
    viewerResponseStatus: (await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: job!.id, applicantUserId: userId } }, select: { status: true } }))?.status ?? null,
    myOfferTerms,
    // Who is coming on a confirmed booking (label "Confirmed · [name] is coming").
    bookedWorkerName: await bookedWorkerNameOf(job!, detail),
    // Worker side of the Provider offer flow: PENDING (accept now) or CONFIRMED. ACCEPTED only exists on legacy offers.
    myOfferStage: ownOffer && isProviderStaffing(job!) ? (job!.status === "OPEN" ? offerStage(ownOffer) : offerStage(ownOffer) === "CONFIRMED" ? "CONFIRMED" : null) : null,
    // Offer response deadline (timing-band window, capped at the shift start) while an offer is waiting.
    respondBy: (() => {
      if (ownOffer && isProviderStaffing(job!)) {
        const sent = offerData(ownOffer).offerSentAt;
        return job!.status === "OPEN" && offerStage(ownOffer) === "PENDING" && typeof sent === "string"
          ? offerDeadline(new Date(sent), job!.scheduledStartAt).toISOString() : null;
      }
      const d = offerRespondBy(job!, offerStartOf(myOffer));
      return d ? d.toISOString() : null;
    })(),
    matchSummary: workerSelf ? computeMatchSummary(job!, workerSelf) : undefined,
    postedByRoleLabel: posterRoles.get(job!.postedByUserId + "|" + (job!.forParticipantUserId ?? "")),
    viewerPermissions,
    liveStats,
    // Poster-private notes: never shown to the participant, managers or workers.
    internalNote:  relation === "ADMIN" || relation === "POSTER" ? detail.internalNote : null,
    distribution:  relation === "ADMIN" || relation === "POSTER" ? detail.distribution : null,
    caseReference: relation === "ADMIN" || relation === "POSTER" ? detail.caseReference : null,
    safetyFlags:   seesSafetyAndHistory ? detail.safetyFlags : null,
    completionRecord: seesRequestContext || isDeliveryParty ? detail.completionRecord : null,
    // Emergency contact, escalation route and the free-text care notes are released only
    // to the request's owners, or to the worker/provider once both sides have confirmed
    // (same gate as the exact address) — never to someone browsing the open board.
    ...(canSeePrivateCareInfo ? {} : {
      emergencyContactName: null, emergencyContactPhone: null, emergencyContactRelationship: null,
      riskSafetyNotes: null, medicalNotes: null, behaviourNotes: null,
      locationNotes: null,
    }),
    // Applicants only ever see their own application; the full list is for the request's owners.
    applications: (seesRequestContext
      ? detail.applications
      : detail.applications.filter((a) => a.applicantUserId === userId))
      // Shortlist notes and pass-over reasons are for the poster (and admins) only.
      .map((a) => (relation === "POSTER" || relation === "ADMIN" ? a : { ...a, ownerNote: null, decisionReason: null })),
    meetAndGreets:  seesSafetyAndHistory ? detail.meetAndGreets  : [],
    changeRequests: seesSafetyAndHistory ? detail.changeRequests : [],
  };
}

// ─── Cancel ──────────────────────────────────────────────────────────────────

// #65 — attribute a cancellation to the right reliability counter. Only runs
// when the job already had a selected/assigned counterparty (ASSIGNED or
// IN_PROGRESS). Client-side cancels count against the assigned worker/provider
// profile as totalCancelledByClient; worker/provider-initiated cancels count
// on the canceller's own profile as totalCancelledByWorker.
async function attributeCancellation(
  job: { status: JobStatus; selectedApplicantUserId: string | null; assignedWorkerUserId: string | null },
  cancellerUserId: string,
  cancellerRole: UserRole,
): Promise<void> {
  if (!["OFFERED", "ASSIGNED", "IN_PROGRESS"].includes(job.status)) return;
  const workerSide = cancellerRole === "SUPPORT_WORKER" || cancellerRole === "PROVIDER";
  const field = workerSide ? "totalCancelledByWorker" : "totalCancelledByClient";
  const targetUserId = workerSide
    ? cancellerUserId
    : (job.assignedWorkerUserId ?? job.selectedApplicantUserId);
  if (!targetUserId) return;
  await Promise.all([
    (prisma as any).workerProfile.updateMany({ where: { userId: targetUserId }, data: { [field]: { increment: 1 } } }),
    (prisma as any).providerProfile.updateMany({ where: { userId: targetUserId }, data: { [field]: { increment: 1 } } }),
  ]);
}

export async function cancelJob(
  jobId: string,
  userId: string,
  activeRole: UserRole,
  input: CancelJobInput,
) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  const isPoster = job!.postedByUserId === userId;
  // Provider doc §23 "Worker cancels" — the confirmed worker/provider can cancel too, which
  // hands the poster the replacement workflow. Before confirming they use Decline instead.
  const isConfirmedWorker =
    !isPoster &&
    (job!.selectedApplicantUserId === userId || job!.assignedWorkerUserId === userId) &&
    job!.status === "ASSIGNED" && !!job!.workerConfirmedAt;
  if (!isPoster && !isConfirmedWorker) throw new ForbiddenError("Only the poster or the confirmed worker can cancel");
  // A booked Provider cancelling its OWN job reopens it for the poster (free of charge). A Provider cancelling a job it
  // picked up from someone else's post (shiftboard) cancels it, and the original poster chooses the next step.
  if (isConfirmedWorker && activeRole === "PROVIDER" && job!.selectedApplicantUserId === userId && !isProviderStaffing(job!) && job!.postedByUserId === userId) {
    return providerCancelAndReopen(job!, userId, input.reason);
  }
  // Booking flow spec, Flow 6: a worker cancelling a Provider shift reopens only that vacancy. The job stays open,
  // the Provider is told, and it assigns internally or posts externally. The rest of the job is not recreated.
  if (isConfirmedWorker && isProviderStaffing(job!)) {
    await prisma.$transaction([
      prisma.jobApplication.update({ where: { jobId_applicantUserId: { jobId, applicantUserId: userId } }, data: { status: "WITHDRAWN" } }),
      prisma.internalShiftOffer.updateMany({ where: { jobId, memberUserId: userId, status: "CONFIRMED" }, data: { status: "CANCELLED", respondedAt: new Date() } }),
      prisma.supportRequest.update({
        where: { id: jobId },
        data: { status: "OPEN", workerConfirmedAt: null, selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null },
      }),
    ]);
    void notify.sendPushNotification(
      job!.postedByUserId,
      "A booked worker cancelled",
      `A worker cancelled "${job!.title}". That vacancy is open again: assign someone internally or post externally.`,
      { jobId },
      "JOB_CANCELLED",
    );
    return { cancelled: null, reopened: true };
  }
  if (["COMPLETED","CONFIRMED","CANCELLED"].includes(job!.status)) {
    throw new BadRequestError("This job can no longer be cancelled — it's already finished or was cancelled before.");
  }
  // Applications to close: everyone on a poster cancel; only the cancelling worker's own
  // application on a worker cancel, so the other applicants stay as the backup pool.
  const appScope = isConfirmedWorker
    ? { jobId, applicantUserId: userId }
    : { jobId };
  const appStatus = isConfirmedWorker ? ("WITHDRAWN" as const) : ("DECLINED" as const);
  const posterId = job!.postedByUserId;

  // Read before the update below closes these applications.
  const waiting = isPoster
    ? await prisma.jobApplication.findMany({ where: { jobId, status: { in: ["INTERESTED", "SHORTLISTED", "SELECTED"] } }, select: { applicantUserId: true } })
    : [];
  const notifyWaiting = () => {
    for (const w of waiting) {
      void notify.sendPushNotification(
        w.applicantUserId,
        "Request cancelled",
        `"${job!.title}" was cancelled by the person who posted it. Your response is closed.`,
        { jobId },
        "JOB_CANCELLED",
      );
    }
  };

  // #65 — reliability attribution (before status flips)
  await attributeCancellation(job!, userId, activeRole);

  const hoursToStart =
    (new Date(job!.scheduledStartAt).getTime() - Date.now()) / (1000 * 60 * 60);
  // Booking flow spec: no automatic replacement post. The poster chooses the next step (repost, or pick a
  // previously rejected applicant who is still available) from the cancellation notice.

  await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: jobId },
      data: {
        status:               "CANCELLED",
        cancelledAt:          new Date(),
        cancelledByUserId:    userId,
        cancelledByRole:      activeRole,
        cancelReason:         input.reason ?? null,
        cancelReasonCategory: input.reasonCategory ?? null,
        notifyReplacements:   input.notifyReplacements ?? false,
      },
    }),
    prisma.jobApplication.updateMany({
      where: appScope,
      data:  { status: appStatus },
    }),
  ]);
  notifyWaiting();

  if (isConfirmedWorker) {
    void notify.sendPushNotification(
      posterId,
      "Booking cancelled — choose next step",
      `The booking for "${job!.title}" was cancelled. Repost the job, or pick a previously rejected applicant who is still available.`,
      { jobId },
      "JOB_CANCELLED",
    );
  }

  // SW doc Window 35 "Notify suitable replacement workers: Yes" — the
  // job wasn't already auto-promoted (that only happens inside 4 hours of
  // start), so open a fresh replacement request tiered by the time actually
  // left until start (not the original job's tier — cancelling late shrinks
  // the window) and alert any saved search that matches it, reusing the same
  // clone shape the near-start auto-promotion path above already relies on.
  let replacement = null;
  if (input.notifyReplacements) {
    replacement = await prisma.supportRequest.create({
      data: cloneJobForReplacement(job!, { titlePrefix: "[REPLACEMENT] ", urgency: urgencyFromHoursToStart(hoursToStart), promotedFromCancellation: true }),
    });
    void notifyMatchingSavedSearches({
      id:          replacement.id,
      title:       replacement.title,
      suburb:      replacement.suburb,
      state:       replacement.state,
      category:    replacement.category,
      urgency:     replacement.urgency,
      shiftType:   replacement.shiftType,
      fundingType: replacement.fundingType,
      isRecurring: replacement.isRecurring,
    });
    void reinvitePreviousApplicants(jobId, replacement.id, posterId, isConfirmedWorker ? userId : undefined).catch((err) =>
      console.error("[replacement] re-invite previous applicants failed:", err),
    );
  }

  return { cancelled: await prisma.supportRequest.findUnique({ where: { id: jobId } }), promoted: replacement };
}

// ─── Decline a confirmed selection (SW doc Window 30 "Decline") ───────────────
// The worker was selected but hasn't accepted yet — unlike withdrawApplication
// (blocked once SELECTED), this exists specifically to let the selected worker
// back out at the confirmation step, reopening the job for the poster.

export async function declineAssignment(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId) {
    throw new ForbiddenError("Only the selected worker/provider can decline this assignment");
  }
  if (job!.status !== "OFFERED") {
    throw new BadRequestError("This assignment can no longer be declined.");
  }

  const app = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId, applicantUserId: userId } },
  });

  const updated = await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: jobId },
      data:  { status: "OPEN", selectedApplicantUserId: null, selectedAt: null },
      select: JOB_WRITE_SELECT,
    }),
    ...(app ? [prisma.jobApplication.update({ where: { id: app.id }, data: { status: "DECLINED" as const } })] : []),
  ]);

  void notify.sendPushNotification(
    job!.postedByUserId,
    "Worker declined the confirmed support",
    `The selected worker/provider declined "${job!.title}" — it's open again.`,
    { jobId },
    "JOB_ASSIGNMENT_DECLINED",
  );

  return updated[0];
}

// Time windows — Last Minute 0-2hr, Urgent 2-6hr, Short Notice 6-48hr, Routine 48hr+. Used to tier a replacement post by how
// much time is actually left until start, instead of a hardcoded tier.
const TIER_LABEL: Record<JobUrgency, string> = {
  LAST_MINUTE: "Last Minute", URGENT: "Urgent", SHORT_NOTICE: "Short Notice", ROUTINE: "Routine",
};

function urgencyFromHoursToStart(hoursToStart: number): JobUrgency {
  if (hoursToStart <= 2)  return "LAST_MINUTE";
  if (hoursToStart <= 6)  return "URGENT";
  if (hoursToStart <= 48) return "SHORT_NOTICE";
  return "ROUTINE";
}

// Shared clone shape — used by cancelJob's automatic replacement promotion above
// and by createReplacementRequest's manual "Find Replacement" flow below, so
// the two paths can't diverge on which fields carry over from the original job.
function cloneJobForReplacement(
  job: {
    postedByUserId: string; forParticipantUserId: string; title: string; description: string;
    category: JobCategory; subcategory: string | null; suburb: string; state: string; postcode: string | null;
    serviceDeliveryMode: string | null; scheduledStartAt: Date; scheduledEndAt: Date; totalHours: unknown;
    fundingType: FundingType | null; budgetType: string | null; budgetPerHour: unknown; totalBudget: unknown;
    visibilityTarget: string | null; workerPreferences: unknown;
    addressLine: string | null; locationNotes: string | null; lat: unknown; lng: unknown;
    emergencyContactName: string | null; emergencyContactPhone: string | null;
    emergencyContactRelationship: string | null; riskSafetyNotes: string | null;
  },
  overrides: {
    titlePrefix?: string; urgency: JobUrgency; promotedFromCancellation?: boolean;
    scheduledStartAt?: Date; scheduledEndAt?: Date; totalHours?: number; status?: JobStatus;
  },
) {
  return {
    postedByUserId:           job.postedByUserId,
    forParticipantUserId:     job.forParticipantUserId,
    title:                    `${overrides.titlePrefix ?? ""}${job.title}`,
    description:              job.description,
    category:                 job.category,
    subcategory:              job.subcategory,
    urgency:                  overrides.urgency,
    status:                   overrides.status ?? ("OPEN" as const),
    suburb:                   job.suburb,
    state:                    job.state,
    postcode:                 job.postcode,
    // Private care details carry over so a repeated/replacement request is safe to confirm.
    addressLine:              job.addressLine,
    locationNotes:            job.locationNotes,
    lat:                      (job.lat as number | null) ?? undefined,
    lng:                      (job.lng as number | null) ?? undefined,
    emergencyContactName:     job.emergencyContactName,
    emergencyContactPhone:    job.emergencyContactPhone,
    emergencyContactRelationship: job.emergencyContactRelationship,
    riskSafetyNotes:          job.riskSafetyNotes,
    serviceDeliveryMode:      job.serviceDeliveryMode,
    scheduledStartAt:         overrides.scheduledStartAt ?? job.scheduledStartAt,
    scheduledEndAt:           overrides.scheduledEndAt ?? job.scheduledEndAt,
    totalHours:               overrides.totalHours ?? (job.totalHours as number | undefined) ?? undefined,
    isRecurring:              false,
    fundingType:              job.fundingType ?? undefined,
    budgetType:               job.budgetType ?? undefined,
    budgetPerHour:            (job.budgetPerHour as number | undefined) ?? undefined,
    totalBudget:              (job.totalBudget as number | undefined) ?? undefined,
    visibilityTarget:         job.visibilityTarget?.replace(/^PAUSED:/, "") ?? undefined,
    workerPreferences:        job.workerPreferences ?? undefined,
    promotedFromCancellation: overrides.promotedFromCancellation ?? false,
  };
}

// SW doc §11/X04 — a replacement request should also reach people who already
// showed interest in the original job, not just fresh saved-search matches.
// Free re-invite (amountAud: null) regardless of poster role — this is a
// system-generated follow-up on an existing application, not a new deliberate
// paid Direct Connect action.
async function reinvitePreviousApplicants(originalJobId: string, newJobId: string, posterId: string, excludeUserId?: string) {
  const priorApplicants = await prisma.jobApplication.findMany({
    where:    { jobId: originalJobId, ...(excludeUserId ? { applicantUserId: { not: excludeUserId } } : {}) },
    select:   { applicantUserId: true },
    distinct: ["applicantUserId"],
  });

  const replacement = await prisma.supportRequest.findUnique({ where: { id: newJobId }, select: { forParticipantUserId: true } });
  const blocked = await listDoNotInviteIds(posterId, replacement?.forParticipantUserId ?? null);

  for (const { applicantUserId } of priorApplicants) {
    if (blocked.has(applicantUserId)) continue;
    try {
      const invite = await prisma.jobInvite.create({
        data: {
          jobId:           newJobId,
          invitedByUserId: posterId,
          invitedUserId:   applicantUserId,
          message:         "You previously applied to a request that needed a replacement — you're invited to this one.",
          amountAud:       null,
        },
      });
      void notify.sendPushNotification(
        applicantUserId,
        "Invited to a replacement request",
        "A request you previously applied to needs a replacement — you've been invited.",
        { jobInviteId: invite.id },
        "JOB_INVITE_RECEIVED",
      );
    } catch {
      // Already invited to this replacement (unique constraint) — not fatal, skip.
    }
  }
}

// ─── Manual replacement (outside the automatic 4-hour promotion window) ───────
// SC-04-05 — poster of a cancelled job can manually create a replacement
// request, reusing the original details or changing time/requirements/rate.

export async function createReplacementRequest(
  jobId: string,
  userId: string,
  activeRole: UserRole,
  input: CreateReplacementInput,
  actorUserId?: string,
) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== userId) throw new ForbiddenError("Only the poster can create a replacement request");
  await assertCoordinatorJobPermission(job!, userId, "canManageReplacements");
  if (job!.status !== "CANCELLED") throw new BadRequestError("Only a cancelled job can be replaced");

  // A live replacement uses one action like any other published request;
  // a draft replacement is free until it is published.
  const shiftPassToConsume = input.asDraft ? false : await assertPostingAllowance(userId, activeRole, job!.visibilityTarget);

  const data = cloneJobForReplacement(job!, {
    urgency: input.urgency ?? job!.urgency,
    scheduledStartAt: input.scheduledStartAt ? new Date(input.scheduledStartAt) : undefined,
    scheduledEndAt: input.scheduledEndAt ? new Date(input.scheduledEndAt) : undefined,
    totalHours: input.totalHours,
    ...(input.asDraft ? { status: "DRAFT" as const } : {}),
  });
  if (input.budgetPerHour !== undefined) data.budgetPerHour = input.budgetPerHour;
  if (!input.asDraft) assertPriceSet(job!.budgetType, data.budgetPerHour, job!.totalBudget);

  const created = await prisma.supportRequest.create({ data: { ...data, createdByActorUserId: actorUserId ?? null } });
  if (!input.asDraft) await chargePostingAction(userId, activeRole, created.id, shiftPassToConsume, job!.visibilityTarget);

  void notifyMatchingSavedSearches({
    id:          created.id,
    title:       created.title,
    suburb:      created.suburb,
    state:       created.state,
    category:    created.category,
    urgency:     created.urgency,
    shiftType:   created.shiftType,
    fundingType: created.fundingType,
    isRecurring: created.isRecurring,
  });
  void reinvitePreviousApplicants(jobId, created.id, userId).catch((err) =>
    console.error("[replacement] re-invite previous applicants failed:", err),
  );

  return created;
}

// ─── Live-request controls (SC-O14 / SC-L12 / SC-M02) ─────────────────────────
// Pause hides an OPEN request from the boards and stops new connections without
// closing it. The previous visibility is kept inside the same column
// ("PAUSED:<previous>") so Resume restores it exactly and no schema change is needed.

const PAUSED_PREFIX = "PAUSED:";

async function loadOwnedOpenJob(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== userId) throw new ForbiddenError("Only the poster can manage this request");
  if (job!.status !== "OPEN") throw new BadRequestError("Only an open request can be managed this way");
  return job!;
}

export async function pauseJob(jobId: string, userId: string) {
  const job = await loadOwnedOpenJob(jobId, userId);
  if (job.visibilityTarget?.startsWith(PAUSED_PREFIX)) throw new BadRequestError("This request is already paused");
  return prisma.supportRequest.update({
    where: { id: jobId },
    data:  { visibilityTarget: `${PAUSED_PREFIX}${job.visibilityTarget ?? "ALL"}` },
    select: JOB_WRITE_SELECT,
  });
}

export async function resumeJob(jobId: string, userId: string) {
  const job = await loadOwnedOpenJob(jobId, userId);
  if (!job.visibilityTarget?.startsWith(PAUSED_PREFIX)) throw new BadRequestError("This request isn't paused");
  return prisma.supportRequest.update({
    where: { id: jobId },
    data:  { visibilityTarget: job.visibilityTarget.slice(PAUSED_PREFIX.length) || "ALL" },
    select: JOB_WRITE_SELECT,
  });
}

// Extend the response window — moves the application deadline later.
export async function extendJob(jobId: string, userId: string, input: ExtendJobInput) {
  const job = await loadOwnedOpenJob(jobId, userId);
  const base = job.applicationDeadlineAt && job.applicationDeadlineAt > new Date() ? job.applicationDeadlineAt : new Date();
  return prisma.supportRequest.update({
    where: { id: jobId },
    data:  { applicationDeadlineAt: new Date(base.getTime() + input.hours * 3_600_000) },
    select: JOB_WRITE_SELECT,
  });
}

// Rebroadcast — re-notify matching saved searches about a still-open request.
export async function rebroadcastJob(jobId: string, userId: string) {
  const job = await loadOwnedOpenJob(jobId, userId);
  if (job.visibilityTarget?.startsWith(PAUSED_PREFIX)) throw new BadRequestError("Resume this request before rebroadcasting it");
  void notifyMatchingSavedSearches(job).catch((err) => console.error("[rebroadcast] notify failed:", err));
  return { ok: true };
}

// ─── Repeat previous request (participant portfolio "repeat" action) ──────────
// Any past job the caller posted can be duplicated into a new DRAFT, ready for
// them to review/adjust and publish — unlike createReplacementRequest above,
// this isn't limited to cancelled jobs.

export async function duplicateJob(jobId: string, userId: string, actorUserId?: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== userId) throw new ForbiddenError("Only the original poster can repeat this request");

  // Book again / Repost (client guides, 18 Nov 2026): the copy is a draft for review. The private address is cleared,
  // and the dates and posting authority must be reviewed again before it can be published.
  const data = cloneJobForReplacement(job!, { urgency: job!.urgency, status: "DRAFT" });
  const prevPrefs = (job!.responsePreferences && typeof job!.responsePreferences === "object" && !Array.isArray(job!.responsePreferences)) ? { ...(job!.responsePreferences as Record<string, unknown>) } : {};
  const { scheduledPublishAtMs: _sp, scheduledPublishRole: _sr, ...keptPrefs } = prevPrefs;
  return prisma.supportRequest.create({
    data: {
      ...data,
      createdByActorUserId: actorUserId ?? null, // M1: the human who made the copy (null if unknown)
      addressLine: null,
      responsePreferences: { ...keptPrefs, repostReview: { dates: true, authority: true, address: true, copiedFrom: job!.id } } as Prisma.InputJsonValue,
    },
  });
}

type RepostReview = { dates?: boolean; authority?: boolean; address?: boolean; copiedFrom?: string };
function repostReviewOf(prefs: unknown): RepostReview | null {
  const p = prefs && typeof prefs === "object" && !Array.isArray(prefs) ? (prefs as Record<string, unknown>) : null;
  const r = p?.repostReview;
  return r && typeof r === "object" ? (r as RepostReview) : null;
}

// SC-PT05 "Repeat support" — change date/time, service/tasks, requirements,
// funding/rate or convert-to-recurring on a still-DRAFT (not yet published)
// duplicated job, before the poster publishes it.

// "Remove draft": only the poster, only while it has never been published to anyone.
export async function deleteDraftJob(jobId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({
    where:  { id: jobId },
    select: { postedByUserId: true, status: true, _count: { select: { applications: true, featuredShiftPurchases: true } } },
  });
  if (!job) throw new NotFoundError("We couldn't find that job. It may have been removed.");
  if (job.postedByUserId !== posterId) throw new ForbiddenError("Only the original poster can remove this draft");
  if (job.status !== "DRAFT" || job._count.applications > 0 || job._count.featuredShiftPurchases > 0) {
    throw new BadRequestError("Only an unpublished draft with no responses or purchases can be removed. Cancel the request instead.");
  }
  // Status is repeated in the filter so a draft published at the same moment is never deleted.
  const { count } = await prisma.supportRequest.deleteMany({ where: { id: jobId, status: "DRAFT" } });
  if (count === 0) throw new BadRequestError("This draft has just been published and can no longer be removed.");
}

// "Activity" timeline on a request, built from what is already recorded. Poster or authorised manager only.
export async function getJobActivity(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({
    where:  { id: jobId },
    select: {
      postedByUserId: true, forParticipantUserId: true,
      createdAt: true, selectedAt: true, workerConfirmedAt: true, startedAt: true,
      completedAt: true, confirmedAt: true, cancelledAt: true, closedAt: true,
      selectedApplicant: { select: { name: true } },
      applications: { select: { createdAt: true, applicant: { select: { name: true } } } },
      jobInvites:   { select: { createdAt: true, invitedUser: { select: { name: true } } } },
    },
  });
  if (!job) throw new NotFoundError("We couldn't find that job. It may have been removed.");
  // The poster and the participant see it; anyone else needs a coordinator connection that allows viewing.
  if (job.postedByUserId !== userId && job.forParticipantUserId !== userId) {
    await assertCoordinatorPermission(userId, job.forParticipantUserId, "canViewInfo");
  }

  const events: { type: string; at: Date; name: string | null; category?: string }[] = [];
  const add = (type: string, at: Date | null, name: string | null = null) => {
    if (at) events.push({ type, at, name });
  };
  add("CREATED", job.createdAt);
  // Part D: each worker assignment or swap on the booking (stored on the booked response).
  const booked = await prisma.jobApplication.findFirst({ where: { jobId, status: "SELECTED" }, select: { applicationData: true } });
  for (const c of ((booked?.applicationData as { workerChanges?: { at: string; toName: string | null; fromName: string | null }[] } | null)?.workerChanges ?? [])) {
    add(c.fromName ? "WORKER_CHANGED" : "WORKER_ASSIGNED", new Date(c.at), c.toName);
  }
  for (const invite of job.jobInvites) add("INVITED", invite.createdAt, invite.invitedUser.name);
  for (const application of job.applications) add("RESPONSE_RECEIVED", application.createdAt, application.applicant.name);
  // A poster's pick books at once (no offer step), so only an external Provider offer gets an "Offer sent" entry.
  const pickedByPoster = typeof (booked?.applicationData as { pickedAt?: unknown } | null)?.pickedAt === "string";
  if (!pickedByPoster) add("OFFER_SENT", job.selectedAt, job.selectedApplicant?.name ?? null);
  add("CONFIRMED", job.workerConfirmedAt, job.selectedApplicant?.name ?? null);
  add("STARTED", job.startedAt);
  add("COMPLETED", job.completedAt);
  add("COMPLETION_CONFIRMED", job.confirmedAt);
  add("CANCELLED", job.cancelledAt);
  add("CLOSED", job.closedAt);
  // Concerns: category and timestamp only. The private message body is never returned in activity.
  const concerns = await prisma.jobMessage.findMany({
    where:   { jobId, concernCategory: { not: null } },
    select:  { createdAt: true, concernCategory: true },
    orderBy: { createdAt: "asc" },
  });
  for (const c of concerns) events.push({ type: "CONCERN_RAISED", at: c.createdAt, name: null, category: String(c.concernCategory) });
  return events.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export async function updateDraftJob(
  jobId: string,
  posterId: string,
  input: UpdateDraftJobInput,
) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the original poster can edit this request");
  const editableOpen = job!.status === "OPEN" && !job!.selectedApplicantUserId;
  if (job!.status !== "DRAFT" && !editableOpen) {
    throw new BadRequestError("Only a draft request, or an open request nobody has been selected for yet, can be edited");
  }
  if (editableOpen && input.scheduledStartAt) {
    // The request keeps its timing type: a new start must still fit that type's window.
    assertStartMatchesTier(job!.urgency, new Date(input.scheduledStartAt), false);
  }

  const {
    scheduledStartAt, scheduledEndAt, recurrencePattern, applicationDeadlineAt,
    selectedTasks, workerPreferences, safetyFlags, distribution, responsePreferences, urgency, contactPreferences, ...rest
  } = input;
  const json = (v: unknown) => v as Prisma.InputJsonValue;
  // A Book again copy stays blocked until its dates are edited; editing them clears that review item.
  const review = repostReviewOf(job!.responsePreferences);
  let nextPrefs: Record<string, unknown> | undefined = responsePreferences ? { ...(responsePreferences as Record<string, unknown>) } : undefined;
  if (review && scheduledStartAt) {
    const base = nextPrefs ?? { ...(job!.responsePreferences as Record<string, unknown>) };
    nextPrefs = { ...base, repostReview: { ...review, dates: false } };
  } else if (review && nextPrefs) {
    nextPrefs = { ...nextPrefs, repostReview: review };
  }
  return prisma.supportRequest.update({
    where: { id: jobId },
    data: {
      ...rest,
      // An open request keeps its timing type; only a draft's band follows its edited start.
      ...(urgency && job!.status === "DRAFT" ? { urgency } : {}),
      ...(scheduledStartAt ? { scheduledStartAt: new Date(scheduledStartAt) } : {}),
      ...(scheduledEndAt ? { scheduledEndAt: new Date(scheduledEndAt) } : {}),
      ...(applicationDeadlineAt ? { applicationDeadlineAt: new Date(applicationDeadlineAt) } : {}),
      ...(recurrencePattern ? { recurrencePattern: json(recurrencePattern) } : {}),
      ...(selectedTasks ? { selectedTasks: json(selectedTasks) } : {}),
      ...(contactPreferences ? { contactPreferences: json(contactPreferences) } : {}),
      ...(workerPreferences ? { workerPreferences: json(workerPreferences) } : {}),
      ...(safetyFlags ? { safetyFlags: json(safetyFlags) } : {}),
      ...(distribution ? { distribution: json(distribution) } : {}),
      ...(nextPrefs ? { responsePreferences: json(nextPrefs) } : {}),
    },
  });
}

// ─── Apply (structured proposal) ─────────────────────────────────────────────

export async function applyToJob(
  jobId: string,
  applicantId: string,
  activeRole: UserRole,
  input: ApplyJobInput,
) {
  if (activeRole !== "SUPPORT_WORKER" && activeRole !== "PROVIDER") {
    throw new ForbiddenError("Only workers and providers can apply to jobs");
  }

  // Part A: the Respond click is the acknowledgement, so the server records it (no client tick required).
  const arrival = input.applicationData?.earliestArrivalAt;
  if (arrival !== undefined && arrival !== null && arrival !== "") {
    if (typeof arrival !== "string" || !(new Date(arrival).getTime() > Date.now())) {
      throw new BadRequestError("Earliest feasible arrival must be a future date and time.");
    }
  }

  const access = await canAccessMarketplace(applicantId, activeRole);
  if (!access.canApply) {
    throw new ForbiddenError(
      `Complete your profile before applying: ${access.missing.join("; ")}`,
    );
  }
  if (activeRole === "SUPPORT_WORKER") await assertWorkerChecksReady(applicantId, jobId);
  if (activeRole === "PROVIDER") await assertProviderVerified(applicantId);

  // Booking flow v3 Part B: NDIA-managed / mixed / to-discuss work needs a self-declared registration for the support.
  if (activeRole === "PROVIDER") {
    const target = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { fundingType: true, category: true, scheduledEndAt: true } });
    if (target) await assertNdiaEligible(applicantId, target);
  }

  // Subscription gate (#51/#52) — workers need an active plan row; a Provider with none uses the introductory actions,
  // the same free-tier rule as posting.
  if (activeRole !== "PROVIDER" && !(await subscriptionGated(applicantId, activeRole))) {
    throw new ApiError(
      403,
      "SUBSCRIPTION_REQUIRED",
      "An active subscription is required to apply for jobs. Choose a plan on the Subscription page to continue.",
    );
  }

  // Pricing V2 §2/§3 — Support Workers and Providers each get 10 once-only
  // introductory actions (no expiry). After that, a paid plan or a Shift Pass is
  // needed for the NEXT chargeable action only. §3.1/§3.3: responding to a direct
  // invitation or enquiry is not a chargeable action, so an invited applicant never
  // consumes an allowance slot or a Shift Pass.
  const invitedToJob = (await prisma.jobInvite.count({
    where: { jobId, invitedUserId: applicantId, status: { in: ["PENDING", "ACCEPTED"] } },
  })) > 0;

  let shiftPassToConsume = false;
  const applicantPlanKey = await getActiveBasePlanKey(applicantId, activeRole);
  // Connecting again to the same request after withdrawing does not use another introductory action —
  // the first Connect to it was already counted.
  const priorConnect = (await prisma.jobApplication.count({ where: { jobId, applicantUserId: applicantId } })) > 0;
  const freeTier = activeRole === "PROVIDER" ? (!applicantPlanKey || applicantPlanKey.endsWith("_FREE")) : !!applicantPlanKey?.endsWith("_FREE");
  if (responsesUseFreeActions() && !invitedToJob && !priorConnect && freeTier) {
    const introUsed = await introductoryActionsUsed(applicantId, activeRole);
    if (introUsed >= INTRODUCTORY_ACTION_LIMIT) {
      if (!(await hasUnconsumedShiftPass(applicantId, activeRole))) {
        throw new ApiError(
          403,
          "SUBSCRIPTION_LIMIT",
          activeRole === "PROVIDER"
            ? "You've used your 10 introductory Provider actions. Choose a subscription or buy a Shift Pass to respond to more opportunities."
            : "You've used your 10 introductory Connect actions. Choose Shiftify Basic or buy a Shift Pass to Connect to more shifts.",
        );
      }
      shiftPassToConsume = true;
    }
  }

  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.status !== "OPEN") throw new BadRequestError("Job is no longer accepting applications");
  if (
    (!job!.isRecurring && job!.scheduledEndAt < new Date()) ||
    (job!.applicationDeadlineAt && job!.applicationDeadlineAt < new Date())
  ) {
    throw new BadRequestError("This request has already finished or its response window has closed.");
  }
  if (job!.visibilityTarget?.startsWith(PAUSED_PREFIX)) {
    throw new BadRequestError("This request is paused and isn't accepting new connections right now");
  }
  if (job!.visibilityTarget === INTERNAL_ONLY) {
    throw new ForbiddenError("This request is only open to the organisation's own team right now.");
  }
  // Plan Manager referrals posted to the preferred network or invited professionals only.
  if ((job!.workerPreferences as { reach?: unknown } | null)?.reach && !invitedToJob) {
    throw new ForbiddenError("This referral is only open to invited professionals.");
  }

  // Max applicants cap (spec: allow poster to limit)
  if (job!.maxApplicants) {
    const count = await prisma.jobApplication.count({
      where: { jobId, status: { not: "WITHDRAWN" } },
    });
    if (count >= job!.maxApplicants) {
      throw new BadRequestError("This request is no longer accepting applications");
    }
  }

  // Incomplete worker profile cap: max 1 active application
  if (activeRole === "SUPPORT_WORKER") {
    const wp = await prisma.workerProfile.findUnique({ where: { userId: applicantId } });
    const profileComplete =
      !!wp?.rightToWork &&
      Array.isArray(wp?.servicesOffered) && (wp.servicesOffered as string[]).length > 0 &&
      !!wp?.experienceLevel;

    if (!profileComplete) {
      const existingApps = await prisma.jobApplication.count({
        where: { applicantUserId: applicantId, status: { not: "WITHDRAWN" } },
      });
      if (existingApps >= 1) {
        throw new ForbiddenError(
          "Finish setting up your worker profile (your rights-to-work check and the services you offer) before applying to more than one job.",
        );
      }
    }
  }

  const existing = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId, applicantUserId: applicantId } },
  });
  // A response stays open until the poster rejects it (DECLINED) or the applicant withdraws; then they may respond again.
  if (existing && existing.status !== "WITHDRAWN" && existing.status !== "DECLINED") {
    throw new ConflictError("You have already applied to this job");
  }

  const score = await computeApplicationScore(
    applicantId,
    activeRole,
    input.proposedRate ?? null,
    job!.budgetPerHour != null ? Number(job!.budgetPerHour) : null,
  );

  // Part A: the Provider nominated-workers block is removed from Respond. Any nominee field sent is ignored;
  // the Provider assigns a worker after the offer is accepted (Part D).
  const applicationData: Record<string, unknown> = { ...(input.applicationData ?? {}) };
  if (activeRole === "PROVIDER") {
    delete applicationData.nominatedWorkerUserIds;
    delete applicationData.nominatedWorkers;
  }
  // Part A: "Respond with details" validation. Proposed times must fall on the request date (unless recurring),
  // end after start, and are given as a pair.
  const hasDetails = input.note !== undefined || input.proposedRate !== undefined
    || input.proposedStartAt !== undefined || input.proposedEndAt !== undefined;
  const responseType = hasDetails ? "WITH_DETAILS" : "POSTED_TERMS";
  let availability: "FULL" | "PARTIAL" = "FULL";
  if (input.proposedStartAt !== undefined || input.proposedEndAt !== undefined) {
    if (input.proposedStartAt === undefined || input.proposedEndAt === undefined) {
      throw new BadRequestError("Give both a start and an end time for your proposed hours.");
    }
    const pStart = new Date(input.proposedStartAt);
    const pEnd   = new Date(input.proposedEndAt);
    if (!(pEnd.getTime() > pStart.getTime())) throw new BadRequestError("The proposed end time must be after the start time.");
    if (!job!.isRecurring) {
      const dayOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
      if (dayOf(pStart) !== dayOf(job!.scheduledStartAt) || dayOf(pEnd) !== dayOf(job!.scheduledStartAt)) {
        throw new BadRequestError("Proposed hours must fall on the day of the request.");
      }
    }
    // A Support Worker whose hours don't cover the whole posted window is a partial response. Providers always cover it.
    if (activeRole === "SUPPORT_WORKER" && (pStart > job!.scheduledStartAt || pEnd < job!.scheduledEndAt)) availability = "PARTIAL";
    applicationData.proposedStartAt = pStart.toISOString();
    applicationData.proposedEndAt   = pEnd.toISOString();
  }
  delete applicationData.counterReason;
  if (input.proposedRate !== undefined && input.counterReason) applicationData.counterReason = input.counterReason;
  applicationData.connectAcknowledgement = true;
  applicationData.responseType = responseType;
  applicationData.availability = availability;

  const applicationPayload = {
    status:           "INTERESTED" as const,
    note:             input.note ?? null,
    availabilityType: input.availabilityType ?? null,
    rateResponse:     input.rateResponse ?? null,
    proposedRate:     input.proposedRate ?? null,
    introduction:     input.introduction ?? null,
    applicationData:  applicationData as Prisma.InputJsonValue,
    score,
  };

  const isNewConnect = !existing || existing.status === "WITHDRAWN";

  const app = existing
    ? await prisma.jobApplication.update({
        where: { id: existing.id },
        data:  applicationPayload,
      })
    : await prisma.jobApplication.create({
        data: {
          jobId,
          applicantUserId: applicantId,
          applicantRole:   activeRole,
          ...applicationPayload,
        },
      });

  if (responsesUseFreeActions() && isNewConnect && !priorConnect && !invitedToJob && applicantPlanKey?.endsWith("_FREE")) {
    if (shiftPassToConsume) {
      await consumeShiftPass(applicantId, activeRole, jobId);
    } else {
      await incrementIntroductoryActions(applicantId, activeRole);
    }
  }

  // Name the applicant and their role, like "Bob Worker (Support Worker) applied to ...".
  const applicant = await prisma.user.findUnique({ where: { id: applicantId }, select: { name: true } });
  const applicantLabel = `${applicant?.name ?? "A new applicant"} (${ROLE_LABELS[activeRole] ?? activeRole})`;
  void notify.sendPushNotification(
    job!.postedByUserId,
    "New application received",
    `${applicantLabel} applied to "${job!.title}"`,
    { jobId, applicationId: app.id },
    "JOB_APPLICATION_RECEIVED",
  );

  return app;
}

// ─── List applications ────────────────────────────────────────────────────────

export type ListApplicationsQuery = {
  page?: number; pageSize?: number; role?: "SUPPORT_WORKER" | "PROVIDER"; availability?: "FULL" | "PARTIAL";
  sort?: "best" | "rating" | "rate" | "newest";
};

/** Part G: best-match points on top of today's score. Only ranking and the single "Best match" badge use these. */
const BEST_MATCH_POINTS = { service: 10, coverage: 5, funding: 10, fullAvailability: 5, verifiedRegistration: 5 } as const;

export async function listApplications(jobId: string, userId: string, query: ListApplicationsQuery = {}) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  // The participant a referral/coordinator request was posted for may also see its responses.
  if (job!.postedByUserId !== userId && job!.forParticipantUserId !== userId) throw new ForbiddenError("Only the poster can view applications");

  const pageSize = Math.min(Math.max(query.pageSize ?? 20, 1), 50);
  const page = Math.max(query.page ?? 1, 1);
  const sort = query.sort ?? "best";
  const where: Prisma.JobApplicationWhereInput = { jobId };
  if (query.role) where.applicantRole = query.role;
  if (query.availability) where.applicationData = { path: ["availability"], equals: query.availability };

  const rows = await prisma.jobApplication.findMany({
    where,
    include: {
      applicant: {
        select: {
          id: true, name: true, avatarUrl: true, phoneVerified: true,
          documents: { select: { docType: true, expiryDate: true, status: true } },
          workerProfile: {
            select: { rating: true, totalReviews: true, hourlyRate: true, servicesOffered: true, experienceLevel: true, suburb: true, state: true, travelRadiusKm: true },
          },
          providerProfile: {
            select: {
              averageRating: true, totalRatings: true, coreServices: true, businessName: true,
              ndisRegistered: true, ndisProviderNumber: true, registeredSupports: true, registrationExpiryDate: true, registrationDeclaredAt: true,
            },
          },
        },
      },
    },
  });

  // Completed jobs per Provider, for the Provider summary.
  const providerIds = rows.filter((r) => r.applicantRole === "PROVIDER").map((r) => r.applicantUserId);
  const completed = providerIds.length
    ? await prisma.supportRequest.groupBy({ by: ["selectedApplicantUserId"], where: { selectedApplicantUserId: { in: providerIds }, status: { in: ["COMPLETED", "CONFIRMED"] } }, _count: { _all: true } })
    : [];
  const completedByProvider = new Map(completed.map((c) => [c.selectedApplicantUserId, c._count._all]));

  const category = job!.category;
  const scored = rows.map((row) => {
    const ad = (row.applicationData ?? {}) as Record<string, unknown>;
    const isProvider = row.applicantRole === "PROVIDER";
    const pp = row.applicant.providerProfile;
    const wp = row.applicant.workerProfile;
    const eligibility = isProvider ? ndiaEligibility(pp ?? null, job!) : { eligible: true, reason: null };
    const services = (isProvider ? pp?.coreServices : wp?.servicesOffered) as unknown;
    const serviceMatch = Array.isArray(services) && services.some((x) => typeof x === "string" && x.toUpperCase().replace(/[\s&/-]+/g, "_") === category);
    const coverage = !isProvider && !!wp?.suburb && wp.suburb.toLowerCase() === job!.suburb.toLowerCase();
    const fundingMatch = isProvider && eligibility.eligible && (NDIA_RULE_FUNDING_TYPES as readonly string[]).includes(job!.fundingType ?? "");
    const bestPoints =
      (serviceMatch ? BEST_MATCH_POINTS.service : 0)
      + (coverage ? BEST_MATCH_POINTS.coverage : 0)
      + (fundingMatch ? BEST_MATCH_POINTS.funding : 0)
      + (ad.availability === "FULL" ? BEST_MATCH_POINTS.fullAvailability : 0)
      + (isProvider && pp?.ndisRegistered && pp.registrationDeclaredAt ? BEST_MATCH_POINTS.verifiedRegistration : 0);
    const rating = isProvider ? (pp?.averageRating ?? null) : (wp?.rating ?? null);
    const rate = row.proposedRate != null ? Number(row.proposedRate) : null;
    const { providerProfile: _pp, ...applicantRest } = row.applicant;
    const providerSummary = isProvider && pp ? {
      label: "Self-declared" as const,
      businessName: pp.businessName ?? null,
      logoUrl: row.applicant.avatarUrl ?? null,
      ndisRegistered: pp.ndisRegistered,
      ndisProviderNumber: pp.ndisProviderNumber ?? null,
      registeredSupports: pp.registeredSupports ?? null,
      registrationExpiryDate: pp.registrationExpiryDate ?? null,
      rating,
      completedJobs: completedByProvider.get(row.applicantUserId) ?? 0,
    } : null;
    return {
      ...row,
      applicant: { ...applicantRest, ...(isProvider ? { providerSummary } : {}) },
      responseType: typeof ad.responseType === "string" ? ad.responseType : "POSTED_TERMS",
      availability: ad.availability === "PARTIAL" ? "PARTIAL" : "FULL",
      proposedStartAt: typeof ad.proposedStartAt === "string" ? ad.proposedStartAt : null,
      proposedEndAt: typeof ad.proposedEndAt === "string" ? ad.proposedEndAt : null,
      ndiaEligible: eligibility.eligible,
      bestScore: row.score + bestPoints,
      rating,
      rate,
      bestMatch: false,
    };
  });

  const byBest = (a: typeof scored[number], b: typeof scored[number]) => b.bestScore - a.bestScore;
  // Best sort leaves out withdrawn and ineligible responses.
  const ranked = sort === "best"
    ? scored.filter((r) => r.status !== "WITHDRAWN" && r.ndiaEligible).sort(byBest)
    : [...scored].sort((a, b) => {
        if (sort === "rating") return (b.rating ?? -1) - (a.rating ?? -1);
        if (sort === "rate") return (a.rate ?? Number.MAX_SAFE_INTEGER) - (b.rate ?? Number.MAX_SAFE_INTEGER);
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
  if (sort === "best" && ranked.length) ranked[0].bestMatch = true;

  const total = ranked.length;
  const items = ranked.slice((page - 1) * pageSize, page * pageSize);
  return { applications: items, total, page, pageSize };
}

// ─── Participant-granted coordinator permissions (SC-C03 / SC-PT04) ──────────
// A Support Coordinator working on a connected, self-managing participant's request only
// acts within the permissions that participant granted. A participant the coordinator
// created and manages has no connection row, so everything stays implicitly allowed.
async function assertCoordinatorJobPermission(
  job: { postedByUserId: string; forParticipantUserId: string | null },
  userId: string,
  permission: "canShortlist" | "canMessage" | "canConfirmBookings" | "canManageReplacements",
): Promise<void> {
  const participantId = job.forParticipantUserId;
  if (!participantId || participantId === userId || job.postedByUserId !== userId) return;
  const conn = await prisma.coordinatorParticipantConnection.findUnique({
    where:  { coordinatorUserId_participantUserId: { coordinatorUserId: userId, participantUserId: participantId } },
    select: { id: true },
  });
  if (!conn) return;
  await assertCoordinatorPermission(userId, participantId, permission);
}

// ─── Select applicant ─────────────────────────────────────────────────────────

type OfferTermsInput = { offerRate?: number; offerStartAt?: string; offerEndAt?: string };
type OfferTerms = { rate: number | null; startAt: string; endAt: string; hours: number };

/** Final terms stored on a response by Part C (applicationData.offerTerms). */
function offerTermsOf(app: { applicationData: unknown } | null | undefined): OfferTerms | null {
  const t = (app?.applicationData as { offerTerms?: OfferTerms } | null | undefined)?.offerTerms;
  return t && typeof t.startAt === "string" && typeof t.endAt === "string" ? t : null;
}

/** Offer terms default to the response's proposed hours and rate, then the posted terms. */
function resolveOfferTerms(
  job: { scheduledStartAt: Date; scheduledEndAt: Date; budgetPerHour: unknown },
  app: { proposedRate: unknown; applicationData: unknown },
  input: OfferTermsInput,
): OfferTerms {
  const ad = (app.applicationData ?? {}) as Record<string, unknown>;
  const startAt = new Date(input.offerStartAt ?? (typeof ad.proposedStartAt === "string" ? ad.proposedStartAt : job.scheduledStartAt));
  const endAt   = new Date(input.offerEndAt ?? (typeof ad.proposedEndAt === "string" ? ad.proposedEndAt : job.scheduledEndAt));
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) throw new BadRequestError("The offer times aren't valid.");
  if (endAt.getTime() <= startAt.getTime()) throw new BadRequestError("The offer end time must be after the start time.");
  // A counter rate the poster declined no longer applies: the posted rate does.
  const counterRate = app.proposedRate != null && counterOf(app)?.status !== "DECLINED" ? Number(app.proposedRate) : null;
  const rate = input.offerRate ?? counterRate ?? (job.budgetPerHour != null ? Number(job.budgetPerHour) : null);
  const hours = Math.round(((endAt.getTime() - startAt.getTime()) / 3600000) * 100) / 100;
  return { rate, startAt: startAt.toISOString(), endAt: endAt.toISOString(), hours };
}

export async function selectApplicant(jobId: string, appId: string, posterId: string, terms: OfferTermsInput = {}) {
  const job = await prisma.supportRequest.findUnique({
    where: { id: jobId }, include: { applications: true },
  });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can select");
  await assertCoordinatorJobPermission(job!, posterId, "canConfirmBookings");
  if (job!.status !== "OPEN") throw new BadRequestError("Job is no longer open");

  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (["DECLINED", "WITHDRAWN"].includes(app.status)) {
    throw new BadRequestError("This application was declined or withdrawn and can't be selected.");
  }

  // Provider staffing request: "Send offer" only — the worker accepts, then the Provider confirms (confirmProviderOffer).
  if (isProviderStaffing(job!)) return sendProviderOffer(job!, app);

  if (app.applicantRole === "PROVIDER") await assertNdiaEligible(app.applicantUserId, job!);
  await assertNotDoNotInvite(posterId, app.applicantUserId, job!.forParticipantUserId);

  // Part C: the offer carries final terms. Hours that differ from the posted window get the clash check.
  const offerTerms = resolveOfferTerms(job!, app, terms);
  const offerStart = new Date(offerTerms.startAt);
  const offerEnd = new Date(offerTerms.endAt);
  if (offerStart.getTime() !== job!.scheduledStartAt.getTime() || offerEnd.getTime() !== job!.scheduledEndAt.getTime()) {
    if (app.applicantRole === "SUPPORT_WORKER") {
      await assertWorkerFreeAndEligible(app.applicantUserId, "SUPPORT_WORKER", { ...job!, scheduledStartAt: offerStart, scheduledEndAt: offerEnd }, "The worker");
    }
  }

  // Same switch-controlled check as the confirm steps: an individual worker needs current checks and a review.
  if (app.applicantRole === "SUPPORT_WORKER") await assertEngagementReady(posterId, app.applicantUserId, jobId);

  // 3-step flow (client demos, 18 Nov 2026): selecting a response is "Send offer". The booking is confirmed when the
  // worker/Provider accepts (confirmAssignment) before the offer deadline. Other applicants stay open until then,
  // so the poster can offer to someone else if this offer is declined or expires.
  if (job!.scheduledStartAt <= new Date()) throw new BadRequestError("This request has started. Update the schedule before sending an offer.");
  await prisma.$transaction([
    prisma.jobApplication.update({
      where: { id: appId },
      data:  { status: "SELECTED", applicationData: { ...((app.applicationData ?? {}) as Record<string, unknown>), offerTerms } as Prisma.InputJsonValue },
    }),
    prisma.supportRequest.update({
      where: { id: jobId },
      data: {
        status:                  "OFFERED",
        selectedApplicantUserId: app.applicantUserId,
        selectedAt:              new Date(),
        assignedWorkerUserId:    null,
        workerConfirmedAt:       null, // a new offer is never pre-confirmed
      },
    }),
  ]);

  // Booking flow spec: a Participant or Coordinator pick is final. The applicant (Support Worker or Provider) is
  // booked at once, with no accept step and no countdown. Notices wait for the poster's 15s Undo (releaseProviderPick).
  const booked = await confirmAssignment(jobId, app.applicantUserId, {}, undefined, { pickedByPoster: true });
  setTimeout(() => void releaseProviderPick(jobId).catch((err) => console.error("[pick] release failed:", err)), UNDO_WINDOW_MS + 500);
  return booked;
}

// ─── After a cancellation: rebook a passed-over applicant (booking flow spec) ──
// Candidates are applicants the poster passed over (DECLINED or REQUEST_FILLED). Only those still free for the
// shift are listed or bookable. Picking one books them at once, exactly like a normal Participant/Coordinator pick.
const PASSED_OVER_STATUSES = ["DECLINED", "REQUEST_FILLED"] as const;

export async function listRebookCandidates(jobId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can see these applicants");
  if (job!.status !== "CANCELLED") throw new BadRequestError("This job isn't cancelled, so there is nobody to rebook.");
  const apps = await prisma.jobApplication.findMany({
    where: { jobId, status: { in: [...PASSED_OVER_STATUSES] } },
    select: { id: true, applicantUserId: true, applicantRole: true, status: true, applicant: { select: { name: true } } },
  });
  const available: { id: string; applicantUserId: string; applicantRole: UserRole; name: string; status: string }[] = [];
  for (const a of apps) {
    try {
      await assertWorkerFreeAndEligible(a.applicantUserId, a.applicantRole, job!, a.applicant.name);
    } catch {
      continue; // not free for this shift: not shown
    }
    available.push({ id: a.id, applicantUserId: a.applicantUserId, applicantRole: a.applicantRole, name: a.applicant.name, status: a.status });
  }
  return available;
}

export async function rebookPassedOverApplicant(jobId: string, appId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can rebook an applicant");
  if (job!.status !== "CANCELLED") throw new BadRequestError("This job isn't cancelled, so there is nobody to rebook.");
  const app = await prisma.jobApplication.findUnique({
    where: { id: appId },
    include: { applicant: { select: { name: true } } },
  });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (!(PASSED_OVER_STATUSES as readonly string[]).includes(app.status)) {
    throw new BadRequestError("Only an applicant you passed over can be rebooked.");
  }
  // Clash check first, so a worker who is no longer free is refused before the job changes.
  await assertWorkerFreeAndEligible(app.applicantUserId, app.applicantRole, job!, app.applicant.name);

  // Reopen the job and clear the cancellation, then book through the normal pick path.
  const snapshot = { status: job!.status, cancelledAt: job!.cancelledAt, cancelledByUserId: job!.cancelledByUserId, cancelledByRole: job!.cancelledByRole, cancelReason: job!.cancelReason, cancelReasonCategory: job!.cancelReasonCategory };
  await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: jobId },
      data: { status: "OPEN", cancelledAt: null, cancelledByUserId: null, cancelledByRole: null, cancelReason: null, cancelReasonCategory: null, selectedApplicantUserId: null, selectedAt: null, workerConfirmedAt: null, assignedWorkerUserId: null },
    }),
    prisma.jobApplication.update({ where: { id: appId }, data: { status: "INTERESTED" } }),
  ]);
  try {
    return await selectApplicant(jobId, appId, posterId);
  } catch (err) {
    // Put the cancelled job and the applicant's status back exactly as they were.
    await prisma.$transaction([
      prisma.supportRequest.update({ where: { id: jobId }, data: snapshot }),
      prisma.jobApplication.update({ where: { id: appId }, data: { status: app.status } }),
    ]);
    throw err;
  }
}

// ─── Provider staffing offers (send → worker accepts = booking confirmed) ─────

type OfferJob = { id: string; title: string; status: JobStatus; postedByUserId: string; scheduledStartAt: Date; scheduledEndAt: Date; workersRequired: number; selectedApplicantUserId: string | null; branchId?: string | null };
type OfferApp = { id: string; jobId: string; applicantUserId: string; applicantRole: UserRole; status: string; applicationData: unknown };

/**
 * Booking flow spec (reach before start), text version: an external worker is offered a shift only when the shift's
 * suburb is in their service areas. No distance or lat/lng is used (saved decision, 2026-07-22).
 */
/** A worker's service-area suburbs (trimmed, non-empty). */
async function workerServiceAreas(workerUserId: string): Promise<string[]> {
  const wp = await prisma.workerProfile.findUnique({ where: { userId: workerUserId }, select: { serviceAreas: true } });
  return Array.isArray(wp?.serviceAreas)
    ? (wp!.serviceAreas as unknown[]).filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim())
    : [];
}

async function assertInWorkerServiceArea(jobId: string, workerUserId: string) {
  const [job, areas] = await Promise.all([
    prisma.supportRequest.findUnique({ where: { id: jobId }, select: { suburb: true } }),
    workerServiceAreas(workerUserId),
  ]);
  const shiftSuburb = (job?.suburb ?? "").trim().toLowerCase();
  if (!areas.some((a) => a.trim().toLowerCase() === shiftSuburb)) {
    throw new ConflictError("This shift is outside this worker's service areas, so it can't be offered to them.");
  }
}

async function sendProviderOffer(job: OfferJob, app: OfferApp) {
  if (app.status === "SELECTED") throw new ConflictError("This Provider is already booked for this request.");
  if (job.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started.");
  if ((await confirmedSlotCount(job.id)) >= job.workersRequired) throw new ConflictError("Every slot on this request is already filled.");
  const worker = await prisma.user.findUnique({ where: { id: app.applicantUserId }, select: { name: true } });
  await assertWorkerFreeAndEligible(app.applicantUserId, app.applicantRole, job, worker?.name ?? "This worker");
  if (app.applicantRole === "SUPPORT_WORKER") await assertEngagementReady(job.postedByUserId, app.applicantUserId, job.id);
  if (app.applicantRole !== "PROVIDER") await assertInWorkerServiceArea(job.id, app.applicantUserId);

  const now = new Date().toISOString();
  if (app.applicantRole !== "PROVIDER") {
    // External worker (booking flow spec, Flow 3/4): an offer with a countdown. Accepting inside the window confirms
    // the booking (acceptProviderOffer); a late or declined offer ends without booking.
    await prisma.jobApplication.update({
      where: { id: app.id },
      data:  { status: "SELECTED", applicationData: { ...offerData(app), offerSentAt: now } as Prisma.InputJsonValue },
    });
    void notify.sendPushNotification(
      app.applicantUserId,
      "You've been offered a shift",
      `You've been offered "${job.title}". Accept before the countdown ends — accepting confirms the booking.`,
      { jobId: job.id },
      "JOB_SELECTED",
    );
    return prisma.supportRequest.findUnique({ where: { id: job.id }, select: JOB_WRITE_SELECT });
  }
  // Provider applicant: pick is final, booked at once (no Provider accept step). Same booking as an accepted offer.
  const booked = { ...app, status: "SELECTED", applicationData: { ...offerData(app), offerSentAt: now, offerAcceptedAt: now } };
  await finaliseProviderOffer(job, booked);
  // Team window (per category): the Provider's managed workers can accept the booking before the Provider assigns by hand.
  await openWorkerWindow(job.id).catch(() => undefined);
  void notify.sendPushNotification(
    job.postedByUserId,
    "Booking confirmed",
    `"${job.title}" is booked with the Provider you picked.`,
    { jobId: job.id },
    "JOB_ASSIGNED",
  );
  return prisma.supportRequest.findUnique({ where: { id: job.id }, select: JOB_WRITE_SELECT });
}

// Worker side of a Provider offer — called from confirmAssignment.
// 3-step flow (client demos, 18 Nov 2026): a valid worker acceptance confirms the booking straight away.
// There is no separate Provider confirmation; clashes are checked here instead.
async function acceptProviderOffer(job: OfferJob, userId: string) {
  const app = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: userId } },
    include: { applicant: { select: { name: true } } },
  });
  if (!app || app.status !== "SELECTED") throw new ForbiddenError("You don't have an open offer for this request.");
  const stage = offerStage(app);
  if (stage === "CONFIRMED") throw new ConflictError("This booking is already confirmed.");
  if (job.status !== "OPEN") throw new BadRequestError("This request is no longer open.");
  if (job.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started.");
  const sentAt = offerData(app).offerSentAt;
  if (stage === "PENDING" && !offerIsLive(typeof sentAt === "string" ? sentAt : null, job.scheduledStartAt)) {
    throw new BadRequestError(OFFER_EXPIRED_MESSAGE);
  }
  await assertWorkerFreeAndEligible(userId, app.applicantRole, job, "You");
  if (app.applicantRole === "SUPPORT_WORKER") await assertWorkerChecksReady(userId, job.id);
  const accepted = { ...app, applicationData: { ...offerData(app), offerAcceptedAt: (offerData(app).offerAcceptedAt as string | undefined) ?? new Date().toISOString() } };
  await finaliseProviderOffer(job, accepted);
  // Team window (per category): the Provider's managed workers can accept the booking before the Provider assigns by hand.
  await openWorkerWindow(job.id).catch(() => undefined);
  void notify.sendPushNotification(
    job.postedByUserId,
    "Offer accepted — booking confirmed",
    `${app.applicant.name} accepted your offer for "${job.title}". The booking is confirmed.`,
    { jobId: job.id },
    "JOB_ASSIGNMENT_CONFIRMED",
  );
  return prisma.supportRequest.findUnique({ where: { id: job.id }, select: JOB_WRITE_SELECT });
}

/** Fills one slot with an accepted offer, closes the request when every slot is filled and tells everyone. */
async function finaliseProviderOffer(
  job: OfferJob,
  app: { id: string; applicantUserId: string; applicationData: unknown },
) {
  const result = await prisma.$transaction(async (tx) => {
    const filled = await confirmedSlotCount(job.id, tx);
    if (filled >= job.workersRequired) throw new ConflictError("All required slots are already filled.");
    const nowFilled = filled + 1;
    const complete = nowFilled >= job.workersRequired;
    const confirmedAt = new Date();
    // Everything this confirmation closes is recorded so a 10-second Undo can restore it exactly.
    const open = complete
      ? (await tx.jobApplication.findMany({ where: { jobId: job.id, id: { not: app.id }, status: { in: ["INTERESTED", "SHORTLISTED", "SELECTED"] } }, select: { id: true, status: true, applicationData: true, applicantUserId: true } }))
          .filter((o) => offerStage(o) !== "CONFIRMED")
      : [];
    const openInternal = complete
      ? await tx.internalShiftOffer.findMany({ where: { jobId: job.id, status: { in: ["PENDING", "ACCEPTED"] } }, select: { id: true, status: true } })
      : [];
    await tx.jobApplication.update({
      where: { id: app.id },
      data: { applicationData: {
        ...offerData(app),
        offerConfirmedAt: confirmedAt.toISOString(),
        undo: { completed: complete, prevSelected: job.selectedApplicantUserId ?? null, closedApps: open.map((o) => ({ id: o.id, status: o.status, applicationData: o.applicationData ?? null })), closedInternal: openInternal },
      } as Prisma.InputJsonValue },
    });
    await tx.supportRequest.update({
      where: { id: job.id },
      data: {
        selectedApplicantUserId: job.selectedApplicantUserId ?? app.applicantUserId,
        selectedAt: confirmedAt,
        ...(complete ? { status: "ASSIGNED" as JobStatus, workerConfirmedAt: confirmedAt, featuredUntil: null } : {}),
      },
    });
    if (complete) {
      if (open.length) await tx.jobApplication.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { status: "REQUEST_FILLED" } });
      if (openInternal.length) await tx.internalShiftOffer.updateMany({ where: { id: { in: openInternal.map((o) => o.id) } }, data: { status: "EXPIRED" } });
    }
    return { filled: nowFilled, required: job.workersRequired, complete, closed: open.map((o) => o.applicantUserId) };
  }, { isolationLevel: "Serializable" });

  void notify.sendPushNotification(app.applicantUserId, "Booking confirmed", `Your booking for "${job.title}" is confirmed.`, { jobId: job.id }, "JOB_ASSIGNED");
  for (const u of result.closed) {
    void notify.sendPushNotification(u, "This request has been filled", `Thank you for responding to "${job.title}". It has now been filled — we'll keep showing you suitable requests.`, { jobId: job.id }, "REQUEST_FILLED");
  }
  return { filled: result.filled, required: result.required, complete: result.complete };
}

// PATCH /jobs/:id/applications/:appId/confirm — legacy only: offers accepted before the 3-step flow
// (stage ACCEPTED) can still be confirmed by the Provider. New acceptances confirm automatically.
export async function confirmProviderOffer(jobId: string, appId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the request owner can confirm an assignment.");
  if (!isProviderStaffing(job!)) throw new BadRequestError("This request doesn't use the offer flow.");
  if (job!.status !== "OPEN") throw new BadRequestError("This request is no longer open.");
  if (job!.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started.");
  const app = await prisma.jobApplication.findUnique({ where: { id: appId }, include: { applicant: { select: { name: true } } } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  const stage = offerStage(app);
  if (stage === "CONFIRMED") throw new ConflictError("This booking is already confirmed.");
  if (stage !== "ACCEPTED") throw new BadRequestError("Bookings are confirmed when the worker accepts the offer.");
  await assertWorkerFreeAndEligible(app.applicantUserId, app.applicantRole, job!, app.applicant.name);
  return finaliseProviderOffer(job!, app);
}

// ─── Featured Shift (Pricing V2 §8) ────────────────────────────────────────────
// Paid pin/label on one open job post, priced and duration-capped by the job's
// own urgency tier. Only Short Notice and Routine posts are sold:
// Last Minute and Urgent requests get ordinary matching without a Featured upsell.

const FEATURED_SHIFT_CONFIG: Partial<Record<JobUrgency, { priceAud: number; durationMs: number }>> = {
  SHORT_NOTICE: { priceAud: 9.99,  durationMs: 48 * 60 * 60 * 1000 },
  ROUTINE:     { priceAud: 21.99, durationMs: 7 * 24 * 60 * 60 * 1000 },
};

export async function purchaseFeaturedShift(jobId: string, purchasedByUserId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== purchasedByUserId) throw new ForbiddenError("Only the poster can feature this request");
  if (job!.status !== "OPEN") throw new BadRequestError("Only an open request can be featured");

  const config = FEATURED_SHIFT_CONFIG[job!.urgency];
  if (!config) throw new BadRequestError(`Featured Shift is not available for ${job!.urgency} requests`);

  const expiresAt = new Date(Date.now() + config.durationMs);
  const mockReceiptRef = `DEV-${randomUUID().toUpperCase()}`;

  const [purchase] = await prisma.$transaction([
    prisma.featuredShiftPurchase.create({
      data: {
        jobId, purchasedByUserId, tier: job!.urgency,
        priceAud: config.priceAud, expiresAt, mockReceiptRef,
      },
    }),
    prisma.supportRequest.update({ where: { id: jobId }, data: { featuredUntil: expiresAt } }),
  ]);

  return purchase;
}

// ─── Shortlist applicant ──────────────────────────────────────────────────────

export async function shortlistApplicant(jobId: string, appId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can shortlist");
  await assertCoordinatorJobPermission(job!, posterId, "canShortlist");

  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (app.status !== "INTERESTED") throw new BadRequestError("This application can no longer be shortlisted.");

  const shortlisted = await prisma.jobApplication.update({ where: { id: appId }, data: { status: "SHORTLISTED" } });
  // Provider doc PR-N01 — the responder learns their response was shortlisted.
  void notify.sendPushNotification(app.applicantUserId, "You were shortlisted", `Your response to "${job!.title}" was shortlisted.`, { jobId, urgency: job!.urgency }, "JOB_SHORTLISTED")
    .catch((err) => console.error("[shortlist] notify failed:", err));
  return shortlisted;
}

/** Plan Manager demo "Remove shortlist": a shortlisted response goes back to new. No notification is sent. */
export async function unshortlistApplicant(jobId: string, appId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can change the shortlist");
  await assertCoordinatorJobPermission(job!, posterId, "canShortlist");
  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (app.status !== "SHORTLISTED") throw new BadRequestError("This response isn't shortlisted.");
  return prisma.jobApplication.update({ where: { id: appId }, data: { status: "INTERESTED" } });
}

// ─── Decline applicant ────────────────────────────────────────────────────────

export async function declineApplicant(jobId: string, appId: string, posterId: string, reason?: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can decline applicants");
  await assertCoordinatorJobPermission(job!, posterId, "canShortlist");

  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (["SELECTED", "WITHDRAWN"].includes(app.status)) throw new BadRequestError("Cannot decline this application");

  return prisma.jobApplication.update({ where: { id: appId }, data: { status: "DECLINED", ...(reason ? { decisionReason: reason } : {}) } });
}

// ─── Counter offers on the rate ───────────────────────────────────────────────
// A response can propose its own rate (proposedRate). The poster accepts or declines it;
// after a decline the responder either takes the posted rate or withdraws.
// The decision lives in applicationData.counter, so no schema change is needed.

type CounterRecord = { status: "ACCEPTED" | "DECLINED" | "POSTED_RATE_ACCEPTED"; decidedAt: string; rate: number | null };
export function counterOf(app: { applicationData: unknown }): CounterRecord | null {
  const c = (app.applicationData as { counter?: CounterRecord } | null | undefined)?.counter;
  return c && typeof c.status === "string" ? c : null;
}

export async function respondToCounter(jobId: string, appId: string, posterId: string, decision: "ACCEPT" | "DECLINE") {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can answer a counter offer.");
  await assertCoordinatorJobPermission(job!, posterId, "canShortlist");
  if (job!.status !== "OPEN") throw new BadRequestError("Counter offers can only be answered while the request is open.");
  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  if (!["INTERESTED", "SHORTLISTED"].includes(app.status)) throw new BadRequestError("This response can't be changed now.");
  if (app.proposedRate == null) throw new BadRequestError("This response didn't propose its own rate.");
  if (counterOf(app)) throw new BadRequestError("This counter offer has already been answered.");
  const rate = Number(app.proposedRate);
  const counter: CounterRecord = { status: decision === "ACCEPT" ? "ACCEPTED" : "DECLINED", decidedAt: new Date().toISOString(), rate };
  const updated = await prisma.jobApplication.update({
    where: { id: appId },
    data: { applicationData: { ...offerData(app), counter } as Prisma.InputJsonValue },
  });
  const posted = job!.budgetPerHour != null ? `$${Number(job!.budgetPerHour).toFixed(2)}/hr` : "the posted rate";
  void notify.sendPushNotification(
    app.applicantUserId,
    decision === "ACCEPT" ? "Counter offer accepted" : "Counter offer declined",
    decision === "ACCEPT"
      ? `Your rate of $${rate.toFixed(2)}/hr for "${job!.title}" was accepted. An offer at that rate may follow.`
      : `Your rate of $${rate.toFixed(2)}/hr for "${job!.title}" was declined. Open the request to accept ${posted} or withdraw.`,
    { jobId },
    decision === "ACCEPT" ? "JOB_SHORTLISTED" : "JOB_CHANGE_RESPONDED",
  );
  return updated;
}

/** Responder takes the posted rate after the poster declined their counter. */
export async function acceptPostedRate(jobId: string, appId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId || app.applicantUserId !== userId) throw new NotFoundError("Application not found");
  if (!["INTERESTED", "SHORTLISTED"].includes(app.status) || job!.status !== "OPEN") throw new BadRequestError("This response can't be changed now.");
  if (counterOf(app)?.status !== "DECLINED") throw new BadRequestError("There is no declined counter offer to answer.");
  const counter: CounterRecord = { status: "POSTED_RATE_ACCEPTED", decidedAt: new Date().toISOString(), rate: job!.budgetPerHour != null ? Number(job!.budgetPerHour) : null };
  const updated = await prisma.jobApplication.update({
    where: { id: appId },
    data: { rateResponse: "ACCEPT", proposedRate: null, applicationData: { ...offerData(app), counter } as Prisma.InputJsonValue },
  });
  void notify.sendPushNotification(job!.postedByUserId, "Posted rate accepted", `A responder to "${job!.title}" accepted your posted rate after you declined their counter offer.`, { jobId }, "JOB_CHANGE_RESPONDED");
  return updated;
}

// ─── Poster-private note on a response (Provider doc PR-LV03) ─────────────────

export async function setApplicationNote(jobId: string, appId: string, posterId: string, note: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can add notes");
  const app = await prisma.jobApplication.findUnique({ where: { id: appId } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  return prisma.jobApplication.update({ where: { id: appId }, data: { ownerNote: note.trim() || null } });
}

// ─── Worker withdraw ──────────────────────────────────────────────────────────

export async function withdrawApplication(jobId: string, applicantId: string) {
  const app = await prisma.jobApplication.findUnique({
    where: { jobId_applicantUserId: { jobId, applicantUserId: applicantId } },
  });
  if (!app) throw new NotFoundError("Application not found");
  if (app.status === "SELECTED") {
    // A Provider offer can be declined until the organisation confirms it (Provider feature guide).
    const offerJob = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { status: true, distribution: true, requestType: true } });
    const declinable = !!offerJob && isProviderStaffing(offerJob) && offerJob.status === "OPEN" && offerStage(app) !== "CONFIRMED";
    if (!declinable) throw new BadRequestError("Cannot withdraw after being selected");
  }
  if (app.status === "WITHDRAWN") throw new BadRequestError("Already withdrawn");

  const withdrawn = await prisma.jobApplication.update({ where: { id: app.id }, data: { status: "WITHDRAWN" } });
  const wJob = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { postedByUserId: true, title: true, urgency: true } });
  if (wJob) {
    void notify.sendPushNotification(wJob.postedByUserId, "A response was withdrawn", `A responder withdrew from "${wJob.title}".`, { jobId, urgency: wJob.urgency }, "JOB_APPLICATION_WITHDRAWN")
      .catch((err) => console.error("[withdraw] notify failed:", err));
  }
  return withdrawn;
}

// ─── Assign worker (provider → their team member) ────────────────────────────

export async function assignWorker(
  jobId: string,
  providerId: string,
  input: AssignWorkerInput,
  scope?: AssignScope,
) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  // Part D: the selected Provider or one of its Provider Administrators can assign or swap the worker.
  const providerOrgId = job!.selectedApplicantUserId;
  if (!providerOrgId) throw new ForbiddenError("Only the selected provider can assign a worker");
  if (providerId !== providerOrgId) {
    const admin = await prisma.providerAdministrator.count({ where: { providerUserId: providerOrgId, userId: providerId, status: "ACTIVE" } });
    if (admin === 0) throw new ForbiddenError("Only the selected provider can assign a worker");
  }
  if (job!.status !== "ASSIGNED" || !job!.workerConfirmedAt) {
    throw new BadRequestError("You can assign a worker once the booking is confirmed.");
  }
  // Part D: swaps are allowed until the shift starts.
  if (job!.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started, so the worker can't be changed.");
  if (job!.assignedWorkerUserId === input.workerUserId) throw new BadRequestError("That worker is already assigned to this booking.");

  const worker = await prisma.user.findUnique({
    where: { id: input.workerUserId },
    include: { roles: true },
  });
  if (!worker) throw new NotFoundError("Worker not found");
  if (worker.parentUserId !== providerOrgId) {
    throw new ForbiddenError("That worker does not belong to your provider account");
  }
  if (!worker.roles.some((r) => r.role === "SUPPORT_WORKER")) {
    throw new BadRequestError("That user is not a support worker");
  }
  if (worker.status !== "ACTIVE") {
    throw new BadRequestError("That worker's setup isn't finished yet — activate them from the Team page first.");
  }

  // M2 / approved rules: Branch Manager and Workforce assign only workers linked to their authorised branches.
  // Owner and ADMINISTRATOR may assign any organisation worker, linked or not.
  await assertWorkerInAssignScope(providerOrgId, worker.id, scope, "That worker isn't linked to one of your branches, so you can't assign them.");
  const missingDocs = await missingRequiredDocs(worker.id, "SUPPORT_WORKER");
  if (missingDocs.length > 0) {
    throw new ForbiddenError(
      `This worker can't be assigned until their documents are submitted: ${missingDocs.join("; ")}`,
    );
  }
  // Part D: the same clash, eligibility and engagement checks as acceptance, against the booked hours.
  await assertWorkerFreeAndEligible(worker.id, "SUPPORT_WORKER", job!, worker.name);
  await assertEngagementReady(providerOrgId, worker.id, jobId);

  const previousWorkerId = job!.assignedWorkerUserId;
  const previousWorker = previousWorkerId ? await prisma.user.findUnique({ where: { id: previousWorkerId }, select: { name: true } }) : null;
  const bookedApp = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: providerOrgId } }, select: { id: true, applicationData: true } });
  const changes = Array.isArray((bookedApp?.applicationData as { workerChanges?: unknown } | null)?.workerChanges)
    ? ((bookedApp!.applicationData as { workerChanges: unknown[] }).workerChanges) : [];
  const changeRecord = { at: new Date().toISOString(), byUserId: providerId, fromUserId: previousWorkerId, toUserId: worker.id, toName: worker.name, fromName: previousWorker?.name ?? null };

  const updated = await prisma.$transaction(async (tx) => {
    if (bookedApp) {
      await tx.jobApplication.update({
        where: { id: bookedApp.id },
        data:  { applicationData: { ...((bookedApp.applicationData ?? {}) as Record<string, unknown>), workerChanges: [...changes, changeRecord] } as Prisma.InputJsonValue },
      });
    }
    return tx.supportRequest.update({
      where: { id: jobId },
      data:  { assignedWorkerUserId: input.workerUserId },
      select: JOB_WRITE_SELECT,
    });
  });

  // Part D notifications: the removed worker, the new worker, the participant and the authorised Support Coordinator.
  const firstName = worker.name.trim().split(/\s+/)[0];
  if (previousWorkerId && previousWorkerId !== worker.id) {
    void notify.sendPushNotification(previousWorkerId, "Shift assignment changed", `You're no longer assigned to "${job!.title}".`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
  }
  void notify.sendPushNotification(worker.id, "You've been assigned to a confirmed shift", `You've been assigned to "${job!.title}".`, { jobId }, "JOB_ASSIGNED");
  if (job!.forParticipantUserId) {
    void notify.sendPushNotification(job!.forParticipantUserId, "Your worker has changed", previousWorkerId ? `Your worker has changed to ${firstName}.` : `${firstName} is coming to your support.`, { jobId }, "JOB_ASSIGNED");
  }
  for (const coordinatorId of await authorisedCoordinatorIds(job!)) {
    void notify.sendPushNotification(coordinatorId, "Worker assigned", previousWorkerId ? `Your worker has changed to ${firstName} for "${job!.title}".` : `${firstName} is assigned to "${job!.title}".`, { jobId }, "JOB_ASSIGNED");
  }

  return updated;
}

// ─── Direct offer + guarded Undo (client demos, 18 Nov 2026) ─────────────────
// A poster can send an offer to a suitable worker or Provider who hasn't applied. Direct offers follow the existing
// plan permissions (a Provider needs a paid plan, as for Direct Connect). Accepting an unsolicited offer never uses an
// action or a Shift Pass. Undo is available for 10 seconds and only while nothing else has changed the record.

// The screen shows 10 seconds; the server allows 15 so slow connections don't lose a genuine Undo.
export const UNDO_WINDOW_MS = 15_000;

export async function sendDirectOffer(jobId: string, posterId: string, activeRole: UserRole, targetUserId: string, terms: OfferTermsInput = {}) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can send an offer.");
  if (job!.status !== "OPEN") throw new BadRequestError("Offers can only be sent while the request is open.");
  if (job!.scheduledStartAt <= new Date()) throw new BadRequestError("This request has started. Update the schedule before sending an offer.");
  if (targetUserId === posterId) throw new BadRequestError("You can't send an offer to yourself.");
  // Plan Managers propose to the participant first (handoff flow), so their direct offers go through the PM workspace.
  if (activeRole === "PLAN_MANAGER") {
    const { directPropose } = await import("../pm/pm-workspace.service");
    await directPropose(posterId, jobId, targetUserId);
    return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
  }
  // Direct offers follow existing approach permissions — never a new entitlement on every plan.
  if (activeRole === "PROVIDER") {
    const plan = await getActiveBasePlanKey(posterId, activeRole);
    if (!plan || plan.endsWith("_FREE")) throw new ApiError(403, "SUBSCRIPTION_LIMIT", "Direct offers to workers who haven't applied need paid external approach access on your Provider plan.");
  }
  if (activeRole === "COORDINATOR" && !(await hasActiveAddOn(posterId, "COORDINATOR", "COORDINATOR_GROWTH"))) {
    throw new ApiError(403, "SUBSCRIPTION_LIMIT", "Direct offers need active Pro and the Growth add-on. They aren't available with free posts or a Shift Pass.");
  }
  const target = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true, status: true, accountType: true, roles: { select: { role: true } } } });
  if (target?.roles.some((r) => r.role === "PROVIDER")) await assertNdiaEligible(targetUserId, job!);
  if (!target || target.status !== "ACTIVE") throw new NotFoundError("That professional isn't available.");
  if (target.accountType === "MANAGED") throw new BadRequestError("Employed workers are rostered by their Provider. Send the offer to the Provider instead.");
  const role: UserRole | null = target.roles.some((r) => r.role === "PROVIDER") ? "PROVIDER" : target.roles.some((r) => r.role === "SUPPORT_WORKER") ? "SUPPORT_WORKER" : null;
  if (!role) throw new BadRequestError("Offers can only be sent to a support worker or a Provider.");
  // Checked before an application is written, so a blocked offer leaves nothing behind.
  await assertNotDoNotInvite(posterId, targetUserId, job!.forParticipantUserId);

  const existing = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: targetUserId } } });
  const app = existing
    ? (["DECLINED", "WITHDRAWN"].includes(existing.status) ? await prisma.jobApplication.update({ where: { id: existing.id }, data: { status: "SHORTLISTED" } }) : existing)
    : await prisma.jobApplication.create({
        data: { jobId, applicantUserId: targetUserId, applicantRole: role, status: "SHORTLISTED", applicationData: { directOffer: true, directOfferAt: new Date().toISOString() } as Prisma.InputJsonValue },
      });
  return selectApplicant(jobId, app.id, posterId, terms);
}

/** Poster undoes an offer within 10 seconds of sending it, if it hasn't been answered. */
export async function undoOffer(jobId: string, posterId: string, appId?: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can undo this offer.");
  const now = Date.now();
  if (isProviderStaffing(job!)) {
    const app = appId ? await prisma.jobApplication.findUnique({ where: { id: appId } }) : null;
    if (!app || app.jobId !== jobId || offerStage(app) !== "PENDING") throw new BadRequestError("This offer can no longer be undone.");
    const sent = offerData(app).offerSentAt;
    if (typeof sent !== "string" || now - new Date(sent).getTime() > UNDO_WINDOW_MS) throw new BadRequestError("Undo is only available for 10 seconds.");
    const { offerSentAt: _s, ...rest } = offerData(app);
    await prisma.jobApplication.update({ where: { id: app.id }, data: { status: "SHORTLISTED", applicationData: rest as Prisma.InputJsonValue } });
  } else if (job!.status === "ASSIGNED") {
    await undoProviderPick(job!);
  } else {
    if (job!.status !== "OFFERED" || !job!.selectedAt) throw new BadRequestError("This offer can no longer be undone.");
    if (now - job!.selectedAt.getTime() > UNDO_WINDOW_MS) throw new BadRequestError("Undo is only available for 10 seconds.");
    await prisma.$transaction([
      prisma.supportRequest.update({ where: { id: jobId }, data: { status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null } }),
      prisma.jobApplication.updateMany({ where: { jobId, applicantUserId: job!.selectedApplicantUserId ?? "", status: "SELECTED" }, data: { status: "SHORTLISTED" } }),
    ]);
    if (job!.selectedApplicantUserId) void notify.sendPushNotification(job!.selectedApplicantUserId, "Offer withdrawn", `The offer for "${job!.title}" was withdrawn by the sender.`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
  }
  return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
}

/** Poster withdraws an offer the worker has not accepted yet. No time limit; the job goes back to OPEN. */
export async function withdrawOffer(jobId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can withdraw this offer.");
  if (isProviderStaffing(job!)) throw new BadRequestError("Provider staffing offers are declined by the provider, not withdrawn here.");
  if (job!.status !== "OFFERED" || !job!.selectedAt || job!.workerConfirmedAt) throw new BadRequestError("This offer can no longer be withdrawn.");
  const offeredTo = job!.selectedApplicantUserId;
  await prisma.$transaction([
    prisma.supportRequest.update({ where: { id: jobId }, data: { status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null } }),
    prisma.jobApplication.updateMany({ where: { jobId, applicantUserId: offeredTo ?? "", status: "SELECTED" }, data: { status: "SHORTLISTED" } }),
  ]);
  if (offeredTo) void notify.sendPushNotification(offeredTo, "Offer withdrawn", `The offer for "${job!.title}" was withdrawn by the sender.`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
  return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
}

/**
 * Poster cancels the chosen person but keeps the request: it goes back to OPEN so the
 * poster can offer it to someone else from the responses. The released person's response
 * is declined; responses closed as "request filled" become live again.
 */
export async function releaseAndReopen(jobId: string, posterId: string, activeRole: UserRole, input: CancelJobInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can do this.");
  if (isProviderStaffing(job!)) throw new BadRequestError("Provider staffing requests use the staffing screen for this.");
  if (!["OFFERED", "ASSIGNED"].includes(job!.status)) throw new BadRequestError("Only an offered or booked request can be reopened for someone else.");
  if (new Date(job!.scheduledStartAt).getTime() <= Date.now()) throw new BadRequestError("This request has already started, so it can't be reopened.");
  const released = job!.assignedWorkerUserId ?? job!.selectedApplicantUserId;

  await attributeCancellation(job!, posterId, activeRole);

  const reopened = await prisma.jobApplication.findMany({ where: { jobId, status: "REQUEST_FILLED" }, select: { applicantUserId: true } });
  const restorePrice = await postedRateRestore(jobId, job!.selectedApplicantUserId);
  await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: jobId },
      data: { status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null, workerConfirmedAt: null, ...restorePrice },
    }),
    prisma.jobApplication.updateMany({ where: { jobId, applicantUserId: released ?? "", status: { in: ["SELECTED", "SHORTLISTED", "INTERESTED"] } }, data: { status: "DECLINED" } }),
    prisma.jobApplication.updateMany({ where: { jobId, status: "REQUEST_FILLED" }, data: { status: "INTERESTED" } }),
  ]);

  if (released) {
    const why = input.reason?.trim() ? ` Reason: ${input.reason.trim()}` : "";
    void notify.sendPushNotification(released, "Booking cancelled", `The person who posted "${job!.title}" cancelled your booking and will choose someone else.${why}`, { jobId }, "JOB_CANCELLED");
  }
  for (const r of reopened) {
    if (r.applicantUserId === released) continue;
    void notify.sendPushNotification(r.applicantUserId, "Request open again", `"${job!.title}" is open again. Your response is back with the poster.`, { jobId }, "JOB_SHORTLISTED");
  }
  return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
}

/**
 * The booked Provider cancels. Free: no fee and no reliability mark. The request goes back to OPEN
 * so the poster can pick from the earlier applicants or post again; the Provider's worker window closes.
 */
async function providerCancelAndReopen(job: SupportRequest, providerId: string, reason?: string) {
  if (new Date(job.scheduledStartAt).getTime() <= Date.now()) throw new BadRequestError("This request has already started, so it can't be cancelled here.");
  const workerId = job.assignedWorkerUserId;
  const reopened = await prisma.jobApplication.findMany({ where: { jobId: job.id, status: "REQUEST_FILLED" }, select: { applicantUserId: true } });
  const waitingWorkers = await prisma.internalShiftOffer.findMany({ where: { jobId: job.id, status: { in: ["PENDING", "ACCEPTED"] }, memberUserId: { not: null } }, select: { memberUserId: true } });
  const restorePrice = await postedRateRestore(job.id, providerId);

  await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: job.id },
      data: { status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null, workerConfirmedAt: null, ...restorePrice },
    }),
    prisma.jobApplication.updateMany({ where: { jobId: job.id, applicantUserId: providerId }, data: { status: "WITHDRAWN" } }),
    prisma.jobApplication.updateMany({ where: { jobId: job.id, status: "REQUEST_FILLED" }, data: { status: "INTERESTED" } }),
    prisma.internalShiftOffer.updateMany({ where: { jobId: job.id, status: { in: ["PENDING", "ACCEPTED", "CONFIRMED"] } }, data: { status: "CANCELLED" } }),
  ]);

  const why = reason?.trim() ? ` Reason: ${reason.trim()}` : "";
  void notify.sendPushNotification(job.postedByUserId, "Provider cancelled", `The provider cancelled "${job.title}". Your request is open again: pick from the earlier responses or post it again.${why}`, { jobId: job.id }, "JOB_CANCELLED");
  const workers = new Set([workerId, ...waitingWorkers.map((w) => w.memberUserId)].filter((u): u is string => !!u));
  for (const w of workers) {
    void notify.sendPushNotification(w, "Shift cancelled", `Your organisation cancelled "${job.title}". You no longer need to attend.`, { jobId: job.id }, "JOB_CANCELLED");
  }
  for (const r of reopened) {
    if (r.applicantUserId === providerId) continue;
    void notify.sendPushNotification(r.applicantUserId, "Request open again", `"${job.title}" is open again. Your response is back with the poster.`, { jobId: job.id }, "JOB_SHORTLISTED");
  }
  return { cancelled: await prisma.supportRequest.findUnique({ where: { id: job.id } }), promoted: null, reopened: true };
}

type UndoRecord = { completed: boolean; prevSelected: string | null; closedApps: { id: string; status: string; applicationData: unknown }[]; closedInternal: { id: string; status: string }[] };

/** Undo for a Provider staffing acceptance (multi-slot): restores the slot and anything the confirmation closed. */
async function undoStaffingAcceptance(job: { id: string; title: string; postedByUserId: string; updatedAt: Date }, userId: string) {
  const app = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: userId } } });
  if (!app || offerStage(app) !== "CONFIRMED") throw new BadRequestError("This booking can no longer be undone.");
  const d = offerData(app);
  const at = typeof d.offerConfirmedAt === "string" ? new Date(d.offerConfirmedAt).getTime() : 0;
  const undo = d.undo as UndoRecord | undefined;
  if (!at || !undo) throw new BadRequestError("This booking can no longer be undone.");
  if (Date.now() - at > UNDO_WINDOW_MS) throw new BadRequestError("Undo is only available for 10 seconds.");
  if (job.updatedAt.getTime() - at > 2000) throw new BadRequestError("This booking changed after you accepted it, so it can't be undone.");
  const { offerConfirmedAt: _c, offerAcceptedAt: _a, undo: _u, ...rest } = d;
  await prisma.$transaction(async (tx) => {
    await tx.jobApplication.update({ where: { id: app.id }, data: { applicationData: rest as Prisma.InputJsonValue } });
    if (undo.completed) {
      await tx.supportRequest.update({ where: { id: job.id }, data: { status: "OPEN", workerConfirmedAt: null, selectedApplicantUserId: undo.prevSelected } });
      for (const c of undo.closedApps) {
        await tx.jobApplication.updateMany({ where: { id: c.id, status: "REQUEST_FILLED" }, data: { status: c.status as "INTERESTED" | "SHORTLISTED" | "SELECTED", applicationData: (c.applicationData ?? Prisma.JsonNull) as Prisma.InputJsonValue } });
      }
      for (const c of undo.closedInternal) {
        await tx.internalShiftOffer.updateMany({ where: { id: c.id, status: "EXPIRED" }, data: { status: c.status } });
      }
    } else if (undo.prevSelected === null) {
      await tx.supportRequest.update({ where: { id: job.id }, data: { selectedApplicantUserId: null } });
    }
  });
  void notify.sendPushNotification(job.postedByUserId, "Acceptance undone", `An acceptance for "${job.title}" was undone. The offer is open again until its deadline.`, { jobId: job.id }, "JOB_ASSIGNMENT_DECLINED");
  return prisma.supportRequest.findUnique({ where: { id: job.id }, select: JOB_WRITE_SELECT });
}

/** Acceptor undoes an acceptance within 10 seconds, only if nothing else changed the booking since. */
export async function undoAcceptance(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (isProviderStaffing(job!)) return undoStaffingAcceptance(job!, userId);
  if (job!.selectedApplicantUserId !== userId) throw new ForbiddenError("Only the person who accepted can undo it.");
  if (job!.status !== "ASSIGNED" || !job!.workerConfirmedAt) throw new BadRequestError("This booking can no longer be undone.");
  const confirmedAt = job!.workerConfirmedAt.getTime();
  if (Date.now() - confirmedAt > UNDO_WINDOW_MS) throw new BadRequestError("Undo is only available for 10 seconds.");
  // Guard: another action (a message, change request or edit) after acceptance blocks Undo.
  if (job!.updatedAt.getTime() - confirmedAt > 2000) throw new BadRequestError("This booking changed after you accepted it, so it can't be undone.");
  await prisma.$transaction([
    prisma.supportRequest.update({ where: { id: jobId }, data: { status: "OFFERED", workerConfirmedAt: null, assignedWorkerUserId: null } }),
    prisma.jobApplication.updateMany({ where: { jobId, status: "REQUEST_FILLED", updatedAt: { gte: new Date(confirmedAt - 2000) } }, data: { status: "INTERESTED" } }),
  ]);
  void notify.sendPushNotification(job!.postedByUserId, "Acceptance undone", `The acceptance for "${job!.title}" was undone. The offer is open again until its deadline.`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
  return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
}

/** Part D: the authorised Support Coordinator(s) for a request. The poster if a coordinator posted it; otherwise the
 *  coordinators connected to the participant who hold replacement or booking-confirmation rights. */
export async function authorisedCoordinatorIds(job: { postedByUserId: string; forParticipantUserId: string | null }): Promise<string[]> {
  const poster = await prisma.user.findUnique({ where: { id: job.postedByUserId }, select: { roles: { select: { role: true } } } });
  if (poster?.roles.some((r) => r.role === "COORDINATOR")) return [job.postedByUserId];
  if (!job.forParticipantUserId) return [];
  const connections = await prisma.coordinatorParticipantConnection.findMany({
    where: {
      participantUserId: job.forParticipantUserId,
      status: "ACCEPTED",
      OR: [{ canManageReplacements: true }, { canConfirmBookings: true }],
    },
    select: { coordinatorUserId: true },
  });
  return connections.map((c) => c.coordinatorUserId);
}

/** Part D: a Provider booking needs an assigned worker before it starts or attendance is recorded. */
async function assertProviderBookingStaffed(job: { id: string; assignedWorkerUserId: string | null; selectedApplicantUserId: string | null }): Promise<void> {
  if (job.assignedWorkerUserId || !job.selectedApplicantUserId) return;
  const app = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: job.selectedApplicantUserId } }, select: { applicantRole: true } });
  if (app?.applicantRole === "PROVIDER") throw new BadRequestError("Assign a worker to this booking first.");
}

// ─── Unassigned Provider booking alerts (booking flow spec, 11 Dec 2026) ──────
// A Provider booking with no worker assigned alerts the Provider AND the poster/Participant:
//   Non-Last-Minute: 1 hour before shift start.
//   Last Minute: 5 minutes before shift start.
// (Last Minute "nobody accepted" alert is sent when the team window lapses: expireWorkerWindows.)
// Sent once per booking, recorded on the Provider's application.
export const UNASSIGNED_ALERT_LEAD_MINUTES = { LAST_MINUTE: 5, OTHER: 60 } as const;

export async function remindUnassignedProviderBookings(now: Date = new Date()): Promise<number> {
  const bookings = await prisma.supportRequest.findMany({
    where: { status: "ASSIGNED", workerConfirmedAt: { not: null }, assignedWorkerUserId: null, selectedApplicantUserId: { not: null }, scheduledStartAt: { gt: now } },
    select: { id: true, title: true, urgency: true, postedByUserId: true, forParticipantUserId: true, scheduledStartAt: true, selectedApplicantUserId: true },
    take: 200,
  });
  let sent = 0;
  for (const b of bookings) {
    const leadMinutes = b.urgency === "LAST_MINUTE" ? UNASSIGNED_ALERT_LEAD_MINUTES.LAST_MINUTE : UNASSIGNED_ALERT_LEAD_MINUTES.OTHER;
    const minutesToStart = (b.scheduledStartAt.getTime() - now.getTime()) / 60000;
    if (minutesToStart > leadMinutes) continue;
    const providerId = b.selectedApplicantUserId!;
    const app = await prisma.jobApplication.findUnique({
      where: { jobId_applicantUserId: { jobId: b.id, applicantUserId: providerId } },
      select: { id: true, applicantRole: true, applicationData: true },
    });
    if (!app || app.applicantRole !== "PROVIDER") continue;
    const ad = (app.applicationData ?? {}) as Record<string, unknown>;
    if (typeof ad.pickedAt === "string" && !ad.bookingReleasedAt) continue; // still inside the poster's Undo time
    if (ad.unassignedAlertSentAt) continue;
    await prisma.jobApplication.update({
      where: { id: app.id },
      data:  { applicationData: { ...ad, unassignedAlertSentAt: now.toISOString() } as Prisma.InputJsonValue },
    });
    void notify.sendPushNotification(providerId, "Assign a worker", `Assign a worker to "${b.title}" before the shift starts.`, { jobId: b.id }, "JOB_ASSIGNED");
    const participantFacing = [b.postedByUserId, b.forParticipantUserId, ...(await authorisedCoordinatorIds(b))].filter((x): x is string => !!x && x !== providerId);
    for (const userId of [...new Set(participantFacing)]) {
      void notify.sendPushNotification(userId, "Provider has not assigned a worker yet", `"${b.title}" has no worker assigned yet. The Provider has been told to assign one before the shift starts.`, { jobId: b.id }, "JOB_ASSIGNED");
    }
    sent++;
  }
  return sent;
}

// ─── Booking flow v3 Part F: raise a concern with the Provider ────────────────

export async function raiseConcern(jobId: string, userId: string, input: { category: "WORKER" | "TIMING" | "SAFETY" | "OTHER"; message: string }) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  const providerId = job!.selectedApplicantUserId;
  const booked = providerId
    ? await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: providerId } }, select: { applicantRole: true } })
    : null;
  if (job!.status !== "ASSIGNED" || !job!.workerConfirmedAt || booked?.applicantRole !== "PROVIDER" || !providerId) {
    throw new BadRequestError("Concerns can be raised on a confirmed Provider booking.");
  }
  const isParticipant = job!.forParticipantUserId === userId;
  const isPoster = job!.postedByUserId === userId;
  const isCoordinator = (await authorisedCoordinatorIds(job!)).includes(userId);
  if (!isParticipant && !isPoster && !isCoordinator) throw new ForbiddenError("Only the participant or the authorised Support Coordinator can raise a concern.");

  // Posted into the poster side's thread with this Provider, so other responders never see it.
  const message = await prisma.jobMessage.create({
    data: { jobId, senderUserId: userId, body: input.message, counterpartUserId: providerId, concernCategory: input.category },
    include: { sender: { select: { id: true, name: true, avatarUrl: true } } },
  });
  const admins = await prisma.providerAdministrator.findMany({ where: { providerUserId: providerId, status: "ACTIVE" }, select: { userId: true } });
  const label = { WORKER: "Worker", TIMING: "Timing", SAFETY: "Safety", OTHER: "Other" }[input.category];
  for (const recipient of [...new Set([providerId, ...admins.map((a) => a.userId)])]) {
    void notify.sendPushNotification(recipient, `Concern raised: ${label}`, `A concern was raised about "${job!.title}".`, { jobId }, "NEW_MESSAGE");
  }
  // SAFETY concerns also offer the existing incident flow in the UI.
  return { message, offerIncidentReport: input.category === "SAFETY" };
}

// ─── Accept offer (worker/provider accepts = booking confirmed) ──────────────
//
// 3-step flow (client demos, 18 Nov 2026): Job posted → Offer made (selectApplicant) → Offer accepted (here).
// Acceptance confirms the booking immediately; the poster does not confirm again.
// - An independent worker accepts personally.
// - A Provider must choose an eligible, available employee it is authorised to roster in the same step. That
//   employee is notified of the confirmed assignment and does not accept separately.
// Clashes are checked now, and an expired offer can't be accepted.

/** Start of the agreed offer (Part C). Null when the response carries no offer terms, so the posted start applies. */
export function offerStartOf(app: { applicationData: unknown } | null | undefined): Date | null {
  const t = offerTermsOf(app);
  return t ? new Date(t.startAt) : null;
}

export function offerRespondBy(job: { status: JobStatus; selectedAt: Date | null; scheduledStartAt: Date; workerConfirmedAt: Date | null }, offerStart?: Date | null): Date | null {
  if (job.status !== "OFFERED" || !job.selectedAt) return null;
  return offerDeadline(job.selectedAt, offerStart ?? job.scheduledStartAt);
}

/** Employees a Provider can roster onto this request, best match first. */
export async function listRosterableWorkers(jobId: string, providerId: string, scope?: AssignScope) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== providerId) throw new ForbiddenError("Only the Provider this offer was sent to can see its eligible workers.");
  const team = await prisma.user.findMany({
    where: { parentUserId: providerId, status: "ACTIVE", roles: { some: { role: "SUPPORT_WORKER" } } },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  // M2: Branch Manager and Workforce only see workers linked to their branches as eligible.
  const linkedIds = scope && !scope.allBranches
    ? new Set((await prisma.providerWorkerLink.findMany({
        where: { providerUserId: providerId, removedAt: null, branchId: { in: scope.branchIds } },
        select: { workerUserId: true },
      })).map((l) => l.workerUserId))
    : null;
  const rows = await Promise.all(team.map(async (w) => {
    const reasons: string[] = [];
    if (linkedIds && !linkedIds.has(w.id)) reasons.push("Not linked to one of your branches");
    const missing = await missingRequiredDocs(w.id, "SUPPORT_WORKER");
    if (missing.length) reasons.push(`Documents needed: ${missing.join("; ")}`);
    try { await assertWorkerFreeAndEligible(w.id, "SUPPORT_WORKER", job!, w.name); }
    catch (e) { reasons.push(e instanceof Error ? e.message : "Not eligible"); }
    return { id: w.id, name: w.name, eligible: reasons.length === 0, reasons };
  }));
  rows.sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.name.localeCompare(b.name));
  return { workers: rows, bestMatchId: rows.find((r) => r.eligible)?.id ?? null, respondBy: offerRespondBy(job!) };
}

export async function confirmAssignment(jobId: string, userId: string, input: { workerUserId?: string; rosterAuthorityConfirmed?: boolean; handoverConfirmed?: boolean } = {}, scope?: AssignScope, opts: { pickedByPoster?: boolean } = {}) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (isProviderStaffing(job!) && job!.status === "OPEN") {
    const accepted = await acceptProviderOffer(job!, userId);
    await pauseSchedulesOnBooking(userId);
    return accepted;
  }
  // A managed worker can't accept for themselves — the selected provider accepts on their behalf (route blocks MANAGED callers).
  if (job!.selectedApplicantUserId !== userId) {
    throw new ForbiddenError("Only the person or Provider this offer was sent to can accept it");
  }
  if (job!.workerConfirmedAt) throw new ConflictError("This booking is already confirmed.");
  if (job!.status !== "OFFERED") throw new BadRequestError("This offer is no longer open.");
  // Part C: the accepted terms (hours, rate) are the offer's; the clash and deadline checks use them.
  const offerApp = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: userId } } });
  const agreed = offerTermsOf(offerApp);
  const offerJob = agreed ? { ...job!, scheduledStartAt: new Date(agreed.startAt), scheduledEndAt: new Date(agreed.endAt) } : job!;
  if (offerJob.scheduledStartAt <= new Date()) throw new BadRequestError("This shift has already started.");
  // A poster's pick has no response window (it's final), so the offer deadline only applies to sent offers.
  if (!opts.pickedByPoster && job!.selectedAt && offerDeadline(job!.selectedAt, offerJob.scheduledStartAt) <= new Date()) {
    await expireOffer(job!);
    throw new BadRequestError(OFFER_EXPIRED_MESSAGE);
  }

  const acceptor = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, roles: { select: { role: true } } } });
  // Part C: the Provider path is chosen by the role the person applied with (falls back to their roles without a response).
  const isProvider = offerApp ? offerApp.applicantRole === "PROVIDER" : !!acceptor?.roles.some((r) => r.role === "PROVIDER");
  let assignedWorkerUserId: string | null = job!.assignedWorkerUserId;
  let workerName: string | null = null;

  if (isProvider) {
    await assertNdiaEligible(userId, offerJob);
    // The Provider takes the shift for a branch: that branch's hours and unavailability apply.
    await assertWorkerFreeAndEligible(userId, "PROVIDER", offerJob, "This branch");
    // Part C: the worker is optional at accept. Naming one needs the roster and handover declarations.
    assignedWorkerUserId = null;
    if (input.workerUserId) {
      if (!input.rosterAuthorityConfirmed) throw new BadRequestError("Confirm you're authorised to roster this employee onto the shift.");
      if (!input.handoverConfirmed) throw new BadRequestError("Confirm the agreement, safety, handover and suitability steps are complete.");
      const worker = await prisma.user.findUnique({ where: { id: input.workerUserId }, include: { roles: true } });
      if (!worker) throw new NotFoundError("Worker not found");
      if (worker.parentUserId !== userId) throw new ForbiddenError("You can only assign an employee from your own team. Independent workers accept offers themselves.");
      await assertWorkerInAssignScope(userId, worker.id, scope, "That worker isn't linked to one of your branches, so you can't assign them.");
      if (!worker.roles.some((r) => r.role === "SUPPORT_WORKER")) throw new BadRequestError("That user is not a support worker");
      if (worker.status !== "ACTIVE") throw new BadRequestError("That worker's setup isn't finished yet — activate them from the Team page first.");
      const missingDocs = await missingRequiredDocs(worker.id, "SUPPORT_WORKER");
      if (missingDocs.length > 0) throw new ForbiddenError(`This worker can't be assigned until their documents are submitted: ${missingDocs.join("; ")}`);
      await assertWorkerFreeAndEligible(worker.id, "SUPPORT_WORKER", offerJob, worker.name);
      await assertEngagementReady(userId, worker.id, jobId);
      assignedWorkerUserId = worker.id;
      workerName = worker.name;
    }
  } else {
    await assertWorkerFreeAndEligible(userId, "SUPPORT_WORKER", offerJob, "You");
    await assertWorkerChecksReady(userId, jobId);
  }

  const [updated] = await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: jobId },
      // Part C: copy the offer's final terms onto the booking.
      data:  {
        status: "ASSIGNED", workerConfirmedAt: new Date(), assignedWorkerUserId, featuredUntil: null,
        ...(agreed ? { scheduledStartAt: offerJob.scheduledStartAt, scheduledEndAt: offerJob.scheduledEndAt, totalHours: agreed.hours } : {}),
        ...(agreed && agreed.rate != null ? { budgetPerHour: agreed.rate } : {}),
      },
      select: JOB_WRITE_SELECT,
    }),
    // SW doc Window 27 "Request filled" — the other applicants weren't personally rejected; the request was filled.
    prisma.jobApplication.updateMany({
      where: { jobId, applicantUserId: { not: userId }, status: { in: ["INTERESTED", "SHORTLISTED"] } },
      data:  { status: "REQUEST_FILLED" },
    }),
  ]);

  // Keep the posted terms so a reopen (or the poster's Undo) can put them back after the agreed rate replaced them.
  if (offerApp && ((agreed && agreed.rate != null) || opts.pickedByPoster)) {
    const { bookingReleasedAt: _r, pickUndoneAt: _u, ...ad } = (offerApp.applicationData ?? {}) as Record<string, unknown>;
    if (agreed && agreed.rate != null) ad.postedRate = job!.budgetPerHour == null ? null : Number(job!.budgetPerHour);
    if (opts.pickedByPoster) {
      ad.pickedAt = new Date().toISOString();
      ad.preBooking = {
        scheduledStartAt: job!.scheduledStartAt.toISOString(),
        scheduledEndAt:   job!.scheduledEndAt.toISOString(),
        totalHours:       job!.totalHours == null ? null : Number(job!.totalHours),
        featuredUntil:    job!.featuredUntil ? job!.featuredUntil.toISOString() : null,
      };
    }
    await prisma.jobApplication.update({ where: { id: offerApp.id }, data: { applicationData: ad as Prisma.InputJsonValue } });
  }

  // Poster's pick of a Provider: nothing goes out until the Undo time has passed (releaseProviderPick).
  if (opts.pickedByPoster) return updated;

  await pauseSchedulesOnBooking(assignedWorkerUserId ?? userId);
  sendBookingConfirmedNotices(job!, userId, acceptor?.name ?? null, assignedWorkerUserId, workerName, false);

  return updated;
}

function sendBookingConfirmedNotices(
  job: { id: string; title: string; postedByUserId: string; forParticipantUserId: string | null },
  userId: string, acceptorName: string | null, assignedWorkerUserId: string | null, workerName: string | null, pickedByPoster: boolean,
) {
  const jobId = job.id;
  const who = workerName ? `${acceptorName ?? "The Provider"} (${workerName} attending)` : acceptorName ?? "Your selected worker";
  void notify.sendPushNotification(
    job.postedByUserId,
    pickedByPoster ? "Booking confirmed" : "Offer accepted — booking confirmed",
    pickedByPoster
      ? `"${job.title}" is booked with ${who}. Full details are now shared.`
      : `${who} accepted "${job.title}". The booking is confirmed and full details are now shared.`,
    { jobId },
    "JOB_ASSIGNMENT_CONFIRMED",
  );
  if (job.forParticipantUserId && job.forParticipantUserId !== job.postedByUserId) {
    void notify.sendPushNotification(job.forParticipantUserId, "Support confirmed", `Your support for "${job.title}" is confirmed${workerName ? ` — ${workerName} will attend` : ""}.`, { jobId }, "JOB_ASSIGNMENT_CONFIRMED");
  }
  if (assignedWorkerUserId && assignedWorkerUserId !== userId) {
    void notify.sendPushNotification(assignedWorkerUserId, "You've been assigned to a confirmed shift", `${acceptorName ?? "Your Provider"} assigned you to "${job.title}".`, { jobId }, "JOB_ASSIGNED");
  }
  void prisma.jobApplication.findMany({ where: { jobId, status: "REQUEST_FILLED" }, select: { applicantUserId: true } })
    .then((others) => Promise.all(others.map((o) => notify.sendPushNotification(
      o.applicantUserId,
      "This request has been filled",
      `Thank you for responding to "${job.title}". It has now been filled by someone else — we'll keep showing you suitable requests.`,
      { jobId },
      "REQUEST_FILLED",
    ))))
    .catch((err) => console.error("[accept] filled notices failed:", err));
}

/** Marks a Provider pick as released or undone. Only one of the two can ever win for a pick. */
async function claimPickFlag(appId: string, flag: "bookingReleasedAt" | "pickUndoneAt"): Promise<boolean> {
  const n = await prisma.$executeRaw`
    UPDATE "JobApplication"
    SET "applicationData" = COALESCE("applicationData", '{}'::jsonb) || jsonb_build_object(${flag}::text, ${new Date().toISOString()}::text)
    WHERE "id" = ${appId}
      AND NOT (COALESCE("applicationData", '{}'::jsonb) ?| ARRAY['bookingReleasedAt', 'pickUndoneAt'])`;
  return n === 1;
}

/**
 * After the poster's Undo time: tell everyone about the Provider booking and open the
 * Team window (per category). Runs from a timer at pick time, with the cron as a backup.
 */
export async function releaseProviderPick(jobId: string): Promise<boolean> {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job || job.status !== "ASSIGNED" || !job.selectedApplicantUserId) return false;
  const providerId = job.selectedApplicantUserId;
  const app = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: providerId } } });
  if (!app) return false;
  const ad = (app.applicationData ?? {}) as Record<string, unknown>;
  if (typeof ad.pickedAt !== "string" || ad.bookingReleasedAt || ad.pickUndoneAt) return false;
  if (Date.now() - new Date(ad.pickedAt).getTime() < UNDO_WINDOW_MS) return false;
  if (!(await claimPickFlag(app.id, "bookingReleasedAt"))) return false;

  const isProvider = app.applicantRole === "PROVIDER";
  await pauseSchedulesOnBooking(job.assignedWorkerUserId ?? providerId);
  // Only a Provider booking has a team window (per category: Last Minute 5 min, Urgent 10, Short Notice 30, Routine 60); a worker booking is done.
  if (isProvider && !job.assignedWorkerUserId) await openWorkerWindow(jobId).catch(() => undefined);
  const applicant = await prisma.user.findUnique({ where: { id: providerId }, select: { name: true } });
  sendBookingConfirmedNotices(job, providerId, applicant?.name ?? null, job.assignedWorkerUserId, null, true);
  void notify.sendPushNotification(
    providerId,
    "You've been booked",
    !isProvider || job.assignedWorkerUserId
      ? `You've been booked for "${job.title}".`
      : `You've been booked for "${job.title}". Your workers have time to accept it before you assign someone.`,
    { jobId },
    "JOB_ASSIGNED",
  );
  return true;
}

/** Cron backup for releaseProviderPick (e.g. the timer was lost in a server restart). */
export async function releaseDueProviderPicks(now: Date = new Date()): Promise<number> {
  const due = await prisma.supportRequest.findMany({
    where: {
      status: "ASSIGNED", selectedApplicantUserId: { not: null },
      selectedAt: { lte: new Date(now.getTime() - UNDO_WINDOW_MS), gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) },
    },
    select: { id: true },
    take: 200,
  });
  let released = 0;
  for (const j of due) {
    if (await releaseProviderPick(j.id).catch((err) => { console.error("[pick] release failed:", err); return false; })) released++;
  }
  return released;
}

/** Poster's Undo of a Provider pick, within the Undo time. Nothing was sent yet, so nobody is told. */
async function undoProviderPick(job: SupportRequest) {
  const providerId = job.selectedApplicantUserId;
  const app = providerId ? await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: providerId } } }) : null;
  const ad = (app?.applicationData ?? {}) as Record<string, unknown>;
  if (!app || typeof ad.pickedAt !== "string") throw new BadRequestError("This booking can no longer be undone.");
  if (Date.now() - new Date(ad.pickedAt).getTime() > UNDO_WINDOW_MS) throw new BadRequestError("Undo is only available for 15 seconds.");
  if (!(await claimPickFlag(app.id, "pickUndoneAt"))) throw new BadRequestError("This booking can no longer be undone.");

  const pre = (ad.preBooking ?? {}) as { scheduledStartAt?: string; scheduledEndAt?: string; totalHours?: number | null; featuredUntil?: string | null };
  await prisma.$transaction([
    prisma.supportRequest.update({
      where: { id: job.id },
      data: {
        status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null, workerConfirmedAt: null,
        ...("postedRate" in ad ? { budgetPerHour: ad.postedRate as number | null } : {}),
        ...(pre.scheduledStartAt && pre.scheduledEndAt ? { scheduledStartAt: new Date(pre.scheduledStartAt), scheduledEndAt: new Date(pre.scheduledEndAt), totalHours: pre.totalHours ?? null } : {}),
        ...("featuredUntil" in pre ? { featuredUntil: pre.featuredUntil ? new Date(pre.featuredUntil) : null } : {}),
      },
    }),
    prisma.jobApplication.update({ where: { id: app.id }, data: { status: "SHORTLISTED" } }),
    prisma.jobApplication.updateMany({ where: { jobId: job.id, status: "REQUEST_FILLED" }, data: { status: "INTERESTED" } }),
    prisma.internalShiftOffer.updateMany({ where: { jobId: job.id, status: { in: ["PENDING", "ACCEPTED", "CONFIRMED"] } }, data: { status: "CANCELLED" } }),
  ]);
}

/** Posted price to put back when a booking that used an agreed rate is reopened. */
async function postedRateRestore(jobId: string, userId: string | null): Promise<{ budgetPerHour?: number | null }> {
  if (!userId) return {};
  const app = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: userId } }, select: { applicationData: true } });
  const ad = (app?.applicationData ?? {}) as Record<string, unknown>;
  return "postedRate" in ad ? { budgetPerHour: ad.postedRate as number | null } : {};
}

/** "Offers to answer" (Support Worker dashboard, client guides 18 Nov 2026): live offers addressed to this user. */
export async function listMyOffers(userId: string) {
  const now = new Date();
  const card = { id: true, title: true, category: true, suburb: true, state: true, urgency: true, scheduledStartAt: true, scheduledEndAt: true, totalHours: true, budgetPerHour: true, selectedTasks: true, postedBy: { select: { name: true } } } as const;
  const [single, staffing] = await Promise.all([
    prisma.supportRequest.findMany({
      where: { selectedApplicantUserId: userId, status: "OFFERED", scheduledStartAt: { gt: now } },
      select: { ...card, selectedAt: true, applications: { where: { status: "SELECTED" }, select: { applicationData: true }, take: 1 } },
      orderBy: { scheduledStartAt: "asc" },
      take: 20,
    }),
    prisma.jobApplication.findMany({
      where: { applicantUserId: userId, status: "SELECTED", job: { status: "OPEN", scheduledStartAt: { gt: now } } },
      select: { applicationData: true, status: true, job: { select: card } },
      take: 20,
    }),
  ]);
  const out = [
    ...single.map(({ applications, ...j }) => ({ ...j, from: j.postedBy.name, respondBy: j.selectedAt ? offerDeadline(j.selectedAt, offerStartOf(applications[0]) ?? j.scheduledStartAt) : null })),
    ...staffing.filter((a) => offerStage(a) === "PENDING").map((a) => {
      const sent = offerData(a).offerSentAt;
      return { ...a.job, from: a.job.postedBy.name, respondBy: typeof sent === "string" ? offerDeadline(new Date(sent), a.job.scheduledStartAt) : null };
    }),
  ].filter((o) => !o.respondBy || o.respondBy > now);
  return out.map(({ postedBy: _p, selectedAt: _s, ...o }: Record<string, unknown> & { postedBy?: unknown; selectedAt?: unknown }) => ({
    ...o, budgetPerHour: o.budgetPerHour == null ? null : Number(o.budgetPerHour), respondBy: (o.respondBy as Date | null)?.toISOString() ?? null,
  }));
}

/** Decline any offer sent to you (one-tap from a notification). Works for single-worker and Provider staffing offers. */
export async function declineOffer(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (isProviderStaffing(job!) && job!.status === "OPEN") {
    const app = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: userId } } });
    if (!app || app.status !== "SELECTED" || offerStage(app) !== "PENDING") throw new BadRequestError("There's no open offer to decline.");
    await prisma.jobApplication.update({ where: { id: app.id }, data: { status: "DECLINED", applicationData: { ...offerData(app), offerDeclinedAt: new Date().toISOString() } as Prisma.InputJsonValue } });
    void notify.sendPushNotification(job!.postedByUserId, "Offer declined", `An offer for "${job!.title}" was declined. You can send it to someone else.`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
    return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
  }
  return declineAssignment(jobId, userId);
}

/** Returns an unanswered, expired offer to the poster so they can offer to someone else. */
async function expireOffer(job: { id: string; title: string; postedByUserId: string; selectedApplicantUserId: string | null }) {
  await prisma.$transaction([
    prisma.supportRequest.updateMany({
      where: { id: job.id, status: "OFFERED" },
      data:  { status: "OPEN", selectedApplicantUserId: null, selectedAt: null, assignedWorkerUserId: null },
    }),
    ...(job.selectedApplicantUserId ? [prisma.jobApplication.updateMany({
      where: { jobId: job.id, applicantUserId: job.selectedApplicantUserId, status: "SELECTED" },
      data:  { status: "SHORTLISTED" },
    })] : []),
  ]);
  void notify.sendPushNotification(job.postedByUserId, "Offer expired", `Your offer for "${job.title}" wasn't accepted in time. The request is open again — send a new offer.`, { jobId: job.id }, "JOB_ASSIGNMENT_DECLINED");
}

/** Cron: expire unanswered offers (single-worker requests and Provider staffing offers). */
export async function expireStaleOffers(now: Date = new Date()) {
  let expired = 0;
  const waiting = await prisma.supportRequest.findMany({
    where: { status: "OFFERED", selectedAt: { not: null } },
    select: { id: true, title: true, postedByUserId: true, selectedApplicantUserId: true, selectedAt: true, scheduledStartAt: true, applications: { where: { status: "SELECTED" }, select: { applicationData: true }, take: 1 } },
    take: 500,
  });
  for (const j of waiting) {
    if (offerDeadline(j.selectedAt!, offerStartOf(j.applications[0]) ?? j.scheduledStartAt) <= now) { await expireOffer(j); expired++; }
  }
  const staffing = await prisma.jobApplication.findMany({
    where: { status: "SELECTED", job: { status: "OPEN" } },
    select: { id: true, status: true, applicationData: true, applicantUserId: true, job: { select: { id: true, title: true, postedByUserId: true, scheduledStartAt: true } } },
    take: 1000,
  });
  for (const a of staffing) {
    if (offerStage(a) !== "PENDING") continue;
    const sent = offerData(a).offerSentAt;
    if (typeof sent !== "string" || offerIsLive(sent, a.job.scheduledStartAt, now)) continue;
    await prisma.jobApplication.update({ where: { id: a.id }, data: { status: "SHORTLISTED", applicationData: { ...offerData(a), offerExpiredAt: now.toISOString() } as Prisma.InputJsonValue } });
    void notify.sendPushNotification(a.job.postedByUserId, "Offer expired", `An offer for "${a.job.title}" wasn't accepted in time. You can send a new offer.`, { jobId: a.job.id }, "JOB_ASSIGNMENT_DECLINED");
    expired++;
  }
  return expired;
}

// ─── Start / Complete / Confirm ───────────────────────────────────────────────

export async function startJob(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId && job!.assignedWorkerUserId !== userId) {
    throw new ForbiddenError("Only the selected worker/provider can start this job");
  }
  if (job!.status !== "ASSIGNED") {
    throw new BadRequestError("This job can't be started yet — it needs to be assigned first.");
  }
  if (!job!.workerConfirmedAt) {
    throw new BadRequestError("Confirm the assignment before starting this job.");
  }
  await assertProviderBookingStaffed(job!);
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  { status: "IN_PROGRESS", startedAt: new Date() },
    select: JOB_WRITE_SELECT,
  });
  void notify.sendPushNotification(
    job!.postedByUserId, "Job started",
    `"${job!.title}" is now in progress`, { jobId }, "JOB_STARTED",
  );
  return updated;
}

// Worker demo "Confirm attendance": a note to the poster before check-in. Stored with who confirmed it, so it never
// carries over if the request is later given to someone else.
export async function confirmAttendance(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId && job!.assignedWorkerUserId !== userId) {
    throw new ForbiddenError("Only the selected worker/provider can confirm attendance");
  }
  if (job!.status !== "ASSIGNED" || !job!.workerConfirmedAt) {
    throw new BadRequestError("Attendance can be confirmed once the booking is accepted and before check-in.");
  }
  await assertProviderBookingStaffed(job!);
  const rec = (job!.completionRecord ?? {}) as Record<string, unknown>;
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  { completionRecord: { ...rec, attendance: { by: userId, at: new Date().toISOString() } } as Prisma.InputJsonValue },
    select: JOB_WRITE_SELECT,
  });
  const confirmer = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  void notify.sendPushNotification(
    job!.postedByUserId, "Attendance confirmed",
    `${confirmer?.name ?? "Your selected worker"} confirmed attendance for "${job!.title}"`, { jobId }, "JOB_STARTED",
  );
  return updated;
}

export async function completeJob(jobId: string, userId: string, record: CompleteJobInput = {}) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId && job!.assignedWorkerUserId !== userId) {
    throw new ForbiddenError("Only the assigned worker/provider can mark this job complete");
  }
  if (job!.status !== "IN_PROGRESS") {
    throw new BadRequestError("This job can't be marked complete yet — it hasn't been started.");
  }
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  {
      status: "COMPLETED", completedAt: new Date(),
      completionRecord: { ...((job!.completionRecord ?? {}) as Record<string, unknown>), ...record, submittedAt: new Date().toISOString() } as Prisma.InputJsonValue,
    },
    select: JOB_WRITE_SELECT,
  });
  void notify.sendPushNotification(
    job!.postedByUserId, "Job marked complete",
    `"${job!.title}" has been marked complete — please confirm`, { jobId }, "JOB_COMPLETED",
  );
  return updated;
}

// Window 41 — the worker's own paid / not-paid record. Shiftify does not process or verify support payments.
export async function setWorkerPaymentStatus(jobId: string, userId: string, paid: boolean) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId && job!.assignedWorkerUserId !== userId) {
    throw new ForbiddenError("Only the worker who delivered this support can record its payment status.");
  }
  if (!["COMPLETED", "CONFIRMED"].includes(job!.status)) {
    throw new BadRequestError("Payment status can be recorded once the support is completed.");
  }
  const rec = (job!.completionRecord ?? {}) as Record<string, unknown>;
  const next = { ...rec, paidAt: paid ? new Date().toISOString() : null };
  return prisma.supportRequest.update({
    where: { id: jobId }, data: { completionRecord: next as Prisma.InputJsonValue }, select: JOB_WRITE_SELECT,
  });
}

// Window 41 — completed support for the worker, bucketed by payment progress.
export async function listMyEarnings(userId: string) {
  const jobs = await prisma.supportRequest.findMany({
    where: { status: { in: ["COMPLETED", "CONFIRMED"] }, OR: [{ selectedApplicantUserId: userId }, { assignedWorkerUserId: userId }] },
    select: {
      id: true, title: true, category: true, status: true, scheduledStartAt: true, totalHours: true, budgetPerHour: true,
      fundingType: true, completedAt: true, completionRecord: true,
      postedBy: { select: { name: true } },
      invoices: { select: { id: true, sentAt: true, planManager: { select: { name: true } } } },
    },
    orderBy: { completedAt: "desc" },
    take: 200,
  });
  return {
    records: jobs.map((j) => {
      const rec = (j.completionRecord ?? {}) as Record<string, unknown>;
      const actualHours = rec.actualStart && rec.actualEnd
        ? Math.max(0, (new Date(String(rec.actualEnd)).getTime() - new Date(String(rec.actualStart)).getTime()) / 3_600_000 - Number(rec.breakMinutes ?? 0) / 60)
        : null;
      const hours = actualHours != null ? Math.round(actualHours * 100) / 100 : (j.totalHours != null ? Number(j.totalHours) : null);
      const rate = j.budgetPerHour != null ? Number(j.budgetPerHour) : null;
      const paid = !!rec.paidAt;
      const stage = paid ? "PAID" : rec.incident ? "ATTENTION" : j.invoices.length > 0 ? "INVOICED" : j.status === "CONFIRMED" ? "APPROVED" : "AWAITING_APPROVAL";
      return {
        id: j.id, title: j.title, category: j.category, supportDate: j.scheduledStartAt, hours, agreedRate: rate,
        amount: hours != null && rate != null ? Math.round(hours * rate * 100) / 100 : null,
        fundingType: j.fundingType, payer: j.postedBy?.name ?? null,
        paymentRoute: j.invoices[0]?.planManager?.name ? "Plan Manager: " + j.invoices[0].planManager.name : "Arranged directly with the payer",
        stage, paidAt: (rec.paidAt as string | null) ?? null, incident: !!rec.incident,
      };
    }),
  };
}

// Participant demo: "Question" a worker's completion report instead of accepting it. The record stays awaiting review
// (status unchanged) and the delivering worker/Provider is told what the participant raised.
export async function questionCompletion(jobId: string, posterId: string, note: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId && job!.forParticipantUserId !== posterId) throw new ForbiddenError("Only the requester can question this completion report");
  if (job!.status !== "COMPLETED") throw new BadRequestError("There is no completion report to review.");
  const text = (note ?? "").trim();
  if (!text) throw new BadRequestError("Explain the issue for review.");
  if (text.length > 2000) throw new BadRequestError("Keep the explanation under 2000 characters.");
  const record = (job!.completionRecord && typeof job!.completionRecord === "object" && !Array.isArray(job!.completionRecord)) ? job!.completionRecord as Record<string, unknown> : {};
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data: { completionRecord: { ...record, participantQuery: { note: text, at: new Date().toISOString() } } as Prisma.InputJsonValue },
    select: JOB_WRITE_SELECT,
  });
  for (const uid of [job!.assignedWorkerUserId, job!.selectedApplicantUserId].filter((x, i, a): x is string => !!x && a.indexOf(x) === i)) {
    void notify.sendPushNotification(uid, "Completion report questioned", `The requester questioned the completion report for "${job!.title}". Open the request to see what they raised.`, { jobId }, "JOB_COMPLETED");
  }
  return updated;
}

export async function confirmJob(jobId: string, posterId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) {
    throw new ForbiddenError("Only the poster can confirm job completion");
  }
  if (job!.status !== "COMPLETED") {
    throw new BadRequestError("This job can't be confirmed yet — it hasn't been marked complete.");
  }
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  { status: "CONFIRMED", confirmedAt: new Date() },
    select: JOB_WRITE_SELECT,
  });
  const recipientId = job!.assignedWorkerUserId ?? job!.selectedApplicantUserId;
  if (recipientId) {
    // #66 — reliability counter: completed job credited to the assigned party
    await Promise.all([
      (prisma as any).workerProfile.updateMany({ where: { userId: recipientId }, data: { totalCompleted: { increment: 1 } } }),
      (prisma as any).providerProfile.updateMany({ where: { userId: recipientId }, data: { totalCompleted: { increment: 1 } } }),
    ]);
    void notify.sendPushNotification(
      recipientId, "Job confirmed",
      `"${job!.title}" has been confirmed by the poster`, { jobId }, "JOB_CONFIRMED",
    );
  }
  return updated;
}

// ─── Meet-and-greet (SW doc Window 29) ────────────────────────────────────────

export async function proposeMeetAndGreet(jobId: string, userId: string, input: ProposeMeetAndGreetInput) {
  const job = await prisma.supportRequest.findUnique({
    where:   { id: jobId },
    include: { applications: { select: { applicantUserId: true } } },
  });
  requireJob(job, jobId);
  const isParty =
    job!.postedByUserId          === userId ||
    job!.selectedApplicantUserId === userId ||
    job!.assignedWorkerUserId    === userId ||
    job!.applications.some((a) => a.applicantUserId === userId);
  if (!isParty) throw new ForbiddenError("You don't have access to this job's meet-and-greet.");
  // SW doc Window 29 — the optional introduction is for Short Notice or Routine arrangements only.
  if (job!.urgency !== "SHORT_NOTICE" && job!.urgency !== "ROUTINE") {
    throw new BadRequestError("A meet-and-greet is only available for Short Notice or Routine requests.");
  }

  const meetAndGreet = await prisma.meetAndGreet.create({
    data: {
      jobId,
      proposedByUserId: userId,
      type:             input.type,
      proposedTimes:    input.proposedTimes as Prisma.InputJsonValue,
      location:         input.location ?? null,
      cost:             input.cost,
      topics:           (input.topicsNote ? [input.topicsNote] : input.topics) as Prisma.InputJsonValue | undefined,
    },
  });

  const recipientId = job!.postedByUserId === userId
    ? (job!.selectedApplicantUserId ?? job!.assignedWorkerUserId)
    : job!.postedByUserId;
  if (recipientId) {
    void notify.sendPushNotification(
      recipientId, "Meet-and-greet proposed",
      `A meet-and-greet was proposed for "${job!.title}"`, { jobId }, "MEET_AND_GREET_PROPOSED",
    );
  }

  return meetAndGreet;
}

export async function respondToMeetAndGreet(meetAndGreetId: string, userId: string, input: RespondMeetAndGreetInput) {
  const mag = await prisma.meetAndGreet.findUnique({
    where:   { id: meetAndGreetId },
    include: { job: { select: { id: true, title: true, postedByUserId: true, selectedApplicantUserId: true, assignedWorkerUserId: true } } },
  });
  if (!mag) throw new NotFoundError("We couldn't find that meet-and-greet proposal.");
  if (mag.proposedByUserId === userId) throw new ForbiddenError("You can't respond to your own proposal.");
  if (mag.status !== "PROPOSED") throw new BadRequestError("This meet-and-greet has already been responded to.");

  const isParty =
    mag.job.postedByUserId          === userId ||
    mag.job.selectedApplicantUserId === userId ||
    mag.job.assignedWorkerUserId    === userId;
  if (!isParty) throw new ForbiddenError("You don't have access to this meet-and-greet.");

  if (input.action === "CONFIRM" && !input.confirmedTime) {
    throw new BadRequestError("Choose one of the proposed times to confirm.");
  }

  const updated = await prisma.meetAndGreet.update({
    where: { id: meetAndGreetId },
    data: {
      status:        input.action === "CONFIRM" ? "CONFIRMED" : "DECLINED",
      confirmedTime: input.action === "CONFIRM" ? new Date(input.confirmedTime!) : null,
    },
  });

  void notify.sendPushNotification(
    mag.proposedByUserId,
    input.action === "CONFIRM" ? "Meet-and-greet confirmed" : "Meet-and-greet declined",
    `Your meet-and-greet proposal for "${mag.job.title}" was ${input.action === "CONFIRM" ? "confirmed" : "declined"}.`,
    { jobId: mag.job.id },
    "MEET_AND_GREET_RESPONDED",
  );

  return updated;
}

// ─── Worker requests a change (SW doc Window 34) ──────────────────────────────

export async function requestJobChange(jobId: string, userId: string, input: CreateChangeRequestInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== userId && job!.assignedWorkerUserId !== userId) {
    throw new ForbiddenError("Only the selected worker/provider can request a change.");
  }

  const changeRequest = await prisma.jobChangeRequest.create({
    data: {
      jobId,
      requestedByUserId: userId,
      changeType:        input.changeType,
      reason:            input.reason ?? null,
      alternative:       input.alternative as Prisma.InputJsonValue,
    },
  });

  void notify.sendPushNotification(
    job!.postedByUserId, "Change requested",
    `A change was requested for "${job!.title}"`, { jobId }, "JOB_CHANGE_REQUESTED",
  );

  return changeRequest;
}

export async function respondToJobChange(changeRequestId: string, posterId: string, input: RespondChangeRequestInput) {
  const cr = await prisma.jobChangeRequest.findUnique({
    where:   { id: changeRequestId },
    include: { job: { select: { id: true, title: true, postedByUserId: true } } },
  });
  if (!cr) throw new NotFoundError("We couldn't find that change request.");
  if (cr.job.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can respond to this change request.");
  if (cr.status !== "PENDING") throw new BadRequestError("This change request has already been responded to.");

  const updated = await prisma.jobChangeRequest.update({
    where: { id: changeRequestId },
    data:  { status: input.action === "ACCEPT" ? "ACCEPTED" : "REJECTED", respondedAt: new Date() },
  });

  void notify.sendPushNotification(
    cr.requestedByUserId,
    input.action === "ACCEPT" ? "Change request accepted" : "Change request declined",
    `Your requested change for "${cr.job.title}" was ${input.action === "ACCEPT" ? "accepted" : "declined"}.`,
    { jobId: cr.job.id },
    "JOB_CHANGE_RESPONDED",
  );

  return updated;
}

// ─── My Connections (SW doc Window 27) ────────────────────────────────────────
// Tabs: New / Connected / Discussing / Awaiting initiator decision / Confirmed /
// Not proceeding / Withdrawn / Request filled. "New" is a pending JobInvite —
// the worker hasn't Connected yet. The rest map onto ApplicationStatus, with
// Connected vs Discussing derived from whether the job has any messages yet —
// there's no separate stored state for "conversation started".

export async function listMyConnections(userId: string) {
  const [invites, applications] = await Promise.all([
    prisma.jobInvite.findMany({
      where:   { invitedUserId: userId, status: "PENDING" },
      include: { job: { select: { ...JOB_SUMMARY_SELECT, postedBy: { select: { name: true } } } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.jobApplication.findMany({
      where:   { applicantUserId: userId },
      include: {
        job: {
          select: {
            ...JOB_SUMMARY_SELECT,
            postedBy: { select: { name: true } },
            _count:   { select: { messages: true } },
          },
        },
      },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  const tabs = {
    new:              invites as unknown[],
    connected:        [] as unknown[],
    discussing:       [] as unknown[],
    awaitingDecision: [] as unknown[],
    confirmed:        [] as unknown[],
    notProceeding:    [] as unknown[],
    withdrawn:        [] as unknown[],
    requestFilled:    [] as unknown[],
  };

  for (const app of applications) {
    const hasMessages = app.job._count.messages > 0;
    if (app.status === "INTERESTED") {
      (hasMessages ? tabs.discussing : tabs.connected).push(app);
    } else if (app.status === "SHORTLISTED") {
      tabs.awaitingDecision.push(app);
    } else if (app.status === "SELECTED") {
      tabs.confirmed.push(app);
    } else if (app.status === "DECLINED") {
      tabs.notProceeding.push(app);
    } else if (app.status === "WITHDRAWN") {
      tabs.withdrawn.push(app);
    } else if (app.status === "REQUEST_FILLED") {
      tabs.requestFilled.push(app);
    }
  }

  return tabs;
}

// ─── Close connection (SW doc Window 38) ───────────────────────────────────────
// A lightweight marketplace-outcome tag, independent of job.status — explicitly
// NOT proof of delivery or payment approval (§17). Poster-only.

// "Mark filled externally" / "Record external connection": the poster arranged the support outside
// Shiftify. The request closes, waiting responses are told, and the note stays private to the poster.
export const FILLED_EXTERNALLY = "FILLED_EXTERNALLY";
// Closing reasons carrying a note that only the poster may read.
const PRIVATE_CLOSE_CATEGORIES = [FILLED_EXTERNALLY, "PM_CANCELLED", "PM_SERVICE_GAP"];

export async function markFilledExternally(jobId: string, posterId: string, note: string) {
  return closeOpenRequest(jobId, posterId, { outcome: "NOT_PROCEEDING", category: FILLED_EXTERNALLY, note });
}

export async function closeOpenRequest(
  jobId: string,
  posterId: string,
  close: { outcome: "NOT_PROCEEDING" | "CANCELLED" | "UNFILLED"; category: string; note: string },
) {
  const job = await prisma.supportRequest.findUnique({
    where:   { id: jobId },
    include: { applications: { select: { applicantUserId: true, status: true } } },
  });
  requireJob(job, jobId);
  if (job!.postedByUserId !== posterId) throw new ForbiddenError("Only the poster can close this request");
  await assertCoordinatorJobPermission(job!, posterId, "canConfirmBookings");
  if (job!.status !== "OPEN" || job!.selectedApplicantUserId) {
    throw new BadRequestError("Only a live request without an offer or confirmed support can be closed this way. Withdraw the offer or cancel instead.");
  }

  const now = new Date();
  // Status and "no offer" are repeated in the filter so a simultaneous offer is never overwritten.
  const { count } = await prisma.supportRequest.updateMany({
    where: { id: jobId, status: "OPEN", selectedApplicantUserId: null },
    data: {
      status:               "CANCELLED",
      cancelledAt:          now,
      cancelledByUserId:    posterId,
      closedOutcome:        close.outcome,
      closedReasonCategory: close.category,
      closedFeedback:       close.note,
      closedAt:             now,
    },
  });
  if (count === 0) throw new BadRequestError("This request has just changed. Refresh and try again.");

  for (const a of job!.applications.filter((x) => ["INTERESTED", "SHORTLISTED"].includes(x.status))) {
    void notify.sendPushNotification(
      a.applicantUserId,
      "Request closed",
      `"${job!.title}" has been closed by the poster and is no longer taking responses.`,
      { jobId },
      "JOB_CANCELLED",
    );
  }
  return prisma.supportRequest.findUnique({ where: { id: jobId }, select: JOB_WRITE_SELECT });
}

export async function closeConnection(jobId: string, posterId: string, input: CloseConnectionInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  // The poster, or the worker/provider connected to this request (SW v3.0 Window 38),
  // may record the marketplace outcome.
  const isConnectedWorker = job!.selectedApplicantUserId === posterId || job!.assignedWorkerUserId === posterId;
  if (job!.postedByUserId !== posterId && !isConnectedWorker) {
    throw new ForbiddenError("Only the poster or the connected worker can close this connection");
  }

  return prisma.supportRequest.update({
    where: { id: jobId },
    data: {
      closedOutcome:        input.outcome,
      closedReasonCategory: input.reasonCategory ?? null,
      closedFeedback:       input.feedback ?? null,
      closedAt:             new Date(),
    },
    select: JOB_WRITE_SELECT,
  });
}

// ─── Save / hide (SW doc Windows 16-17) ─────────────────────────────────────────

export async function bookmarkJob(jobId: string, workerId: string, input: BookmarkJobInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  return prisma.jobBookmark.upsert({
    where:  { workerUserId_jobId: { workerUserId: workerId, jobId } },
    create: { workerUserId: workerId, jobId, saved: input.saved ?? true, hidden: input.hidden ?? false },
    update: {
      ...(input.saved  !== undefined ? { saved: input.saved }   : {}),
      ...(input.hidden !== undefined ? { hidden: input.hidden } : {}),
    },
  });
}

export async function removeBookmark(jobId: string, workerId: string) {
  await prisma.jobBookmark.deleteMany({ where: { workerUserId: workerId, jobId } });
  return { ok: true };
}

// ─── Running late / private note (SW doc Window 33) ────────────────────────────
// "Running late" is a one-tap notice to the poster — not a GPS check-in.

export async function notifyRunningLate(jobId: string, workerId: string, input: NotifyRunningLateInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== workerId && job!.assignedWorkerUserId !== workerId) {
    throw new ForbiddenError("Only the assigned worker/provider can send a running-late notice");
  }
  const updated = await prisma.supportRequest.update({
    where: { id: jobId },
    data:  { runningLateNotifiedAt: new Date(), runningLateMinutes: input.minutesLate },
    select: JOB_WRITE_SELECT,
  });
  void notify.sendPushNotification(
    job!.postedByUserId, "Worker running late",
    `Your worker for "${job!.title}" is running about ${input.minutesLate} minutes late.`,
    { jobId }, "JOB_RUNNING_LATE",
  );
  return updated;
}

export async function saveWorkerNote(jobId: string, workerId: string, input: SaveWorkerNoteInput) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (job!.selectedApplicantUserId !== workerId && job!.assignedWorkerUserId !== workerId) {
    throw new ForbiddenError("Only the assigned worker/provider can save a note for this job");
  }
  return prisma.supportRequest.update({
    where: { id: jobId },
    data:  { workerPrivateNote: input.note },
    select: JOB_WRITE_SELECT_WITH_NOTE,
  });
}

// ─── Messages ─────────────────────────────────────────────────────────────────

// A thread is one pair: the poster side (poster / participant) and ONE responder
// (applicant, selected provider or assigned worker). Responders only ever see their own pair.
async function resolveMessageThread(jobId: string, userId: string, requested?: string) {
  const job = await prisma.supportRequest.findUnique({
    where:   { id: jobId },
    include: { applications: { select: { applicantUserId: true } } },
  });
  requireJob(job, jobId);
  const responders = new Set<string>([
    ...job!.applications.map((a) => a.applicantUserId),
    ...(job!.selectedApplicantUserId ? [job!.selectedApplicantUserId] : []),
    ...(job!.assignedWorkerUserId ? [job!.assignedWorkerUserId] : []),
  ]);
  const posterSide = job!.postedByUserId === userId || job!.forParticipantUserId === userId;
  if (posterSide) {
    if (requested && !responders.has(requested)) {
      throw new BadRequestError("That person is not a responder on this request.");
    }
    const sole = responders.size === 1 ? [...responders][0] : undefined;
    return { job: job!, posterSide, counterpartUserId: requested ?? job!.selectedApplicantUserId ?? sole ?? undefined };
  }
  if (!responders.has(userId)) throw new ForbiddenError("You don't have access to this job's messages.");
  return { job: job!, posterSide, counterpartUserId: userId };
}

// Thread party check (approved D-d / F1): the caller must be on the request in some way. Non-party sees 404.
async function assertThreadParty(job: { id: string; postedByUserId: string; forParticipantUserId: string | null; selectedApplicantUserId: string | null; assignedWorkerUserId: string | null }, userId: string) {
  const isParty =
    job.postedByUserId === userId ||
    job.forParticipantUserId === userId ||
    job.selectedApplicantUserId === userId ||
    job.assignedWorkerUserId === userId ||
    !!(await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: job.id, applicantUserId: userId } }, select: { id: true } }));
  if (!isParty) throw new NotFoundError("Job not found");
}

export async function sendMessage(jobId: string, senderId: string, input: SendMessageInput) {
  const { job, counterpartUserId, posterSide } = await resolveMessageThread(jobId, senderId, input.counterpartUserId);
  if (!counterpartUserId) {
    throw new BadRequestError("Choose which responder this message is for (counterpartUserId).");
  }
  // D-d: a declined or withdrawn applicant keeps read access to its history but cannot send new messages.
  if (!posterSide) {
    const own = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: senderId } }, select: { status: true } });
    if (own && ["DECLINED", "WITHDRAWN"].includes(own.status)) {
      throw new ForbiddenError("This application is closed. You can still read this conversation, but you can't send new messages.");
    }
  }
  await assertCoordinatorJobPermission(job, senderId, "canMessage");

  // SW doc Window 44 — a party who blocked messages from this sender stops
  // the message before it's created, not just hidden from their own view.
  // Only the two sides of THIS thread are checked, not every applicant.
  const partyIds = [job.postedByUserId, job.forParticipantUserId, counterpartUserId]
    .filter((id): id is string => !!id);
  if (await isBlockedFromMessaging(senderId, partyIds)) {
    throw new ForbiddenError("You can't message this conversation — a participant has blocked you.");
  }

  return prisma.jobMessage.create({
    data: { jobId, senderUserId: senderId, body: input.body, counterpartUserId },
    include: { sender: { select: { id: true, name: true, avatarUrl: true } } },
  });
}

export async function getMessages(jobId: string, userId: string, withUserId?: string, activeRole?: UserRole) {
  const { counterpartUserId, posterSide } = await resolveMessageThread(jobId, userId, withUserId);
  // F2 / D-c: a Provider poster never gets every applicant's conversation in one response. One pair per request.
  if (posterSide && activeRole === "PROVIDER" && !withUserId) {
    throw new BadRequestError("Choose which applicant this conversation is with (counterpartUserId).");
  }
  // Poster side with no single responder picked sees its own conversations side by side
  // (each message carries counterpartUserId). A responder is always limited to their own pair.
  const where = !posterSide || counterpartUserId
    ? { jobId, counterpartUserId }
    : { jobId };
  const msgs = await prisma.jobMessage.findMany({
    where,
    orderBy: { createdAt: "asc" },
    include: { sender: { select: { id: true, name: true, avatarUrl: true } } },
  });
  // Additive: Web pages read a flat senderName, matching the thread list's lastMessage shape.
  return msgs.map((m) => ({ ...m, senderName: m.sender.name }));
}

// Messages a user may see: the poster side sees every pair on its job; anyone else only their own pair.
function visibleMessageWhere(userId: string) {
  return {
    OR: [
      { counterpartUserId: userId },
      { job: { postedByUserId: userId } },
      { job: { forParticipantUserId: userId } },
    ],
  };
}

// ─── Message thread state (unread / archive) ───────────────────────────────────
// Additive to JobMessage — a thread IS a job's messages, this just tracks
// per-user read/archive state on top. Never gates send/receive.

export async function markThreadRead(jobId: string, userId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  await assertThreadParty(job!, userId);
  return prisma.jobMessageThreadState.upsert({
    where:  { userId_jobId: { userId, jobId } },
    create: { userId, jobId, lastReadAt: new Date() },
    update: { lastReadAt: new Date() },
  });
}

export async function archiveThread(jobId: string, userId: string, archived: boolean) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  await assertThreadParty(job!, userId);
  return prisma.jobMessageThreadState.upsert({
    where:  { userId_jobId: { userId, jobId } },
    create: { userId, jobId, archived },
    update: { archived },
  });
}

// GET /jobs/messages/threads — the messages inbox. Reuses the same
// role-scoping as listMyJobs (a thread only exists on a job you're already a
// party to) and enriches each job with its last message, unread count, and
// archive state, so the Web inbox no longer needs an N+1 fetch per job.
export async function listMessageThreads(
  userId: string,
  activeRole: UserRole,
  includeArchived: boolean,
) {
  const where = await buildMyJobsWhere(userId, activeRole);
  const providerPosterView = activeRole === "PROVIDER";

  const rawJobs = await prisma.supportRequest.findMany({
    where:   where as any,
    select:  {
      ...JOB_SUMMARY_SELECT,
      postedByUserId: true,
      messages: {
        where:   visibleMessageWhere(userId),
        orderBy: { createdAt: "desc" },
        take:    1,
        include: { sender: { select: { id: true, name: true } } },
      },
      messageThreadStates: {
        where:  { userId },
        select: { lastReadAt: true, archived: true },
        take:   1,
      },
    },
    orderBy: [{ scheduledStartAt: "desc" }],
    take:    100,
  });

  // Only jobs that actually have at least one message are real "threads".
  const withMessages = rawJobs.filter((j) => j.messages.length > 0);
  // SW doc Window 28 — filter by who is on the other side (Participant / Coordinator / Provider).
  const posterRoles = await resolvePosterRoles(withMessages);

  // SC-MS01 — who is on the other side of each thread (poster role, or Support worker / Provider for responders).
  const senderRows = withMessages.length
    ? await prisma.jobMessage.findMany({
        where: { jobId: { in: withMessages.map((j) => j.id) }, senderUserId: { not: userId }, ...visibleMessageWhere(userId) },
        distinct: ["jobId", "senderUserId"],
        select: { jobId: true, senderUserId: true, sender: { select: { roles: { select: { role: true } } } } },
      })
    : [];
  const sendersByJob = new Map<string, { id: string; roles: string[] }[]>();
  for (const r of senderRows) {
    const list = sendersByJob.get(r.jobId) ?? [];
    list.push({ id: r.senderUserId, roles: r.sender.roles.map((x) => x.role) });
    sendersByJob.set(r.jobId, list);
  }

  // Unread per thread in ONE grouped query (was one COUNT per thread — up to 100 round trips).
  const unreadRows = withMessages.length
    ? await prisma.$queryRaw<{ jobId: string; n: number }[]>`
        SELECT m."jobId", COUNT(*)::int AS n
        FROM "JobMessage" m
        JOIN "SupportRequest" sr ON sr."id" = m."jobId"
        LEFT JOIN "JobMessageThreadState" s ON s."jobId" = m."jobId" AND s."userId" = ${userId}
        WHERE m."jobId" IN (${Prisma.join(withMessages.map((j) => j.id))})
          AND m."senderUserId" <> ${userId}
          AND (m."counterpartUserId" = ${userId} OR sr."postedByUserId" = ${userId} OR sr."forParticipantUserId" = ${userId})
          AND (s."lastReadAt" IS NULL OR m."createdAt" > s."lastReadAt")
        GROUP BY m."jobId"`
    : [];
  const unreadByJob = new Map(unreadRows.map((r) => [r.jobId, r.n]));

  const threads = await Promise.all(
    withMessages.map(async ({ messages, messageThreadStates, createdAt, totalHours, postedByUserId, ...rest }) => {
      const state = messageThreadStates[0] ?? null;
      const [lastMessage] = messages;
      const unreadCount = unreadByJob.get(rest.id) ?? 0;
      const posterLabel = posterRoles.get(postedByUserId + "|" + (rest.forParticipantUserId ?? ""));
      const counterpartRoleLabels = [...new Set((sendersByJob.get(rest.id) ?? []).map((u) =>
        u.id === postedByUserId && posterLabel ? posterLabel
          : u.roles.includes("PROVIDER") && !u.roles.includes("SUPPORT_WORKER") ? "Provider"
          : u.roles.includes("SUPPORT_WORKER") ? "Support worker"
          : u.roles.includes("COORDINATOR") ? "Support Coordinator" : "Participant"))];
      return {
        ...rest,
        postedByRoleLabel: posterLabel,
        counterpartRoleLabels,
        postedAt:    createdAt,
        // F6 / D-c: a Provider poster sees each applicant's conversation only when it opens that pair.
        // The list shows no preview text from another applicant's conversation.
        lastMessage: lastMessage
          ? {
              id:         lastMessage.id,
              senderId:   lastMessage.sender.id,
              senderName: providerPosterView && postedByUserId === userId && lastMessage.sender.id !== userId ? null : lastMessage.sender.name,
              body:       providerPosterView && postedByUserId === userId && lastMessage.sender.id !== userId ? null : lastMessage.body,
              createdAt:  lastMessage.createdAt,
            }
          : null,
        unreadCount,
        archived: state?.archived ?? false,
      };
    }),
  );

  return {
    threads: threads.filter((t) => includeArchived || !t.archived),
  };
}

// ─── Invoice ──────────────────────────────────────────────────────────────────

// GET /jobs/:id/invoice-recipients — candidate plan managers for the invoice
// picker: whichever are actually connected (ACCEPTED) to this job's
// participant, so the sender picks from a real list instead of typing a raw
// user ID. UX only — does not change what createInvoice accepts.
export async function getInvoiceRecipients(jobId: string, senderId: string, activeRole: UserRole) {
  const allowed: UserRole[] = ["COORDINATOR", "PROVIDER", "SUPPORT_WORKER"];
  if (!allowed.includes(activeRole)) {
    throw new ForbiddenError("Only coordinators, providers, and workers can create invoices");
  }

  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);

  const app = await prisma.jobApplication.findFirst({
    where: { jobId, applicantUserId: senderId, status: { in: ["SELECTED", "INTERESTED"] } },
  });
  const isCoordinator = job!.postedByUserId === senderId && activeRole === "COORDINATOR";
  if (!app && !isCoordinator) throw new ForbiddenError("You are not involved in this job");

  if (!job!.forParticipantUserId) return { participant: null, planManagers: [] };

  const [participant, connections] = await Promise.all([
    prisma.user.findUnique({ where: { id: job!.forParticipantUserId }, select: { id: true, name: true } }),
    prisma.planManagerConnection.findMany({
      where: { clientUserId: job!.forParticipantUserId, status: "ACCEPTED" },
      include: {
        planManager: {
          select: { id: true, name: true, email: true, planManagerProfile: { select: { businessName: true } } },
        },
      },
    }),
  ]);

  return {
    participant,
    planManagers: connections.map((c) => ({
      id:           c.planManager.id,
      name:         c.planManager.name,
      email:        c.planManager.email,
      businessName: c.planManager.planManagerProfile?.businessName ?? null,
    })),
  };
}

export async function createInvoice(
  jobId: string,
  senderId: string,
  activeRole: UserRole,
  input: CreateInvoiceInput,
) {
  const allowed: UserRole[] = ["COORDINATOR","PROVIDER","SUPPORT_WORKER"];
  if (!allowed.includes(activeRole)) {
    throw new ForbiddenError("Only coordinators, providers, and workers can create invoices");
  }

  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  requireJob(job, jobId);
  if (!["COMPLETED","CONFIRMED","ASSIGNED","IN_PROGRESS"].includes(job!.status)) {
    throw new BadRequestError("Can only invoice a completed or in-progress job");
  }

  const app = await prisma.jobApplication.findFirst({
    where: { jobId, applicantUserId: senderId, status: { in: ["SELECTED","INTERESTED"] } },
  });
  const isCoordinator = job!.postedByUserId === senderId && activeRole === "COORDINATOR";
  if (!app && !isCoordinator) throw new ForbiddenError("You are not involved in this job");

  const pm = await prisma.user.findUnique({
    where: { id: input.planManagerUserId },
    include: { roles: true },
  });
  if (!pm || !pm.roles.some((r) => r.role === "PLAN_MANAGER")) {
    throw new NotFoundError("Plan manager not found");
  }
  // The invoice is a record about this request's participant, sent to a plan manager that participant
  // actually connected to — a sender cannot attach it to an unrelated participant or plan manager.
  if (job!.forParticipantUserId && input.participantUserId !== job!.forParticipantUserId) {
    throw new BadRequestError("Participant does not match this request");
  }
  const pmConnected = await prisma.planManagerConnection.findFirst({
    where: { planManagerUserId: input.planManagerUserId, clientUserId: job!.forParticipantUserId ?? input.participantUserId, status: "ACCEPTED" },
    select: { id: true },
  });
  if (!pmConnected) throw new BadRequestError("That plan manager is not connected to this participant");

  return prisma.invoice.create({
    data: {
      jobId,
      senderUserId:      senderId,
      planManagerUserId: input.planManagerUserId,
      participantUserId: input.participantUserId,
      hours:             input.hours ?? null,
      note:              input.note ?? null,
    },
    include: {
      sender:      { select: { id: true, name: true } },
      planManager: { select: { id: true, name: true, email: true } },
      participant: { select: { id: true, name: true } },
      job:         { select: { id: true, title: true, status: true, suburb: true, scheduledStartAt: true } },
    },
  });
}

export async function listInvoices(userId: string, activeRole: UserRole) {
  const where =
    activeRole === "PLAN_MANAGER"  ? { planManagerUserId: userId } :
    activeRole === "PARTICIPANT"   ? { participantUserId: userId }  :
                                     { senderUserId: userId };

  return prisma.invoice.findMany({
    where,
    orderBy: { sentAt: "desc" },
    include: {
      sender:      { select: { id: true, name: true } },
      planManager: { select: { id: true, name: true } },
      participant: { select: { id: true, name: true } },
      job:         { select: { id: true, title: true, status: true, suburb: true, scheduledStartAt: true } },
    },
  });
}
