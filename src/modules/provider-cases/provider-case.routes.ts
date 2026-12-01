import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";
import * as svc from "./provider-case.service";

const router = Router();
router.use(requireAuth, requireRole("PROVIDER"));

const uid = (req: Request) => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };
// An Administrator with no Branches assigned keeps organisation-wide access (same rule as the Branch pages).
const scope = (req: Request): string[] | null => (req.providerAdmin?.branchIds.length ? req.providerAdmin.branchIds : null);

const createSchema = z.object({ name: z.string().min(1).max(60), service: z.string().min(1).max(80), suburb: z.string().min(1).max(90), branchId: z.string().uuid() });
const actionSchema = z.object({ action: z.enum(["record", "withdraw", "archive"]) });

router.get("/", asyncHandler(async (req: Request, res: Response) =>
  success(res, { cases: await svc.listCases(uid(req), scope(req), { status: String(req.query.status ?? ""), search: String(req.query.search ?? "") }) })));
router.post("/", asyncHandler(async (req: Request, res: Response) =>
  success(res, { case: await svc.createCase(uid(req), scope(req), parse(createSchema, req.body)) }, 201)));
router.get("/:id", asyncHandler(async (req: Request, res: Response) => success(res, await svc.getCase(uid(req), scope(req), req.params.id))));
router.patch("/:id/authority", asyncHandler(async (req: Request, res: Response) =>
  success(res, await svc.applyAction(uid(req), scope(req), req.params.id, parse(actionSchema, req.body).action))));

export default router;
