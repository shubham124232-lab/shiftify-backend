import type { Request, Response } from "express";
import { UnauthorizedError, BadRequestError, ForbiddenError, NotFoundError } from "../../lib/errors";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";
import * as svc from "./job.service";
import * as applicantDocs from "./applicant-documents.service";
import { assignScopeOf, providerActor, hasCap, canSeeBranch, viewerCapabilitiesFor, type ProviderActor } from "./provider-permissions";
import { prisma } from "../../lib/prisma";

// Adds viewerCapabilities (display hint for Web) to each request row a Provider can see.
async function withCapabilities<T extends { id: string }>(actor: ProviderActor, rows: T[]): Promise<(T & { viewerCapabilities: string[] })[]> {
  if (rows.length === 0) return [];
  const meta = await prisma.supportRequest.findMany({
    where:  { id: { in: rows.map((r) => r.id) } },
    select: { id: true, postedByUserId: true, branchId: true, createdByActorUserId: true },
  });
  const caps = await viewerCapabilitiesFor(actor, meta);
  return rows.map((r) => ({ ...r, viewerCapabilities: caps[r.id] ?? [] }));
}
import {
  createJobSchema,
  publishJobSchema,
  jobFiltersSchema,
  liveDashboardFiltersSchema,
  applyJobSchema,
  offerTermsSchema,
  raiseConcernSchema,
  cancelJobSchema,
  counterDecisionSchema,
  createReplacementSchema,
  assignWorkerSchema,
  sendMessageSchema,
  createInvoiceSchema,
  proposeMeetAndGreetSchema,
  respondMeetAndGreetSchema,
  createChangeRequestSchema,
  completeJobSchema,
  workerPaymentStatusSchema,
  respondChangeRequestSchema,
  closeConnectionSchema,
  filledExternallySchema,
  extendJobSchema,
  notifyRunningLateSchema,
  saveWorkerNoteSchema,
  bookmarkJobSchema,
  updateDraftJobSchema,
  archiveThreadSchema,
} from "../../validators/job.schema";
import type { UserRole } from "@prisma/client";
import { syncNetworkInvites } from "../pm/pm.service";

function role(req: Request): UserRole {
  if (!req.activeRole) throw new UnauthorizedError("No active role");
  return req.activeRole;
}

// POST /jobs
export async function createJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(createJobSchema, req.body);
  const job  = await svc.createJob(req.user.id, role(req), data, req.actorUserId ?? req.user.id);
  success(res, { job }, 201);
}

// GET /jobs
export async function listJobs(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const filters = parse(jobFiltersSchema, req.query);
  const result  = await svc.listJobs(req.user.id, role(req), filters);
  success(res, result);
}

// GET /jobs/live-dashboard
export async function listLiveDashboardJobs(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const filters = parse(liveDashboardFiltersSchema, req.query);
  const result  = await svc.listLiveDashboardJobs(req.user.id, role(req), filters);
  success(res, result);
}

// GET /jobs/my
export async function listMyJobs(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const limitN = Number(req.query.limit);
  const page = Number.isInteger(limitN) && limitN > 0
    ? { limit: Math.min(limitN, 100), offset: Math.max(0, Number.parseInt(String(req.query.offset ?? "0"), 10) || 0) }
    : undefined;
  const result = await svc.listMyJobs(req.user.id, role(req), status, page);
  const actor = providerActor(req);
  if (actor) {
    // Branch isolation: drop organisation requests outside this administrator's branches (detail route returns 404 for them).
    const meta = await prisma.supportRequest.findMany({
      where:  { id: { in: result.jobs.map((j) => j.id) } },
      select: { id: true, postedByUserId: true, branchId: true },
    });
    const hidden = new Set(meta.filter((m) => m.postedByUserId === actor.orgId && !canSeeBranch(actor, m.branchId)).map((m) => m.id));
    result.jobs = result.jobs.filter((j) => !hidden.has(j.id));
    result.jobs = await withCapabilities(actor, result.jobs);
  }
  success(res, result);
}

