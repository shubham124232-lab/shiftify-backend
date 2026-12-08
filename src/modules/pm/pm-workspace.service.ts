// Plan Manager workspace (client guide, 5 Nov 2026).
//  • Participant cases: authority, requested permissions and the participant's approval. Pending authority unlocks
//    nothing; revocation removes private access and new sourcing. Staff can't approve their own access.
//  • Referral handoff: review response → propose to participant → participant decides → professional accepts handoff
//    → readiness checks → Record connected. Recording a connection creates no worker assignment, funding approval,
//    invoice or payment. Handoff stages live in JobApplication.applicationData.handoff (no extra table).
// PmCase is a new table (migration 20261106090000_pm_case).
import { offerDeadline } from "../../lib/offer-window";
import { prisma } from "../../lib/prisma";
import { notify } from "../../lib/notify";
import { authorityLapsed, nextAuthorityReview } from "../../lib/authority";
import { NotFoundError, ForbiddenError, BadRequestError, ConflictError, ApiError } from "../../lib/errors";
import { subscriptionGated } from "../subscriptions/subscription.service";
import { createParticipant } from "../linking/linking.service";
import { closeOpenRequest, FILLED_EXTERNALLY } from "../jobs/job.service";
import {
  pmCaseDetailsSchema, PM_CASE_FILE_TYPES,
  type CloseReferralInput, type ReferralRecordInput, type PmItemInput,
} from "../../validators/pm-workspace.schema";
import { parse } from "../../utils/validate";
import type { Prisma, PmCase } from "@prisma/client";
import { storeRecordFile, recordFileLink, removeRecordFile, type Upload } from "./pm-files.service";

const db = prisma;

export const PM_PERMISSIONS = ["VIEW", "SOURCE", "REVIEW_PROPOSE", "MESSAGE", "SHARE_INFO", "RECORD_OUTCOMES"] as const;
export type PmPermission = (typeof PM_PERMISSIONS)[number];
export const PM_PERMISSION_LABELS: Record<PmPermission, string> = {
  VIEW: "View approved case and admin details",
  SOURCE: "Source providers and workers",
  REVIEW_PROPOSE: "Review responses and propose options",
  MESSAGE: "Message professionals",
  SHARE_INFO: "Share necessary information",
  RECORD_OUTCOMES: "Record outcomes and close referrals",
};

// Permission lists, notes and files are JSON columns; read them through cleanPerms / Array.isArray.
type CaseRow = PmCase;

const cleanPerms = (v: unknown): PmPermission[] =>
  Array.isArray(v) ? [...new Set(v.filter((p): p is PmPermission => (PM_PERMISSIONS as readonly string[]).includes(p as string)))] : [];

async function requireBasic(pmUserId: string) {
  if (!(await subscriptionGated(pmUserId, "PLAN_MANAGER"))) {
    throw new ApiError(403, "SUBSCRIPTION_REQUIRED", "New sourcing, invitations and proposals need an active Basic membership. Existing cases, records and conversations stay available.");
  }
}

async function caseFor(pmUserId: string, participantUserId: string): Promise<CaseRow | null> {
  return db.pmCase.findUnique({ where: { planManagerUserId_participantUserId: { planManagerUserId: pmUserId, participantUserId } } });
}

/** Throws unless the participant approved this permission for the Plan Manager (and the case isn't revoked). */
export async function requirePmPermission(pmUserId: string, participantUserId: string, perm: PmPermission) {
  const c = await caseFor(pmUserId, participantUserId);
  if (!c || c.permissionStatus !== "APPROVED") throw new ForbiddenError("The participant hasn't approved access for this case yet. Pending authority doesn't unlock private information or sourcing.");
  if (!cleanPerms(c.approvedPermissions).includes(perm)) throw new ForbiddenError(`The participant hasn't approved "${PM_PERMISSION_LABELS[perm]}" for this case.`);
  if (authorityLapsed(c)) throw new ForbiddenError(`Current participant authority and "${PM_PERMISSION_LABELS[perm]}" permission are required. The authority review date has passed, so request the participant's approval again.`);
  return c;
}

// ─── Cases ────────────────────────────────────────────────────────────────────

export async function listCases(pmUserId: string) {
  const [conns, cases] = await Promise.all([
    prisma.planManagerConnection.findMany({
      where: { planManagerUserId: pmUserId, status: { in: ["PENDING", "ACCEPTED"] } },
      orderBy: { updatedAt: "desc" },
      include: { client: { select: { id: true, name: true, defaultSuburb: true, accountType: true, parentUserId: true } } },
    }),
    db.pmCase.findMany({ where: { planManagerUserId: pmUserId } }) as Promise<CaseRow[]>,
  ]);
  const ids = conns.map((c) => c.clientUserId);
  const open = ids.length ? await prisma.supportRequest.groupBy({ by: ["forParticipantUserId"], where: { postedByUserId: pmUserId, forParticipantUserId: { in: ids }, status: { in: ["OPEN", "DRAFT"] } }, _count: { _all: true } }) : [];
  const openBy = new Map(open.map((o) => [o.forParticipantUserId, o._count._all]));
  const caseBy = new Map(cases.map((c) => [c.participantUserId, c]));
  return conns.map((c) => {
    const k = caseBy.get(c.clientUserId);
    const approved = k?.permissionStatus === "APPROVED" && !authorityLapsed(k);
    return {
      connectionId: c.id,
      connectionStatus: c.status,
      initiatedBy: c.initiatedBy,
      participant: {
        id: c.client.id,
        // Until the participant approves access, show only initials and suburb.
        name: approved ? (k?.preferredName || c.client.name) : initials(c.client.name),
        suburb: k?.area || c.client.defaultSuburb || null,
      },
      caseId: k?.id ?? null,
      permissionStatus: k?.permissionStatus ?? (c.status === "ACCEPTED" ? "NOT_REQUESTED" : "PENDING"),
      approvedPermissions: approved ? cleanPerms(k?.approvedPermissions) : [],
      requestedPermissions: cleanPerms(k?.requestedPermissions),
      fundingRoute: approved ? k?.fundingRoute ?? null : null,
      // Plan Manager demo case card shows the service sourcing needs once access is approved.
      needs: approved ? ((k?.details as { serviceNeeds?: string } | null)?.serviceNeeds ?? null) : null,
      openReferrals: openBy.get(c.clientUserId) ?? 0,
      archived: !!k?.archivedAt,
      // Plan Manager demo "Managed": an authorised case the Plan Manager added, with no participant account of its own.
      managed: c.client.accountType === "MANAGED" && c.client.parentUserId === pmUserId,
      authorityReviewAt: k?.authorityReviewAt ?? null,
      authorityLapsed: !!k && authorityLapsed(k),
    };
  });
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).map((p, i) => (i === 0 ? p : p[0] + ".")).slice(0, 2).join(" ");
}

