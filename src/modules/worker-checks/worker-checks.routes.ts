import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { listWorkerDocuments, getWorkerDocumentsForEngager } from "./worker-checks.service";

// Engagers (Coordinators, Providers, Plan Managers) see which documents connected workers have submitted.
const router = Router();
router.use(requireAuth, requireRole("COORDINATOR", "PROVIDER", "PLAN_MANAGER", "PARTICIPANT"));

router.get("/", asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, { workers: await listWorkerDocuments(req.user.id) });
}));

router.get("/:workerId", asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, await getWorkerDocumentsForEngager(req.user.id, req.params.workerId));
}));

// POST /:workerId/reviews (engagement suitability review) was removed on 2026-11-30 with the checking
// features. The EngagementReview table and recordEngagementReview() are kept.

export default router;
