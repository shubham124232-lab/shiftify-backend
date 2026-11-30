// Plan Manager workspace routes (client guide, 5 Nov 2026), mounted on /pm next to the original PM routes.
import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import * as svc from "./pm-workspace.service";

const router = Router();
router.use(requireAuth);
const uid = (req: Request) => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const pm = requireRole("PLAN_MANAGER");

// Participant cases
router.get("/cases", pm, asyncHandler(async (req: Request, res: Response) => success(res, { cases: await svc.listCases(uid(req)) })));
router.post("/cases/connect", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.connectParticipant(uid(req), String(body(req).email ?? ""), body(req) as svc.CaseInput) })));
router.get("/cases/:participantId", pm, asyncHandler(async (req: Request, res: Response) => success(res, await svc.getCase(uid(req), req.params.participantId))));
router.put("/cases/:participantId", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.saveCase(uid(req), req.params.participantId, body(req) as svc.CaseInput) })));
router.post("/cases/:participantId/notes", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addCaseNote(uid(req), req.params.participantId, String(body(req).text ?? "")) })));
router.post("/cases/:participantId/files", pm, asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addCaseFile(uid(req), req.params.participantId, String(body(req).name ?? "")) })));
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