export interface CaseInput {
  preferredName?: string; area?: string; fundingRoute?: string; authorisingRole?: string; authorisingPerson?: string;
  sourcingAuthority?: boolean; permissions?: string[];
  details?: unknown;
}

/** Create the case or request changed permissions. Asking for anything new sends it back to the participant. */
export async function saveCase(pmUserId: string, participantUserId: string, input: CaseInput) {
  const conn = await prisma.planManagerConnection.findUnique({ where: { planManagerUserId_clientUserId: { planManagerUserId: pmUserId, clientUserId: participantUserId } } });
  if (!conn || !["PENDING", "ACCEPTED"].includes(conn.status)) throw new BadRequestError("Add or connect the participant first.");
  const requested = cleanPerms(input.permissions);
  if (requested.length === 0) throw new BadRequestError("Choose at least one permission to request.");
  if (requested.includes("SOURCE") && !input.sourcingAuthority) throw new BadRequestError("Record explicit sourcing authority before requesting the Source permission. Plan management alone does not confer sourcing authority.");
  const existing = await caseFor(pmUserId, participantUserId);
  const current = !!existing && existing.permissionStatus === "APPROVED" && !authorityLapsed(existing);
  const approved = current ? cleanPerms(existing!.approvedPermissions) : [];
  const needsApproval = !current || requested.some((p) => !approved.includes(p));
  const data = {
    preferredName: input.preferredName?.trim() || null,
    area: input.area?.trim() || null,
    fundingRoute: input.fundingRoute?.trim() || null,
    authorisingRole: input.authorisingRole?.trim() || null,
    authorisingPerson: input.authorisingPerson?.trim() || null,
    sourcingAuthority: !!input.sourcingAuthority,
    requestedPermissions: requested,
    // Narrowing permissions takes effect at once; widening waits for the participant.
    ...(needsApproval ? { permissionStatus: "PENDING" } : { approvedPermissions: approved.filter((p) => requested.includes(p)) }),
    revokedAt: null,
    // Sent only by clients that collect the extra case fields; otherwise the stored values are kept.
    ...(input.details !== undefined ? { details: parse(pmCaseDetailsSchema, input.details) as Prisma.InputJsonValue } : {}),
  };
  const saved: CaseRow = await db.pmCase.upsert({
    where: { planManagerUserId_participantUserId: { planManagerUserId: pmUserId, participantUserId } },
    create: { planManagerUserId: pmUserId, participantUserId, ...data },
    update: data,
  });
  if (needsApproval) {
    void notify.sendPushNotification(participantUserId, "Permission request from your Plan Manager",
      "Your Plan Manager asked for permission to help with your support. Review what they asked for on My Support Team.", { caseId: saved.id }, "PM_CONNECTION_REQUEST");
  }
  return saved;
}

/** Plan Manager demo "Add authorised case": a managed case recorded under explicit authority, with no participant
 *  account needed. Needs active Basic. The case opens with all six permissions and an authority review date. */
export async function createManagedCase(pmUserId: string, input: CaseInput & { authorityConfirmed?: boolean; consent?: boolean; ageGroup?: string; postcode?: string }) {
  if (!(await subscriptionGated(pmUserId, "PLAN_MANAGER"))) {
    throw new ApiError(403, "SUBSCRIPTION_REQUIRED", "Activate Basic to add participant cases. Existing cases and records stay available.");
  }
  const name = (input.preferredName ?? "").trim();
  const suburb = (input.area ?? "").trim();
  const postcode = (input.postcode ?? "").trim();
  if (!name || !suburb) throw new BadRequestError("Enter the preferred name and suburb.");
  if (!/^\d{4}$/.test(postcode)) throw new BadRequestError("Enter a four-digit postcode.");
  if (!(input.authorisingPerson ?? "").trim()) throw new BadRequestError("Enter the authorising person.");
  if (input.authorityConfirmed !== true) throw new BadRequestError("Confirm you have current, explicit authority for sourcing and the information recorded.");
  if (input.consent !== true) throw new BadRequestError("Confirm the participant or authorised representative can review and withdraw access.");
  const participantType = ({ Participant: "SELF", Nominee: "NOMINEE", Guardian: "GUARDIAN" } as Record<string, string>)[input.authorisingRole ?? ""] ?? "AUTHORISED_REPRESENTATIVE";
  const created = await createParticipant({
    parentUserId: pmUserId, name, preferredName: name, ageGroup: input.ageGroup === "Child / young person" ? "CHILD" : "ADULT",
    suburb, postcode, participantType, authorisingPersonName: input.authorisingPerson?.trim(), fundingManagementType: "PLAN_MANAGED",
  });
  await prisma.planManagerConnection.create({ data: { planManagerUserId: pmUserId, clientUserId: created.id, initiatedBy: "PLAN_MANAGER", status: "ACCEPTED" } });
  const all = [...PM_PERMISSIONS];
  return db.pmCase.create({
    data: {
      planManagerUserId: pmUserId, participantUserId: created.id, preferredName: name, area: suburb, fundingRoute: input.fundingRoute?.trim() || "Plan-managed",
      authorisingRole: input.authorisingRole?.trim() || null, authorisingPerson: input.authorisingPerson?.trim() || null, sourcingAuthority: true,
      requestedPermissions: all, approvedPermissions: all, permissionStatus: "APPROVED", approvedAt: new Date(), authorityReviewAt: nextAuthorityReview(),
      ...(input.details !== undefined ? { details: parse(pmCaseDetailsSchema, input.details) as Prisma.InputJsonValue } : {}),
    },
  });
}

/** "Add or connect": request a connection with an existing participant account by email, with the chosen permissions.
 *  Status stays Pending until the participant (or verified representative) approves. */