// GET /jobs/:id
export async function getJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.getJob(req.params.id, req.user.id, role(req));
  const actor = providerActor(req);
  if (actor && job) {
    // Branch isolation: an organisation request outside this administrator's branches is not shown (same 404 as the action routes).
    const meta = await prisma.supportRequest.findUnique({ where: { id: req.params.id }, select: { postedByUserId: true, branchId: true } });
    if (meta && meta.postedByUserId === actor.orgId && !canSeeBranch(actor, meta.branchId)) throw new NotFoundError("Request not found");
    // Embedded applicants follow the same rules as GET /:id/applications: none without applicants.list, summary only without applicants.profile.
    const j = job as unknown as Record<string, unknown>;
    if (meta?.postedByUserId === actor.orgId && Array.isArray(j.applications)) {
      if (!hasCap(actor, "AR")) j.applications = [];
      else if (!hasCap(actor, "AP")) j.applications = (j.applications as Record<string, unknown>[]).map(applicantSummary);
    }
    const [withCaps] = await withCapabilities(actor, [job as unknown as { id: string }]);
    success(res, { job: withCaps });
    return;
  }
  success(res, { job });
}

// PATCH /jobs/:id/cancel
export async function cancelJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(cancelJobSchema, req.body);
  const job  = await svc.cancelJob(req.params.id, req.user.id, role(req), data);
  success(res, { job });
}

// POST /jobs/:id/replacement — SC-04-05 manual "Find Replacement"
export async function createReplacementRequest(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(createReplacementSchema, req.body);
  const job  = await svc.createReplacementRequest(req.params.id, req.user.id, role(req), data, req.actorUserId ?? req.user.id);
  success(res, { job }, 201);
}

// POST /jobs/:id/duplicate — participant portfolio "Repeat previous request"
export async function duplicateJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.duplicateJob(req.params.id, req.user.id, req.actorUserId ?? req.user.id);
  success(res, { job }, 201);
}

// PATCH /jobs/:id — SC-PT05 "Repeat support" edit, DRAFT-only
export async function updateDraftJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(updateDraftJobSchema, req.body);
  const job = await svc.updateDraftJob(req.params.id, req.user.id, data);
  success(res, { job });
}

// DELETE /jobs/:id — unpublished drafts only
export async function deleteDraftJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  await svc.deleteDraftJob(req.params.id, req.user.id);
  success(res, { removed: true });
}

// GET /jobs/:id/activity
export async function getJobActivity(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { activity: await svc.getJobActivity(req.params.id, req.user.id) });
}

// PATCH /jobs/:id/filled-externally
export async function markFilledExternally(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const { note } = parse(filledExternallySchema, req.body);
  success(res, { job: await svc.markFilledExternally(req.params.id, req.user.id, note) });
}

// PATCH /jobs/:id/publish
export async function publishJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.publishJob(req.params.id, req.user.id, role(req), { authorityConfirmed: req.body?.authorityConfirmed === true });
  success(res, { job });
}

// PATCH /jobs/:id/assign-worker
export async function assignWorker(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(assignWorkerSchema, req.body);
  const job  = await svc.assignWorker(req.params.id, req.user.id, data, assignScopeOf(req));
  success(res, { job });
}

// PATCH /jobs/:id/confirm-assignment
export async function confirmAssignment(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const body = (req.body ?? {}) as { workerUserId?: unknown; rosterAuthorityConfirmed?: unknown; handoverConfirmed?: unknown };
  const namedWorker = typeof body.workerUserId === "string" && body.workerUserId ? body.workerUserId : undefined;
  // Naming a worker at acceptance is a worker-assignment act: the organisation needs worker.assign (WA).
  const scope = assignScopeOf(req);
  const actor = providerActor(req);
  if (namedWorker && actor && !hasCap(actor, "WA")) throw new ForbiddenError("Your role cannot assign workers.");
  const job = await svc.confirmAssignment(req.params.id, req.user.id, {
    workerUserId: namedWorker,
    rosterAuthorityConfirmed: body.rosterAuthorityConfirmed === true,
    handoverConfirmed: body.handoverConfirmed === true,
  }, scope);
  success(res, { job });
}

// PATCH /jobs/:id/start
export async function confirmAttendance(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.confirmAttendance(req.params.id, req.user.id);
  success(res, { job });
}

export async function startJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.startJob(req.params.id, req.user.id);
  success(res, { job });
}

// PATCH /jobs/:id/complete
export async function completeJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(completeJobSchema, req.body ?? {});
  const job = await svc.completeJob(req.params.id, req.user.id, data);
  success(res, { job });
}

// PATCH /jobs/:id/worker-payment — the worker's own "paid / not paid" record (Window 41)
export async function setWorkerPaymentStatus(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(workerPaymentStatusSchema, req.body);
  const job = await svc.setWorkerPaymentStatus(req.params.id, req.user.id, data.paid);
  success(res, { job });
}

