import { Router } from "express";
import type { Request, Response } from "express";
import type { UserRole } from "@prisma/client";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";
import { inviteTeamMemberSchema, updateTeamMemberSchema } from "../../validators/team-member.schema";
import * as svc from "./team-member.service";

const router = Router();

router.use(requireAuth, requireRole("COORDINATOR", "PLAN_MANAGER"));

function owner(req: Request): [string, UserRole] {
  if (!req.user || !req.activeRole) throw new UnauthorizedError();
  return [req.user.id, req.activeRole];
}

// GET /team-members
router.get("/", asyncHandler(async (req: Request, res: Response) => {
  success(res, { members: await svc.listTeamMembers(...owner(req)) });
}));

// POST /team-members
router.post("/", asyncHandler(async (req: Request, res: Response) => {
  const input = parse(inviteTeamMemberSchema, req.body);
  success(res, { member: await svc.inviteTeamMember(...owner(req), input) }, 201);
}));

// PATCH /team-members/:id
router.patch("/:id", asyncHandler(async (req: Request, res: Response) => {
  const input = parse(updateTeamMemberSchema, req.body);
  success(res, { member: await svc.updateTeamMember(...owner(req), req.params.id, input) });
}));

export default router;