export async function connectParticipant(pmUserId: string, email: string, input: CaseInput) {
  const e = (email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new BadRequestError("Enter the participant's email address.");
  const user = await prisma.user.findFirst({ where: { email: { equals: e, mode: "insensitive" } }, select: { id: true, roles: { select: { role: true } } } });
  if (!user || !user.roles.some((r) => r.role === "PARTICIPANT")) {
    throw new NotFoundError("We couldn't send a request to that email. Check the address, or ask the participant to create their Shiftify account first.");
  }
  if (user.id === pmUserId) throw new BadRequestError("You can't connect to your own account.");
  const existing = await prisma.planManagerConnection.findUnique({ where: { planManagerUserId_clientUserId: { planManagerUserId: pmUserId, clientUserId: user.id } } });
  if (!existing || existing.status === "DECLINED") {
    await prisma.planManagerConnection.upsert({
      where: { planManagerUserId_clientUserId: { planManagerUserId: pmUserId, clientUserId: user.id } },
      create: { planManagerUserId: pmUserId, clientUserId: user.id, initiatedBy: "PLAN_MANAGER", status: "PENDING" },
      update: { initiatedBy: "PLAN_MANAGER", status: "PENDING" },
    });
  }
  return saveCase(pmUserId, user.id, input);
}

export async function getCase(pmUserId: string, participantUserId: string) {
  const found = await caseFor(pmUserId, participantUserId);
  // Connected participant with no permission request yet: show the "Participant permission" panel (Not requested).
  const conn = found ? null : await prisma.planManagerConnection.findUnique({ where: { planManagerUserId_clientUserId: { planManagerUserId: pmUserId, clientUserId: participantUserId } } });
  if (!found && (!conn || !["PENDING", "ACCEPTED"].includes(conn.status))) throw new NotFoundError("Case not found");
  const c = found ?? ({
    id: "", planManagerUserId: pmUserId, participantUserId, preferredName: null, area: null, fundingRoute: null, authorisingRole: null, authorisingPerson: null,
    sourcingAuthority: false, requestedPermissions: [], approvedPermissions: [], permissionStatus: conn!.status === "PENDING" ? "PENDING" : "NOT_REQUESTED",
    approvedAt: null, authorityReviewAt: null, notes: [], files: [], archivedAt: null, details: {},
  } as unknown as CaseRow);
  const approved = c.permissionStatus === "APPROVED" && !authorityLapsed(c);
  const participant = await prisma.user.findUnique({ where: { id: participantUserId }, select: { id: true, name: true, defaultSuburb: true, accountType: true, parentUserId: true } });
  const referrals = approved ? await prisma.supportRequest.findMany({
    where: { postedByUserId: pmUserId, forParticipantUserId: participantUserId },
    orderBy: { createdAt: "desc" },
    select: { id: true, title: true, status: true, urgency: true, category: true, suburb: true, scheduledStartAt: true, visibilityTarget: true, _count: { select: { applications: true } } },
  }) : [];
  return {
    case: approved ? c : { ...c, notes: [], files: [], preferredName: null, fundingRoute: null, details: {} },
    fileTypes: PM_CASE_FILE_TYPES,
    participant: { id: participant?.id, name: approved ? (c.preferredName || participant?.name) : initials(participant?.name ?? ""), suburb: c.area || participant?.defaultSuburb || null,
      managed: participant?.accountType === "MANAGED" && participant?.parentUserId === pmUserId },
    referrals,
    permissionLabels: PM_PERMISSION_LABELS,
  };
}

export async function addCaseNote(pmUserId: string, participantUserId: string, text: string) {
  const c = await requirePmPermission(pmUserId, participantUserId, "VIEW");
  const t = (text ?? "").trim();
  if (!t) throw new BadRequestError("Write the note first.");
  const notes = [...(Array.isArray(c.notes) ? c.notes : []), { id: `n-${Date.now()}`, text: t.slice(0, 4000), at: new Date().toISOString() }];
  return db.pmCase.update({ where: { id: c.id }, data: { notes } });
}

export async function addCaseFile(pmUserId: string, participantUserId: string, name: string, type?: unknown, upload?: Upload) {
  const c = await requirePmPermission(pmUserId, participantUserId, "VIEW");
  const n = (name ?? "").trim();
  if (!n) throw new BadRequestError("Enter the file name.");
  const fileType = (PM_CASE_FILE_TYPES as readonly unknown[]).includes(type) ? (type as string) : "Other";
  const fileId = `f-${Date.now()}`;
  if (upload) await storeRecordFile(pmUserId, `case:${c.id}:${fileId}`, upload);
  const files = [...(Array.isArray(c.files) ? c.files : []), { id: fileId, name: n.slice(0, 200), type: fileType, at: new Date().toISOString() }];
  return db.pmCase.update({ where: { id: c.id }, data: { files } });
}

/** Opening a case file needs the same current participant permission as seeing the case. */
export async function caseFileLink(pmUserId: string, participantUserId: string, fileId: string) {
  const c = await requirePmPermission(pmUserId, participantUserId, "VIEW");
  return recordFileLink(pmUserId, `case:${c.id}:${fileId}`);
}

export async function attachItemFile(pmUserId: string, id: string, upload: Upload) {
  const item = await db.pmWorkspaceItem.findFirst({ where: { id, planManagerUserId: pmUserId, kind: "DOCUMENT_RECORD" }, select: { id: true } });
  if (!item) throw new NotFoundError("Record not found");
  await storeRecordFile(pmUserId, `item:${id}`, upload);
}

export async function itemFileLink(pmUserId: string, id: string) {
  return recordFileLink(pmUserId, `item:${id}`);
}

export async function archiveCase(pmUserId: string, participantUserId: string, archived: boolean) {
  const c = await caseFor(pmUserId, participantUserId);
  if (!c) throw new NotFoundError("Case not found");
  return db.pmCase.update({ where: { id: c.id }, data: { archivedAt: archived ? new Date() : null } });
}

// ─── Participant side: approve, decline or revoke a Plan Manager's access ──────

export async function listMyPmCases(participantUserId: string) {
  const cases: CaseRow[] = await db.pmCase.findMany({ where: { participantUserId }, orderBy: { updatedAt: "desc" } });
  const pms = cases.length ? await prisma.user.findMany({
    where: { id: { in: cases.map((c) => c.planManagerUserId) } },
    select: { id: true, name: true, planManagerProfile: { select: { businessName: true } } },
  }) : [];
  const byId = new Map(pms.map((p) => [p.id, p]));
  return cases.map((c) => ({
    id: c.id,
    planManager: { id: c.planManagerUserId, name: byId.get(c.planManagerUserId)?.planManagerProfile?.businessName || byId.get(c.planManagerUserId)?.name || "Plan Manager" },
    permissionStatus: c.permissionStatus,
    requestedPermissions: cleanPerms(c.requestedPermissions),
    approvedPermissions: cleanPerms(c.approvedPermissions),
    sourcingAuthority: c.sourcingAuthority,
    authorityReviewAt: c.authorityReviewAt,
    updatedAt: c.updatedAt,
  }));
}

export async function respondToPmCase(participantUserId: string, caseId: string, action: "APPROVE" | "DECLINE" | "REVOKE", permissions?: string[]) {
  const c: CaseRow | null = await db.pmCase.findUnique({ where: { id: caseId } });
  if (!c || c.participantUserId !== participantUserId) throw new NotFoundError("Request not found");
  if (action === "REVOKE") {
    const updated = await db.pmCase.update({ where: { id: c.id }, data: { permissionStatus: "REVOKED", approvedPermissions: [], revokedAt: new Date() } });
    void notify.sendPushNotification(c.planManagerUserId, "Participant access revoked", "A participant revoked your access. Private records and new sourcing are no longer available for that case.", { caseId }, "PM_CONNECTION_ACCEPTED");
    return updated;
  }
  if (c.permissionStatus !== "PENDING") throw new BadRequestError("There is no pending request to answer.");
  if (action === "DECLINE") {
    return db.pmCase.update({ where: { id: c.id }, data: { permissionStatus: "DECLINED" } });
  }
  // The participant may approve fewer permissions than were asked for — never more.
  const requested = cleanPerms(c.requestedPermissions);
  const chosen = permissions ? cleanPerms(permissions).filter((p) => requested.includes(p)) : requested;
  if (chosen.length === 0) throw new BadRequestError("Choose at least one permission to approve, or decline the request.");
  const updated = await db.pmCase.update({ where: { id: c.id }, data: { permissionStatus: "APPROVED", approvedPermissions: chosen, approvedAt: new Date(), authorityReviewAt: nextAuthorityReview(), revokedAt: null } });
  await prisma.planManagerConnection.updateMany({ where: { planManagerUserId: c.planManagerUserId, clientUserId: participantUserId, status: "PENDING" }, data: { status: "ACCEPTED" } });
  void notify.sendPushNotification(c.planManagerUserId, "Participant approved access", "A participant approved your requested permissions. The case is now open.", { caseId }, "PM_CONNECTION_ACCEPTED");
  return updated;
}

// ─── Referral handoff ─────────────────────────────────────────────────────────

export type HandoffStage = "RESPONSE" | "PROPOSED" | "PARTICIPANT_APPROVED" | "PARTICIPANT_DECLINED" | "PROFESSIONAL_ACCEPTED" | "PROFESSIONAL_DECLINED" | "CONNECTED" | "GAP_REOPENED";
export const AGREEMENT_STATUSES = ["NOT_REQUESTED", "REQUESTED", "SENT_TO_PARTICIPANT", "AWAITING_SIGNATURE", "ARRANGED", "DISCOVERY_EXCEPTION"] as const;
export const BILLING_STATUSES = ["NOT_CONFIRMED", "CONTACT_REQUESTED", "CONFIRMED"] as const;
type AgreementStatus = (typeof AGREEMENT_STATUSES)[number];
type BillingStatus = (typeof BILLING_STATUSES)[number];
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => (list as readonly unknown[]).includes(v) ? (v as T) : null;

export interface Readiness {
  agreement?: AgreementStatus | null;
  billingStatus?: BillingStatus | null;
  billingRoute?: string | null;
  billingContact?: string | null;
  documentsReviewed?: boolean;
  handoverContact?: string | null;
}
interface Handoff {
  stage: HandoffStage; proposedAt?: string; participantDecisionAt?: string; professionalDecisionAt?: string;
  readiness?: Readiness; connectedAt?: string; reason?: string | null; reopenedAt?: string;
}

const dataOf = (app: { applicationData: unknown }): Record<string, unknown> =>
  app.applicationData && typeof app.applicationData === "object" && !Array.isArray(app.applicationData) ? { ...(app.applicationData as Record<string, unknown>) } : {};
export const handoffOf = (app: { applicationData: unknown }): Handoff => {
  const h = (dataOf(app).handoff as Handoff | undefined) ?? { stage: "RESPONSE" };
  // 3-step flow (18 Nov 2026): professional acceptance connects immediately, so records accepted under the earlier
  // flow are treated as connected.
  return h.stage === "PROFESSIONAL_ACCEPTED" ? { ...h, stage: "CONNECTED", connectedAt: h.connectedAt ?? h.professionalDecisionAt } : h;
};

/**
 * Post-connection checklist (client demos, 18 Nov 2026). These administrative follow-ups never block a connection;
 * they are shown as items still to complete once the professional has accepted.
 */
export function readinessMissing(h: Handoff): string[] {
  const r = h.readiness ?? {};
  const missing: string[] = [];
  if (r.agreement !== "ARRANGED" && r.agreement !== "DISCOVERY_EXCEPTION") missing.push("Agreement");
  if (!r.billingRoute?.trim() || !r.billingContact?.trim()) missing.push("Billing route and contact");
  if (!r.documentsReviewed) missing.push("Documents reviewed");
  if (!r.handoverContact?.trim()) missing.push("Handover contact");
  return missing;
}

/** Deadline for the professional to accept a handoff offer, from when the participant approved it. */
export function handoffRespondBy(h: Handoff, start: Date): Date | null {
  if (h.stage !== "PARTICIPANT_APPROVED" || !h.participantDecisionAt) return null;
  return offerDeadline(new Date(h.participantDecisionAt), start);
}

async function referralApp(jobId: string, appId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("Referral not found");
  const app = await prisma.jobApplication.findUnique({ where: { id: appId }, include: { applicant: { select: { id: true, name: true } } } });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Response not found");
  return { job, app };
}

async function saveHandoff(appId: string, app: { applicationData: unknown }, h: Handoff, status?: "SHORTLISTED" | "DECLINED" | "SELECTED") {
  return prisma.jobApplication.update({
    where: { id: appId },
    data: { applicationData: { ...dataOf(app), handoff: h } as unknown as Prisma.InputJsonValue, ...(status ? { status } : {}) },
  });
}

export async function proposeToParticipant(pmUserId: string, jobId: string, appId: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  await requireBasic(pmUserId);
  await requirePmPermission(pmUserId, job.forParticipantUserId, "REVIEW_PROPOSE");
  if (["DECLINED", "WITHDRAWN", "REQUEST_FILLED"].includes(app.status)) throw new BadRequestError("This response is no longer active.");
  if (job.applicationDeadlineAt && job.applicationDeadlineAt < new Date()) throw new BadRequestError("The response deadline for this referral has passed.");
  const h = handoffOf(app);
  if (h.stage !== "RESPONSE" && h.stage !== "GAP_REOPENED") throw new ConflictError("This response has already been proposed to the participant.");
  const others = await prisma.jobApplication.findMany({
    where: { jobId, id: { not: appId }, status: { notIn: ["DECLINED", "WITHDRAWN"] } },
    select: { applicationData: true },
  });
  if (others.some((o) => ["PROPOSED", "PARTICIPANT_APPROVED", "CONNECTED"].includes(handoffOf(o).stage))) {
    throw new ConflictError("This referral already has an active proposal. Finish or reopen it before proposing another professional.");
  }
  const updated = await saveHandoff(appId, app, { ...h, stage: "PROPOSED", proposedAt: new Date().toISOString(), reason: null }, "SHORTLISTED");
  void notify.sendPushNotification(job.forParticipantUserId, "Your Plan Manager proposed a support option",
    `Review the proposed option for "${job.title}" and choose whether to go ahead.`, { jobId }, "JOB_SHORTLISTED");
  return updated;
}

/**
 * Send direct offer (client guides, 18 Nov 2026): propose a suitable professional who hasn't responded. The participant
 * still chooses first; the professional only receives the offer after the participant approves.
 */
export async function directPropose(pmUserId: string, jobId: string, professionalUserId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("Referral not found");
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  if (job.status !== "OPEN") throw new BadRequestError("Direct offers can only be sent while the referral is open.");
  await requireBasic(pmUserId);
  await requirePmPermission(pmUserId, job.forParticipantUserId, "REVIEW_PROPOSE");
  const target = await prisma.user.findUnique({ where: { id: professionalUserId }, select: { id: true, status: true, accountType: true, roles: { select: { role: true } } } });
  if (!target || target.status !== "ACTIVE") throw new NotFoundError("That professional isn't available.");
  if (target.accountType === "MANAGED") throw new BadRequestError("Employed workers are rostered by their Provider. Propose the Provider instead.");
  const role = target.roles.some((r) => r.role === "PROVIDER") ? "PROVIDER" : target.roles.some((r) => r.role === "SUPPORT_WORKER") ? "SUPPORT_WORKER" : null;
  if (!role) throw new BadRequestError("Only a Provider or support worker can be proposed.");
  const existing = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId, applicantUserId: professionalUserId } } });
  const app = existing ?? await prisma.jobApplication.create({
    data: { jobId, applicantUserId: professionalUserId, applicantRole: role, status: "INTERESTED", applicationData: { directOffer: true, directOfferAt: new Date().toISOString() } as Prisma.InputJsonValue },
  });
  return proposeToParticipant(pmUserId, jobId, app.id);
}

