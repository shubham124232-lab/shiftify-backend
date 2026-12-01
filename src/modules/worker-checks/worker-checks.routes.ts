import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import * as svc from "./worker-checks.service";

const router = Router();
router.use(requireAuth);

function userId(req: Request): string {
  if (!req.user) throw new UnauthorizedError();
  return req.user.id;
}

// ── Support Worker, "Documents & Checks" ─────────────────────────────────────
// Declared before "/:workerId" so "me" is never read as a worker id.
const worker = requireRole("SUPPORT_WORKER");

router.get("/me", worker, asyncHandler(async (req: Request, res: Response) => {
  success(res, await svc.getWorkerChecks(userId(req)));
}));

router.put("/me/requirements", worker, asyncHandler(async (req: Request, res: Response) => {
  success(res, await svc.saveRequirements(userId(req), req.body ?? {}));
}));

router.post("/me/checks/:checkId/submit", worker, asyncHandler(async (req: Request, res: Response) => {
  success(res, await svc.submitCheck(userId(req), req.params.checkId, req.body ?? {}));
}));

router.post("/me/review-request", worker, asyncHandler(async (req: Request, res: Response) => {
  success(res, await svc.requestCheckReview(userId(req), req.body ?? {}));
}));

// ── Engagers, "Worker Checks" ────────────────────────────────────────────────
const viewer = requireRole("COORDINATOR", "PROVIDER", "PLAN_MANAGER", "PARTICIPANT");
// The Plan Manager view is read-only: a referral role gives no authority to engage a worker.
const engager = requireRole("COORDINATOR", "PROVIDER", "PARTICIPANT");

router.get("/", viewer, asyncHandler(async (req: Request, res: Response) => {
  success(res, { workers: await svc.listWorkerDocuments(userId(req)) });
}));

router.get("/:workerId", viewer, asyncHandler(async (req: Request, res: Response) => {
  success(res, await svc.getWorkerDocumentsForEngager(userId(req), req.params.workerId));
}));

router.post("/:workerId/reviews", engager, asyncHandler(async (req: Request, res: Response) => {
  const id = userId(req);
  if (!req.activeRole) throw new UnauthorizedError();
  success(res, { review: await svc.recordEngagementReview(id, req.activeRole, req.params.workerId, req.body ?? {}) }, 201);
}));

export default router;
