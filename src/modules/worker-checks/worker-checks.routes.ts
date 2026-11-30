import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { listWorkerChecks, getWorkerChecksForEngager, recordEngagementReview } from "./worker-checks.service";
import type { UserRole } from "@prisma/client";

// Engagers (Coordinators, Providers, Plan Managers) see scoped individual check summaries for workers connected to them.
const router = Router();
router.use(requireAuth, requireRole("COORDINATOR", "PROVIDER", "PLAN_MANAGER", "PARTICIPANT"));

router.get("/", asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, { workers: await listWorkerChecks(req.user.id) });
}));

router.get("/:workerId", asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, await getWorkerChecksForEngager(req.user.id, req.params.workerId));
}));

// Plan Managers get visibility only — no approval action (verification guide).
router.post("/:workerId/reviews", requireRole("COORDINATOR", "PROVIDER", "PARTICIPANT"), asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  const body = (req.body ?? {}) as { jobId?: string; engagingParty?: string; acknowledged?: boolean };
  const review = await recordEngagementReview(req.user.id, req.activeRole as UserRole, req.params.workerId, {
    jobId: typeof body.jobId === "string" ? body.jobId : null,
    engagingParty: typeof body.engagingParty === "string" ? body.engagingParty : "",
    acknowledged: body.acknowledged === true,
  });
  success(res, { review }, 201);
}));

export default router;