/** Participant (or verified representative) decides on a proposed professional. */
export async function participantDecision(userId: string, jobId: string, appId: string, approve: boolean, reason?: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.forParticipantUserId !== userId) throw new ForbiddenError("Only the participant can make this decision.");
  const h = handoffOf(app);
  if (h.stage !== "PROPOSED") throw new BadRequestError("There is no proposal waiting for your decision.");
  const updated = await saveHandoff(appId, app, { ...h, stage: approve ? "PARTICIPANT_APPROVED" : "PARTICIPANT_DECLINED", participantDecisionAt: new Date().toISOString(), reason: approve ? null : (reason?.trim() || null) });
  void notify.sendPushNotification(job.postedByUserId, approve ? "Participant approved a proposed option" : "Participant declined a proposed option",
    approve ? `The participant approved a professional for "${job.title}". The offer has been sent — it connects when they accept.` : `The participant declined a proposed option for "${job.title}". The service gap stays open.`, { jobId }, "JOB_SHORTLISTED");
  if (approve) void notify.sendPushNotification(app.applicantUserId, "Handoff waiting for your acceptance", `The participant chose you for "${job.title}". Accept before the deadline to connect.`, { jobId }, "JOB_SELECTED");
  return updated;
}

/** The responding professional accepts or declines the handoff. Acceptance connects immediately (3-step flow). */
export async function professionalHandoff(userId: string, jobId: string, appId: string, accept: boolean, reason?: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (app.applicantUserId !== userId) throw new ForbiddenError("Only the responding professional can answer this handoff.");
  const h = handoffOf(app);
  if (h.stage !== "PARTICIPANT_APPROVED") throw new BadRequestError("This handoff isn't waiting for your acceptance.");
  const deadline = handoffRespondBy(h, job.scheduledStartAt);
  if (accept && deadline && deadline <= new Date()) throw new BadRequestError("This handoff offer has expired. Ask the Plan Manager to reissue it.");
  const now = new Date().toISOString();
  const pro = (await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? "The professional";
  if (!accept) {
    const updated = await saveHandoff(appId, app, { ...h, stage: "PROFESSIONAL_DECLINED", professionalDecisionAt: now, reason: reason?.trim() || null });
    void notify.sendPushNotification(job.postedByUserId, "Professional can't continue", `${pro} can't continue with "${job.title}". The service gap stays open.`, { jobId }, "JOB_ASSIGNMENT_DECLINED");
    return updated;
  }
  const updated = await saveHandoff(appId, app, { ...h, stage: "CONNECTED", professionalDecisionAt: now, connectedAt: now, reason: null }, "SELECTED");
  await afterConnected(job, app);
  void notify.sendPushNotification(job.postedByUserId, "Professional accepted — connected", `${pro} accepted "${job.title}" and is now connected. Complete the post-connection checklist when you can.`, { jobId }, "JOB_ASSIGNMENT_CONFIRMED");
  return updated;
}

/** Side effects of a recorded connection: the referral stops taking new responses and both parties are told. */
async function afterConnected(
  job: { id: string; title: string; status: string; visibilityTarget: string | null; forParticipantUserId: string | null },
  app: { applicantUserId: string },
) {
  // No worker assignment, funding approval, invoice or payment is created — a connection is not a support booking.
  if (job.status === "OPEN" && !job.visibilityTarget?.startsWith("PAUSED:")) {
    await prisma.supportRequest.update({ where: { id: job.id }, data: { visibilityTarget: `PAUSED:${job.visibilityTarget ?? "ALL"}` } });
  }
  void notify.sendPushNotification(app.applicantUserId, "Connection recorded", `You're now connected for "${job.title}". Confirm your own staffing and service agreement directly — a connection is not a support booking.`, { jobId: job.id }, "JOB_ASSIGNED");
  if (job.forParticipantUserId) void notify.sendPushNotification(job.forParticipantUserId, "Connection recorded", `Your Plan Manager's referral for "${job.title}" is now connected.`, { jobId: job.id }, "JOB_ASSIGNED");
}

/** Plan Manager reissues an expired handoff offer to the professional (participant approval is kept). */
export async function reissueHandoff(pmUserId: string, jobId: string, appId: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  await requirePmPermission(pmUserId, job.forParticipantUserId, "REVIEW_PROPOSE");
  const h = handoffOf(app);
  if (h.stage !== "PARTICIPANT_APPROVED") throw new BadRequestError("Only a handoff waiting for the professional can be reissued.");
  if (job.scheduledStartAt <= new Date()) throw new BadRequestError("This referral has started. Update the schedule first.");
  const updated = await saveHandoff(appId, app, { ...h, participantDecisionAt: new Date().toISOString() });
  void notify.sendPushNotification(app.applicantUserId, "Handoff offer reissued", `The Plan Manager reissued the handoff for "${job.title}". Accept to connect.`, { jobId }, "JOB_SELECTED");
  return updated;
}

export async function updateReadiness(pmUserId: string, jobId: string, appId: string, input: Readiness) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  await requirePmPermission(pmUserId, job.forParticipantUserId, "RECORD_OUTCOMES");
  const h = handoffOf(app);
  const r: Readiness = {
    ...(h.readiness ?? {}),
    ...(input.agreement !== undefined ? { agreement: oneOf(AGREEMENT_STATUSES, input.agreement) } : {}),
    ...(input.billingStatus !== undefined ? { billingStatus: oneOf(BILLING_STATUSES, input.billingStatus) } : {}),
    ...(input.billingRoute !== undefined ? { billingRoute: input.billingRoute?.slice(0, 200) ?? null } : {}),
    ...(input.billingContact !== undefined ? { billingContact: input.billingContact?.slice(0, 200) ?? null } : {}),
    ...(input.documentsReviewed !== undefined ? { documentsReviewed: !!input.documentsReviewed } : {}),
    ...(input.handoverContact !== undefined ? { handoverContact: input.handoverContact?.slice(0, 200) ?? null } : {}),
  };
  return saveHandoff(appId, app, { ...h, readiness: r });
}

