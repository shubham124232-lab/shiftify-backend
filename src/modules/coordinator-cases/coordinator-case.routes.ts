import { Router } from "express";
import type { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import * as svc from "./coordinator-case.service";

const router = Router();
router.use(requireAuth, requireRole("COORDINATOR"));

const uid = (req: Request) => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };

router.get("/:participantId", asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.getCase(uid(req), req.params.participantId) })));
router.put("/:participantId/preferences", asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.updatePreferences(uid(req), req.params.participantId, req.body?.preferences) })));
router.post("/:participantId/notes", asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addNote(uid(req), req.params.participantId, req.body?.body) }, 201)));
router.post("/:participantId/files", asyncHandler(async (req: Request, res: Response) => success(res, { case: await svc.addFile(uid(req), req.params.participantId, req.body ?? {}) }, 201)));

export default router;
