import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";
import { createSupportPersonSchema } from "../../validators/support-person.schema";
import * as svc from "./support-person.service";

const router = Router();

router.use(requireAuth, requireRole("PARTICIPANT"));

function userId(req: Request): string {
  if (!req.user) throw new UnauthorizedError();
  return req.user.id;
}

// GET /support-persons
router.get("/", asyncHandler(async (req: Request, res: Response) => {
  success(res, { supportPersons: await svc.listSupportPersons(userId(req)) });
}));

// POST /support-persons
router.post("/", asyncHandler(async (req: Request, res: Response) => {
  const input = parse(createSupportPersonSchema, req.body);
  success(res, { supportPerson: await svc.addSupportPerson(userId(req), input) }, 201);
}));

// PATCH /support-persons/:id/withdraw
router.patch("/:id/withdraw", asyncHandler(async (req: Request, res: Response) => {
  success(res, { supportPerson: await svc.withdrawSupportPerson(userId(req), req.params.id) });
}));

// DELETE /support-persons/:id
router.delete("/:id", asyncHandler(async (req: Request, res: Response) => {
  await svc.removeSupportPerson(userId(req), req.params.id);
  success(res, { removed: true });
}));

export default router;