/** Legacy endpoint: acceptance now connects automatically. Kept so older clients don't break; never blocked by the checklist. */
export async function recordConnected(pmUserId: string, jobId: string, appId: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  const h = handoffOf(app);
  if (h.stage === "CONNECTED") return app;
  throw new BadRequestError("A referral connects automatically when the professional accepts the handoff.");
}

/** A declined or failed handoff leaves the gap open; reopening keeps the earlier record and a private reason. */
export async function reopenGap(pmUserId: string, jobId: string, appId: string, reason: string) {
  const { job, app } = await referralApp(jobId, appId);
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  const h = handoffOf(app);
  if (!["PARTICIPANT_DECLINED", "PROFESSIONAL_DECLINED", "CONNECTED"].includes(h.stage)) throw new BadRequestError("Only a declined or recorded handoff can be reopened as a gap.");
  const r = (reason ?? "").trim();
  if (!r) throw new BadRequestError("Add a private reason for reopening the gap.");
  const updated = await saveHandoff(appId, app, { ...h, stage: "GAP_REOPENED", reason: r.slice(0, 1000), reopenedAt: new Date().toISOString() }, "DECLINED");
  if (job.status === "OPEN" && job.visibilityTarget?.startsWith("PAUSED:")) {
    await prisma.supportRequest.update({ where: { id: jobId }, data: { visibilityTarget: job.visibilityTarget.slice(7) || "ALL" } });
  }
  return updated;
}