// GET /jobs/earnings/mine — completed support with the payment-status buckets (Window 41)
export async function listMyEarnings(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await svc.listMyEarnings(req.user.id));
}

// PATCH /jobs/:id/confirm
export async function confirmJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.confirmJob(req.params.id, req.user.id);
  success(res, { job });
}

// POST /jobs/:id/apply
export async function applyToJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(applyJobSchema, req.body);
  const app  = await svc.applyToJob(req.params.id, req.user.id, role(req), data);
  success(res, { application: app }, 201);
}

// Summary fields an INTAKE actor may see for each applicant (approved: "authorised applicant summaries").
const SUMMARY_KEYS = ["id", "status", "applicantRole", "applicantUserId", "createdAt", "rating", "rate", "responseType", "availability", "proposedStartAt", "proposedEndAt", "ndiaEligible", "bestScore", "bestMatch"];
function applicantSummary(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of SUMMARY_KEYS) if (k in row) out[k] = row[k];
  const app = (row.applicant ?? {}) as Record<string, unknown>;
  out.applicant = { id: app.id, name: app.name, avatarUrl: app.avatarUrl, providerSummary: app.providerSummary ?? null };
  return out;
}

// GET /jobs/:id/applications
export async function listApplications(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const q = req.query as Record<string, string | undefined>;
  const num = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const role = q.role === "SUPPORT_WORKER" || q.role === "PROVIDER" ? q.role : undefined;
  const availability = q.availability === "FULL" || q.availability === "PARTIAL" ? q.availability : undefined;
  const sort = (["best", "rating", "rate", "newest"] as const).find((x) => x === q.sort);
  const result = await svc.listApplications(req.params.id, req.user.id, { page: num(q.page), pageSize: num(q.pageSize), role, availability, sort });
  // INTAKE (no applicants.profile): summary only. Notes, offer data, documents and contact details are removed.
  const actor = providerActor(req);
  if (actor && !hasCap(actor, "AP")) {
    const r = result as unknown as Record<string, unknown>;
    const key = Array.isArray(r.items) ? "items" : Array.isArray(r.applications) ? "applications" : null;
    if (key) r[key] = (r[key] as Record<string, unknown>[]).map(applicantSummary);
  }
  success(res, result);
}

// GET /jobs/:id/applications/:appId/documents  (poster only)
export async function listApplicantDocuments(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await applicantDocs.listApplicantDocuments(req.params.id, req.params.appId, req.user.id));
}

// GET /jobs/:id/applications/:appId/documents/:documentId/view  (poster only)
export async function viewApplicantDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await applicantDocs.getApplicantDocumentViewUrl(req.params.id, req.params.appId, req.params.documentId, req.user.id));
}

// GET /jobs/:id/rebook-candidates — passed-over applicants who are still free (poster only, cancelled jobs)
export async function listRebookCandidates(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const candidates = await svc.listRebookCandidates(req.params.id, req.user.id);
  success(res, { candidates });
}

// PATCH /jobs/:id/applications/:appId/rebook — book a passed-over applicant at once (poster only)
export async function rebookApplicant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.rebookPassedOverApplicant(req.params.id, req.params.appId, req.user.id);
  success(res, { job });
}

// PATCH /jobs/:id/applications/:appId/select
export async function selectApplicant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.selectApplicant(req.params.id, req.params.appId, req.user.id, parse(offerTermsSchema, req.body ?? {}));
  success(res, { job });
}

// POST /jobs/:id/featured-shift
export async function purchaseFeaturedShift(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const purchase = await svc.purchaseFeaturedShift(req.params.id, req.user.id);
  success(res, { purchase });
}

// PATCH /jobs/:id/applications/:appId/shortlist
export async function shortlistApplicant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const app = await svc.shortlistApplicant(req.params.id, req.params.appId, req.user.id);
  success(res, { application: app });
}

// PATCH /jobs/:id/applications/:appId/unshortlist
export async function unshortlistApplicant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { application: await svc.unshortlistApplicant(req.params.id, req.params.appId, req.user.id) });
}

// PATCH /jobs/:id/applications/:appId/decline
export async function declineApplicant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : undefined;
  const app = await svc.declineApplicant(req.params.id, req.params.appId, req.user.id, reason || undefined);
  success(res, { application: app });
}

