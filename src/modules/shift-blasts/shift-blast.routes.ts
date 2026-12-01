import { Router } from "express";
import type { Request, Response } from "express";
import type { UserRole } from "@prisma/client";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";
import { sendShiftBlastSchema, shiftBlastFiltersSchema } from "../../validators/shift-blast.schema";
import * as svc from "./shift-blast.service";

const router = Router();

router.use(requireAuth, requireRole("COORDINATOR", "PROVIDER"));

function sender(req: Request): [string, UserRole] {
  if (!req.user || !req.activeRole) throw new UnauthorizedError();
  return [req.user.id, req.activeRole];
}

// GET /shift-blasts — history
router.get("/", asyncHandler(async (req: Request, res: Response) => {
  success(res, { blasts: await svc.listBlasts(sender(req)[0]) });
}));

// POST /shift-blasts/preview — eligible recipients, exclusions and the SMS text
router.post("/preview", asyncHandler(async (req: Request, res: Response) => {
  const filters = parse(shiftBlastFiltersSchema, req.body);
  success(res, { preview: await svc.previewBlast(...sender(req), filters) });
}));

// POST /shift-blasts — record a simulated send
router.post("/", asyncHandler(async (req: Request, res: Response) => {
  const input = parse(sendShiftBlastSchema, req.body);
  success(res, { blast: await svc.sendBlast(...sender(req), input) }, 201);
}));

export default router;