// ─── Lists for the workspace screens ──────────────────────────────────────────

export async function listResponses(pmUserId: string) {
  const apps = await prisma.jobApplication.findMany({
    where: { job: { postedByUserId: pmUserId } },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true, status: true, createdAt: true, applicationData: true, applicantRole: true, proposedRate: true, introduction: true, note: true,
      applicant: { select: { id: true, name: true, providerProfile: { select: { businessName: true, coreServices: true } }, workerProfile: { select: { servicesOffered: true } } } },
      job: { select: { id: true, title: true, status: true, category: true, forParticipantUserId: true, scheduledStartAt: true } },
    },
  });
  return apps.map((a) => {
    const h = handoffOf(a);
    return {
      id: a.id, status: a.status, createdAt: a.createdAt, applicantRole: a.applicantRole,
      proposedRate: a.proposedRate == null ? null : Number(a.proposedRate),
      introduction: a.introduction ?? a.note ?? null,
      professional: { id: a.applicant.id, name: a.applicant.providerProfile?.businessName || a.applicant.name, services: a.applicant.providerProfile?.coreServices ?? a.applicant.workerProfile?.servicesOffered ?? [] },
      referral: a.job,
      handoff: h,
      // Post-connection checklist items still to complete (never blocks the connection).
      missing: readinessMissing(h),
      respondBy: handoffRespondBy(h, a.job.scheduledStartAt)?.toISOString() ?? null,
    };
  });
}

