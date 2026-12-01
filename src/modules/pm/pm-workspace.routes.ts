// Plan Manager workspace routes (client guide, 5 Nov 2026), mounted on /pm next to the original PM routes.
import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError, BadRequestError } from "../../lib/errors";
import { uploadMiddleware } from "../../middleware/upload.middleware";
import { success } from "../../utils/response";
import * as svc from "./pm-workspace.service";
import { parse } from "../../utils/validate";
import { closeReferralSchema, referralRecordSchema, referralNoteSchema, pmItemSchema } from "../../validators/pm-workspace.schema";

const router = Router();
router.use(requireAuth);
const uid = (req: Request) => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const pm = requireRole("PLAN_MANAGER");

// Participant cases
router.get("/cases", pm, asyncHandler(async (req: Request, res: Response) => success(res, { cases: await svc.listCases(uid(req)) })));
router.post("/cases/managed", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.createManagedCase(uid(req), body(req) as Parameters<typeof svc.createManagedCase>[1]) }, 201)));
router.post("/cases/connect", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.connectParticipant(uid(req), String(body(req).email ?? ""), body(req) as svc.CaseInput) })));
router.get("/cases/:participantId", pm, asyncHandler(async (req: Request, res: Response) => success(res, await svc.getCase(uid(req), req.params.participantId))));
router.put("/cases/:participantId", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.saveCase(uid(req), req.params.participantId, body(req) as svc.CaseInput) })));
router.post("/cases/:participantId/notes", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addCaseNote(uid(req), req.params.participantId, String(body(req).text ?? "")) })));
router.post("/cases/:participantId/files", pm, uploadMiddleware.single("file"), asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addCaseFile(uid(req), req.params.participantId, String(body(req).name ?? req.file?.originalname ?? ""), body(req).type, req.file) })));
router.get("/cases/:participantId/files/:fileId", pm, asyncHandler(async (req: Request, res: Response) => success(res, await svc.caseFileLink(uid(req), req.params.participantId, req.params.fileId))));
router.post("/workspace/items/:id/file", pm, uploadMiddleware.single("file"), asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) throw new BadRequestError("Choose a file to upload.");
  await svc.attachItemFile(uid(req), req.params.id, req.file);
  success(res, { stored: true }, 201);
}));
router.get("/workspace/items/:id/file", pm, asyncHandler(async (req: Request, res: Response) => success(res, await svc.itemFileLink(uid(req), req.params.id))));
router.patch("/cases/:participantId/archive", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.archiveCase(uid(req), req.params.participantId, body(req).archived !== false) })));

// Referrals, responses and handoffs
router.get("/workspace/referrals", pm, asyncHandler(async (req: Request, res: Response) => success(res, { referrals: await svc.listWorkspaceReferrals(uid(req)) })));
router.get("/workspace/responses", pm, asyncHandler(async (req: Request, res: Response) => success(res, { responses: await svc.listResponses(uid(req)) })));
router.get("/workspace/handoffs", pm, asyncHandler(async (req: Request, res: Response) => success(res, { handoffs: await svc.listHandoffs(uid(req)) })));
router.patch("/referrals/:jobId/responses/:appId/propose", pm, asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.proposeToParticipant(uid(req), req.params.jobId, req.params.appId) })));
router.patch("/referrals/:jobId/responses/:appId/readiness", pm, asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.updateReadiness(uid(req), req.params.jobId, req.params.appId, body(req) as svc.Readiness) })));
router.patch("/referrals/:jobId/responses/:appId/reissue", pm, asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.reissueHandoff(uid(req), req.params.jobId, req.params.appId) })));
router.patch("/referrals/:jobId/responses/:appId/connected", pm, asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.recordConnected(uid(req), req.params.jobId, req.params.appId) })));
router.patch("/referrals/:jobId/responses/:appId/reopen", pm, asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.reopenGap(uid(req), req.params.jobId, req.params.appId, String(body(req).reason ?? "")) })));

