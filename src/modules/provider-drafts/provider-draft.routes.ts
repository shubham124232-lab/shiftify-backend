// Provider "Save draft" for the Branch, Administrator invitation and Service line popups (client demo, Nov 2026).
// A draft is the half-filled form, kept per organisation, kind and record so the popup can reopen where it stopped.
// Nothing is created or invited until the form itself is saved.

import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import { UnauthorizedError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { success } from "../../utils/response";
import { parse } from "../../utils/validate";

const router = Router();
router.use(requireAuth, requireRole("PROVIDER"));

const uid = (req: Request) => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };

const kindSchema = z.enum(["BRANCH", "ADMINISTRATOR", "SERVICE_LINE"]);
const refSchema = z.string().max(80).default("new");
const putSchema = z.object({ refId: refSchema, data: z.record(z.string(), z.unknown()) });

router.get("/:kind", asyncHandler(async (req: Request, res: Response) => {
  const kind = parse(kindSchema, req.params.kind);
  const refId = parse(refSchema, typeof req.query.refId === "string" ? req.query.refId : undefined);
  const draft = await prisma.providerFormDraft.findUnique({ where: { providerUserId_kind_refId: { providerUserId: uid(req), kind, refId } } });
  success(res, { draft: draft ? { data: draft.data, updatedAt: draft.updatedAt } : null });
}));

router.put("/:kind", asyncHandler(async (req: Request, res: Response) => {
  const kind = parse(kindSchema, req.params.kind);
  const { refId, data } = parse(putSchema, req.body);
  const where = { providerUserId_kind_refId: { providerUserId: uid(req), kind, refId } };
  const draft = await prisma.providerFormDraft.upsert({
    where, update: { data: data as object }, create: { providerUserId: uid(req), kind, refId, data: data as object },
  });
  success(res, { draft: { data: draft.data, updatedAt: draft.updatedAt } });
}));

router.delete("/:kind", asyncHandler(async (req: Request, res: Response) => {
  const kind = parse(kindSchema, req.params.kind);
  const refId = parse(refSchema, typeof req.query.refId === "string" ? req.query.refId : undefined);
  await prisma.providerFormDraft.deleteMany({ where: { providerUserId: uid(req), kind, refId } });
  success(res, { ok: true });
}));

export default router;