/** Referral list with the demo's display status (Draft, Live, Proposed to participant, Offer sent, Connected, Gap reopened, Paused, Closed). */
export async function listWorkspaceReferrals(pmUserId: string) {
  const jobs = await prisma.supportRequest.findMany({
    where: { postedByUserId: pmUserId },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true, title: true, status: true, urgency: true, category: true, suburb: true, state: true, scheduledStartAt: true,
      visibilityTarget: true, createdAt: true, isRecurring: true, applicationDeadlineAt: true, forParticipantUserId: true, closedReasonCategory: true,
      forParticipant: { select: { name: true } },
      applications: { select: { id: true, status: true, applicationData: true } },
    },
  });
  return jobs.map(({ applications, forParticipant, ...j }) => {
    const stages = applications.map((a) => handoffOf(a).stage);
    const connected = stages.includes("CONNECTED");
    const proposed = stages.includes("PROPOSED");
    const offerSent = stages.includes("PARTICIPANT_APPROVED");
    const gap = !connected && stages.some((s) => s === "PARTICIPANT_DECLINED" || s === "PROFESSIONAL_DECLINED" || s === "GAP_REOPENED");
    const paused = !!j.visibilityTarget?.startsWith("PAUSED:");
    const display = j.status === "DRAFT" ? "Draft"
      : j.status === "CANCELLED" || j.status === "COMPLETED" || j.status === "CONFIRMED" ? "Closed"
      : connected ? "Connected"
      : offerSent ? "Offer sent"
      : proposed ? "Proposed to participant"
      : gap ? "Gap reopened"
      : paused ? "Paused"
      : "Live";
    return {
      ...j,
      participantShort: forParticipant ? initials(forParticipant.name) : null,
      responses: applications.filter((a) => !["WITHDRAWN"].includes(a.status)).length,
      newResponses: applications.filter((a) => a.status === "INTERESTED" && handoffOf(a).stage === "RESPONSE").length,
      display,
      paused,
    };
  });
}

/** Handoffs that are waiting on the participant, the professional or this Plan Manager. */
export async function listHandoffs(pmUserId: string) {
  return (await listResponses(pmUserId)).filter((r) => r.handoff.stage !== "RESPONSE");
}

/** Viewer-side: handoff steps the signed-in participant or professional needs to answer on one referral. */
export async function myHandoffActions(userId: string, jobId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { id: true, forParticipantUserId: true, scheduledStartAt: true, postedBy: { select: { roles: { select: { role: true } } } } } });
  if (!job || !job.postedBy.roles.some((r) => r.role === "PLAN_MANAGER")) return [];
  // The participant sees every response on their referral; anyone else sees only their own.
  // (Prisma drops an empty `{}` inside OR, so the filter has to be switched, not widened.)
  const apps = await prisma.jobApplication.findMany({
    where: job.forParticipantUserId === userId ? { jobId } : { jobId, applicantUserId: userId },
    select: { id: true, applicantUserId: true, applicationData: true, applicant: { select: { name: true, providerProfile: { select: { businessName: true } } } } },
  });
  return apps.map((a) => {
    const h = handoffOf(a);
    const role = a.applicantUserId === userId ? "PROFESSIONAL" : "PARTICIPANT";
    const pending = role === "PARTICIPANT" ? h.stage === "PROPOSED" : h.stage === "PARTICIPANT_APPROVED";
    const respondBy = role === "PROFESSIONAL" ? handoffRespondBy(h, job.scheduledStartAt)?.toISOString() ?? null : null;
    return { appId: a.id, role, stage: h.stage, pending, respondBy, professional: a.applicant.providerProfile?.businessName || a.applicant.name };
  }).filter((x) => x.stage !== "RESPONSE");
}

// ─── Closing a referral ───────────────────────────────────────────────────────

const CLOSE_AS = {
  CANCELLED:         { outcome: "CANCELLED",      category: "PM_CANCELLED" },
  SERVICE_GAP:       { outcome: "UNFILLED",       category: "PM_SERVICE_GAP" },
  CLOSED_EXTERNALLY: { outcome: "NOT_PROCEEDING", category: FILLED_EXTERNALLY },
} as const;

async function ownReferral(pmUserId: string, jobId: string) {
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { id: true, postedByUserId: true, forParticipantUserId: true } });
  if (!job) throw new NotFoundError("Referral not found");
  if (job.postedByUserId !== pmUserId) throw new ForbiddenError("This isn't your referral.");
  return job;
}

/** Closing a referral records the outcome only; it cancels no service agreement or existing support. */
export async function closeReferral(pmUserId: string, jobId: string, input: CloseReferralInput) {
  const job = await ownReferral(pmUserId, jobId);
  await requirePmPermission(pmUserId, job.forParticipantUserId, "RECORD_OUTCOMES");
  return closeOpenRequest(jobId, pmUserId, { ...CLOSE_AS[input.outcome], note: input.reason });
}

// ─── Private referral record: owner, follow-up date and notes ─────────────────

export async function getReferralRecord(pmUserId: string, jobId: string) {
  await ownReferral(pmUserId, jobId);
  const record = await db.pmReferralRecord.findUnique({ where: { jobId } });
  return record ?? { jobId, planManagerUserId: pmUserId, ownerTeamMemberId: null, followUpAt: null, notes: [] };
}

export async function saveReferralRecord(pmUserId: string, jobId: string, input: ReferralRecordInput) {
  const job = await ownReferral(pmUserId, jobId);
  await requirePmPermission(pmUserId, job.forParticipantUserId, "VIEW");
  if (input.ownerTeamMemberId) {
    const member = await db.orgTeamMember.findFirst({
      where: { id: input.ownerTeamMemberId, ownerUserId: pmUserId, ownerRole: "PLAN_MANAGER", status: { not: "DEACTIVATED" }, assignedCaseIds: { has: job.forParticipantUserId } },
      select: { id: true },
    });
    if (!member) throw new BadRequestError("Choose a team member who is assigned to this participant case.");
  }
  const data = {
    ...(input.ownerTeamMemberId !== undefined ? { ownerTeamMemberId: input.ownerTeamMemberId } : {}),
    ...(input.followUpAt !== undefined ? { followUpAt: input.followUpAt ? new Date(input.followUpAt) : null } : {}),
  };
  return db.pmReferralRecord.upsert({ where: { jobId }, create: { jobId, planManagerUserId: pmUserId, ...data }, update: data });
}

export async function addReferralNote(pmUserId: string, jobId: string, note: string) {
  const job = await ownReferral(pmUserId, jobId);
  await requirePmPermission(pmUserId, job.forParticipantUserId, "VIEW");
  const current = await db.pmReferralRecord.findUnique({ where: { jobId }, select: { notes: true } });
  const notes = [...(Array.isArray(current?.notes) ? current.notes : []), { id: `n-${Date.now()}`, text: note, at: new Date().toISOString() }] as Prisma.InputJsonValue;
  return db.pmReferralRecord.upsert({ where: { jobId }, create: { jobId, planManagerUserId: pmUserId, notes }, update: { notes } });
}

/** Follow-up dates for the Follow-up Calendar. */
// ─── Plan Manager demo "Shared requests" ──────────────────────────────────────
// Open requests posted by someone else for a participant whose case has approved, current Plan Manager access.
// Only the shared summary is returned: no address, no participant identity beyond the case's preferred name.