// PATCH /jobs/:id/applications/:appId/note — poster-private shortlist note
export async function setApplicationNote(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 1000) : "";
  const app = await svc.setApplicationNote(req.params.id, req.params.appId, req.user.id, note);
  success(res, { application: app });
}

// PATCH /jobs/:id/applications/:appId/withdraw
export async function withdrawApplication(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const app = await svc.withdrawApplication(req.params.id, req.user.id);
  success(res, { application: app });
}

// PATCH /jobs/:id/close-connection
export async function closeConnection(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(closeConnectionSchema, req.body);
  const job  = await svc.closeConnection(req.params.id, req.user.id, data);
  success(res, { job });
}

// PATCH /jobs/:id/save
export async function bookmarkJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(bookmarkJobSchema, req.body);
  const bookmark = await svc.bookmarkJob(req.params.id, req.user.id, data);
  success(res, { bookmark });
}

// DELETE /jobs/:id/save
export async function removeBookmark(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const result = await svc.removeBookmark(req.params.id, req.user.id);
  success(res, result);
}

// PATCH /jobs/:id/running-late
export async function notifyRunningLate(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(notifyRunningLateSchema, req.body);
  const job  = await svc.notifyRunningLate(req.params.id, req.user.id, data);
  success(res, { job });
}

// PATCH /jobs/:id/worker-note
export async function saveWorkerNote(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(saveWorkerNoteSchema, req.body);
  const job  = await svc.saveWorkerNote(req.params.id, req.user.id, data);
  success(res, { job });
}

// PATCH /jobs/:id/decline-assignment
export async function declineAssignment(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.declineAssignment(req.params.id, req.user.id);
  success(res, { job });
}

// GET /jobs/connections/mine — SW doc Window 27 "My Connections"
export async function listMyConnections(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const tabs = await svc.listMyConnections(req.user.id);
  success(res, tabs);
}

// POST /jobs/:id/meet-and-greet
export async function proposeMeetAndGreet(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(proposeMeetAndGreetSchema, req.body);
  const mag  = await svc.proposeMeetAndGreet(req.params.id, req.user.id, data);
  success(res, { meetAndGreet: mag }, 201);
}

// PATCH /jobs/meet-and-greet/:magId/respond
export async function respondToMeetAndGreet(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(respondMeetAndGreetSchema, req.body);
  const mag  = await svc.respondToMeetAndGreet(req.params.magId, req.user.id, data);
  success(res, { meetAndGreet: mag });
}

// POST /jobs/:id/change-request
export async function requestJobChange(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(createChangeRequestSchema, req.body);
  const cr   = await svc.requestJobChange(req.params.id, req.user.id, data);
  success(res, { changeRequest: cr }, 201);
}

// PATCH /jobs/change-request/:changeRequestId/respond
export async function respondToJobChange(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(respondChangeRequestSchema, req.body);
  const cr   = await svc.respondToJobChange(req.params.changeRequestId, req.user.id, data);
  success(res, { changeRequest: cr });
}

// POST /jobs/:id/messages
export async function sendMessage(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(sendMessageSchema, req.body);
  const msg  = await svc.sendMessage(req.params.id, req.user.id, data);
  success(res, { message: msg }, 201);
}

// GET /jobs/:id/messages
export async function getMessages(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const withUser = typeof req.query.with === "string" && req.query.with ? req.query.with : undefined;
  const msgs = await svc.getMessages(req.params.id, req.user.id, withUser, role(req));
  success(res, { messages: msgs });
}

// GET /jobs/messages/threads
export async function listMessageThreads(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const includeArchived = req.query.includeArchived === "true";
  const result = await svc.listMessageThreads(req.user.id, role(req), includeArchived);
  success(res, result);
}

// PATCH /jobs/:id/messages/read
export async function markThreadRead(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const threadState = await svc.markThreadRead(req.params.id, req.user.id);
  success(res, { threadState });
}

// PATCH /jobs/:id/messages/archive
export async function archiveThread(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(archiveThreadSchema, req.body);
  const threadState = await svc.archiveThread(req.params.id, req.user.id, data.archived);
  success(res, { threadState });
}

// GET /jobs/:id/invoice-recipients
export async function getInvoiceRecipients(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const result = await svc.getInvoiceRecipients(req.params.id, req.user.id, role(req));
  success(res, result);
}

// POST /jobs/:id/invoice
export async function createInvoice(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data    = parse(createInvoiceSchema, req.body);
  const invoice = await svc.createInvoice(req.params.id, req.user.id, role(req), data);
  success(res, { invoice }, 201);
}