// Closing, private referral record and follow-ups
router.patch("/referrals/:jobId/close", pm, asyncHandler(async (req: Request, res: Response) => success(res, { job: await svc.closeReferral(uid(req), req.params.jobId, parse(closeReferralSchema, req.body)) })));
router.get("/referrals/:jobId/record", pm, asyncHandler(async (req: Request, res: Response) => success(res, { record: await svc.getReferralRecord(uid(req), req.params.jobId) })));
router.put("/referrals/:jobId/record", pm, asyncHandler(async (req: Request, res: Response) => success(res, { record: await svc.saveReferralRecord(uid(req), req.params.jobId, parse(referralRecordSchema, req.body)) })));
router.post("/referrals/:jobId/record/notes", pm, asyncHandler(async (req: Request, res: Response) => success(res, { record: await svc.addReferralNote(uid(req), req.params.jobId, parse(referralNoteSchema, req.body).text) })));
router.get("/workspace/shared-requests", pm, asyncHandler(async (req: Request, res: Response) => success(res, { requests: await svc.listSharedRequests(uid(req)) })));
router.post("/workspace/shared-requests/:jobId/suggest", pm, asyncHandler(async (req: Request, res: Response) => success(res, await svc.suggestProfessional(uid(req), req.params.jobId, String(body(req).professionalUserId ?? ""), String(body(req).message ?? "")))));
router.get("/workspace/follow-ups", pm, asyncHandler(async (req: Request, res: Response) => success(res, { followUps: await svc.listFollowUps(uid(req)) })));

// Reports, documents and templates
router.get("/workspace/report", pm, asyncHandler(async (req: Request, res: Response) => success(res, { report: await svc.getReport(uid(req)) })));
router.get("/workspace/items", pm, asyncHandler(async (req: Request, res: Response) => success(res, { items: await svc.listItems(uid(req)) })));
router.post("/workspace/items", pm, asyncHandler(async (req: Request, res: Response) => success(res, { item: await svc.createItem(uid(req), parse(pmItemSchema, req.body)) }, 201)));
router.put("/workspace/items/:id", pm, asyncHandler(async (req: Request, res: Response) => success(res, { item: await svc.updateItem(uid(req), req.params.id, parse(pmItemSchema, req.body)) })));
router.delete("/workspace/items/:id", pm, asyncHandler(async (req: Request, res: Response) => { await svc.deleteItem(uid(req), req.params.id); success(res, { removed: true }); }));

// Participant: approve / decline / revoke a Plan Manager's requested access
router.get("/my-cases", asyncHandler(async (req: Request, res: Response) => success(res, { cases: await svc.listMyPmCases(uid(req)) })));
router.patch("/my-cases/:caseId", asyncHandler(async (req: Request, res: Response) => {
  const b = body(req);
  const action = b.action === "DECLINE" ? "DECLINE" : b.action === "REVOKE" ? "REVOKE" : "APPROVE";
  success(res, { case: await svc.respondToPmCase(uid(req), req.params.caseId, action, Array.isArray(b.permissions) ? (b.permissions as string[]) : undefined) });
}));

// Participant decision and professional handoff views on a Plan Manager referral
router.get("/handoff/:jobId/mine", asyncHandler(async (req: Request, res: Response) => success(res, { actions: await svc.myHandoffActions(uid(req), req.params.jobId) })));
router.patch("/handoff/:jobId/:appId/participant", asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.participantDecision(uid(req), req.params.jobId, req.params.appId, body(req).approve === true, String(body(req).reason ?? "")) })));
router.patch("/handoff/:jobId/:appId/professional", asyncHandler(async (req: Request, res: Response) => success(res, { application: await svc.professionalHandoff(uid(req), req.params.jobId, req.params.appId, body(req).accept === true, String(body(req).reason ?? "")) })));

export default router;