async function sharedParticipantIds(pmUserId: string) {
  const cases: CaseRow[] = await db.pmCase.findMany({ where: { planManagerUserId: pmUserId, permissionStatus: "APPROVED", archivedAt: null } });
  return cases.filter((c) => !authorityLapsed(c) && cleanPerms(c.approvedPermissions).includes("VIEW")).map((c) => c.participantUserId);
}

export async function listSharedRequests(pmUserId: string) {
  const ids = await sharedParticipantIds(pmUserId);
  if (!ids.length) return [];
  const jobs = await prisma.supportRequest.findMany({
    where: { forParticipantUserId: { in: ids }, postedByUserId: { not: pmUserId }, status: "OPEN", scheduledStartAt: { gt: new Date() } },
    orderBy: { scheduledStartAt: "asc" },
    take: 100,
    select: {
      id: true, title: true, urgency: true, category: true, suburb: true, scheduledStartAt: true, description: true, fundingType: true,
      postedByUserId: true, forParticipantUserId: true, postedBy: { select: { roles: { select: { role: true } } } },
    },
  });
  return jobs.map(({ postedBy, postedByUserId, forParticipantUserId, ...j }) => ({
    ...j,
    participantId: forParticipantUserId,
    poster: postedByUserId === forParticipantUserId ? "Participant"
      : postedBy.roles.some((r) => r.role === "COORDINATOR") ? "Support Coordinator"
      : postedBy.roles.some((r) => r.role === "PROVIDER") ? "Provider" : "Participant",
  }));
}

/** "Suggest professional to request owner": sends the poster a profile suggestion. Links no case, shares no private details. */
export async function suggestProfessional(pmUserId: string, jobId: string, professionalUserId: string, message: string) {
  await requireBasic(pmUserId);
  const ids = await sharedParticipantIds(pmUserId);
  const job = await prisma.supportRequest.findUnique({ where: { id: jobId }, select: { id: true, title: true, status: true, postedByUserId: true, forParticipantUserId: true } });
  if (!job || job.status !== "OPEN" || job.postedByUserId === pmUserId || !ids.includes(job.forParticipantUserId)) throw new NotFoundError("That shared request isn't available.");
  const pro = await prisma.user.findUnique({ where: { id: professionalUserId }, select: { id: true, name: true, status: true, roles: { select: { role: true } } } });
  if (!pro || pro.status !== "ACTIVE" || !pro.roles.some((r) => r.role === "PROVIDER" || r.role === "SUPPORT_WORKER")) throw new BadRequestError("Choose a provider or support worker.");
  const text = (message ?? "").trim().slice(0, 1000);
  if (!text) throw new BadRequestError("Write a message to the request owner.");
  await notify.sendPushNotification(job.postedByUserId, "A Plan Manager suggested a professional",
    `${pro.name} may suit "${job.title}". ${text}`, { jobId, professionalUserId }, "NEW_MESSAGE");
  return { suggested: true };
}

export async function listFollowUps(pmUserId: string) {
  const records = await db.pmReferralRecord.findMany({ where: { planManagerUserId: pmUserId, followUpAt: { not: null } }, orderBy: { followUpAt: "asc" }, take: 200 });
  const jobs = await prisma.supportRequest.findMany({ where: { id: { in: records.map((r) => r.jobId) }, postedByUserId: pmUserId }, select: { id: true, title: true, forParticipantUserId: true } });
  const byId = new Map(jobs.map((j) => [j.id, j]));
  return records.filter((r) => byId.has(r.jobId)).map((r) => ({ jobId: r.jobId, title: byId.get(r.jobId)!.title, participantId: byId.get(r.jobId)!.forParticipantUserId, followUpAt: r.followUpAt }));
}

// ─── Reports ──────────────────────────────────────────────────────────────────

/** The four report tiles, open needs per participant and the rows for the CSV export. Approved cases only. */
export async function getReport(pmUserId: string) {
  const [cases, referrals] = await Promise.all([listCases(pmUserId), listWorkspaceReferrals(pmUserId)]);
  const visible = new Map(cases.filter((c) => c.approvedPermissions.includes("VIEW")).map((c) => [c.participant.id, c.participant.name]));
  const rows = referrals.filter((r) => visible.has(r.forParticipantUserId));
  const count = (list: typeof rows, display: string) => list.filter((r) => r.display === display).length;
  return {
    totals: {
      openReferrals: count(rows, "Live"),
      unresolvedGaps: count(rows, "Gap reopened"),
      pendingReadiness: rows.filter((r) => r.display === "Proposed to participant" || r.display === "Offer sent").length,
      connected: count(rows, "Connected"),
    },
    openNeeds: [...visible].map(([participantId, name]) => {
      const own = rows.filter((r) => r.forParticipantUserId === participantId);
      return { participantId, name, openReferrals: count(own, "Live"), gaps: count(own, "Gap reopened") };
    }),
    rows: rows.map((r) => ({ participantId: r.forParticipantUserId, title: r.title, participant: visible.get(r.forParticipantUserId)!, service: r.category, status: r.display, area: r.suburb })),
  };
}

// ─── Documents & templates ────────────────────────────────────────────────────

export async function listItems(pmUserId: string) {
  return db.pmWorkspaceItem.findMany({ where: { planManagerUserId: pmUserId }, orderBy: { updatedAt: "desc" }, take: 500 });
}

export async function createItem(pmUserId: string, input: PmItemInput) {
  return db.pmWorkspaceItem.create({ data: { planManagerUserId: pmUserId, ...input } });
}

export async function updateItem(pmUserId: string, id: string, input: PmItemInput) {
  const item = await db.pmWorkspaceItem.findFirst({ where: { id, planManagerUserId: pmUserId }, select: { kind: true } });
  if (!item) throw new NotFoundError("Record not found");
  if ((item.kind === "DOCUMENT_RECORD") !== (input.kind === "DOCUMENT_RECORD")) throw new BadRequestError("A template can't be changed into a document record.");
  return db.pmWorkspaceItem.update({ where: { id }, data: input });
}

export async function deleteItem(pmUserId: string, id: string) {
  const { count } = await db.pmWorkspaceItem.deleteMany({ where: { id, planManagerUserId: pmUserId } });
  if (count === 0) throw new NotFoundError("Record not found");
  await removeRecordFile(pmUserId, `item:${id}`);
}