// GET /invoices
export async function listInvoices(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const invoices = await svc.listInvoices(req.user.id, role(req));
  success(res, { invoices });
}

// PATCH /jobs/:id/publish-external — internal-first Provider record goes to the external marketplace
export async function publishJobExternally(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.publishJobExternally(req.params.id, req.user.id, role(req)) });
}

// PATCH /jobs/:id/applications/:appId/confirm — Provider confirms an offer the worker accepted
export async function confirmProviderOffer(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await svc.confirmProviderOffer(req.params.id, req.params.appId, req.user.id));
}

// PATCH /jobs/:id/question-completion — participant questions the worker's completion report
export async function questionCompletion(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.questionCompletion(req.params.id, req.user.id, String((req.body as { note?: unknown })?.note ?? "")) });
}

// PATCH /jobs/:id/pause
export async function pauseJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.pauseJob(req.params.id, req.user.id) });
}

// PATCH /jobs/:id/resume
export async function resumeJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const job = await svc.resumeJob(req.params.id, req.user.id);
  if (req.activeRole === "PLAN_MANAGER") await syncNetworkInvites(req.user.id, job.id).catch((e) => console.error("Preferred network sync failed", job.id, e));
  success(res, { job });
}

// PATCH /jobs/:id/extend
export async function extendJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(extendJobSchema, req.body);
  success(res, { job: await svc.extendJob(req.params.id, req.user.id, data) });
}

// POST /jobs/:id/rebroadcast
export async function rebroadcastJob(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await svc.rebroadcastJob(req.params.id, req.user.id));
}

// GET /jobs/:id/rosterable-workers — Provider's eligible employees for an offer it received (best match first).
export async function listRosterableWorkers(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, await svc.listRosterableWorkers(req.params.id, req.user.id, assignScopeOf(req)));
}

// POST /jobs/:id/direct-offer — offer to a suitable professional who hasn't applied.
export async function sendDirectOffer(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const userId = typeof req.body?.userId === "string" ? req.body.userId : "";
  if (!userId) throw new BadRequestError("Choose who to send the offer to.");
  success(res, { job: await svc.sendDirectOffer(req.params.id, req.user.id, req.activeRole as UserRole, userId, parse(offerTermsSchema, req.body ?? {})) });
}

// PATCH /jobs/:id/undo-offer — 10-second guarded Undo for the poster.
export async function undoOffer(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.undoOffer(req.params.id, req.user.id, typeof req.body?.appId === "string" ? req.body.appId : undefined) });
}

// PATCH /jobs/:id/withdraw-offer — poster withdraws an offer the worker has not accepted yet.
export async function withdrawOffer(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.withdrawOffer(req.params.id, req.user.id) });
}

// PATCH /jobs/:id/release-reopen — poster cancels the chosen person and reopens the request for someone else.
export async function releaseAndReopen(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(cancelJobSchema, req.body);
  success(res, { job: await svc.releaseAndReopen(req.params.id, req.user.id, role(req), data) });
}

// PATCH /jobs/:id/applications/:appId/counter — poster accepts or declines a counter rate.
export async function respondToCounter(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const { decision } = parse(counterDecisionSchema, req.body);
  success(res, { application: await svc.respondToCounter(req.params.id, req.params.appId, req.user.id, decision) });
}

// PATCH /jobs/:id/applications/:appId/accept-posted-rate — responder takes the posted rate after a declined counter.
export async function acceptPostedRate(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { application: await svc.acceptPostedRate(req.params.id, req.params.appId, req.user.id) });
}

// PATCH /jobs/:id/undo-accept — 10-second guarded Undo for the person who accepted.
export async function undoAcceptance(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.undoAcceptance(req.params.id, req.user.id) });
}

// PATCH /jobs/:id/decline-offer — decline any offer sent to the caller.
export async function declineOffer(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { job: await svc.declineOffer(req.params.id, req.user.id) });
}

// GET /jobs/my-offers — live offers addressed to the caller ("Offers to answer").
export async function listMyOffers(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { offers: await svc.listMyOffers(req.user.id) });
}

// POST /jobs/:id/concerns — Booking flow v3 Part F.
export async function raiseConcern(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parse(raiseConcernSchema, req.body);
  success(res, await svc.raiseConcern(req.params.id, req.user.id, data), 201);
}
