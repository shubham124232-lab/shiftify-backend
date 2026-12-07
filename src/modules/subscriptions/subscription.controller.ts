import type { Request, Response } from "express";
import { success } from "../../utils/response";
import { BadRequestError, NotFoundError, UnauthorizedError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { resolveOffer } from "./billing-offers.service";
import * as svc from "./subscription.service";
import type { UserRole } from "@prisma/client";

// POST /subscriptions/activate
export async function activateSubscription(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const { planId, addOnPlanIds, code } = req.body as { planId?: string; addOnPlanIds?: string[]; code?: string };
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  if (code !== undefined && (typeof code !== "string" || code.length > 40)) throw new BadRequestError("Enter a valid code.");

  const result = await svc.activateAccount(req.user.id, role as UserRole, planId, addOnPlanIds ?? [], code);
  success(res, result);
}

// POST /subscriptions/quote — price a checkout (with any referral or sales code) before paying.
export async function quoteCheckout(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const { planId, code } = req.body as { planId?: string; code?: string };
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  if (!planId || typeof planId !== "string") throw new BadRequestError("Choose a plan first.");
  if (code !== undefined && (typeof code !== "string" || code.length > 40)) throw new BadRequestError("Enter a valid code.");
  const plan = await prisma.plan.findFirst({ where: { id: planId, role: role as UserRole, active: true } });
  if (!plan) throw new NotFoundError("Plan not found for your role");
  const userId = req.user.id;
  const savedCode = (await prisma.user.findUnique({ where: { id: userId }, select: { savedOfferCode: true } }))?.savedOfferCode ?? null;
  // A typed code must be valid or the request fails; a saved one that no longer applies is simply left off.
  const quote = code
    ? await resolveOffer(userId, role as UserRole, plan, code)
    : await resolveOffer(userId, role as UserRole, plan, savedCode).catch(() => resolveOffer(userId, role as UserRole, plan));
  const save = !!code && (req.body as { save?: unknown }).save === true;
  if (save) await prisma.user.update({ where: { id: userId }, data: { savedOfferCode: quote.offer?.code ?? null } });
  success(res, { quote, savedCode: save ? quote.offer?.code ?? null : savedCode });
}

// GET /subscriptions/plans?role=SUPPORT_WORKER
export async function listPlans(req: Request, res: Response): Promise<void> {
  const role = req.query.role as UserRole | undefined;
  const plans = await svc.listPlans(role);
  success(res, { plans });
}

// GET /subscriptions/me
export async function getMySubscription(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const subscription = await svc.getMySubscription(req.user.id);
  success(res, { subscription });
}

// GET /subscriptions/me/all — base plan + any active add-ons
export async function getMyActiveSubscriptions(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const subscriptions = await svc.getMyActiveSubscriptions(req.user.id);
  success(res, { subscriptions });
}

// GET /subscriptions/me/history — plan, pass and promotion history (PR-OM01)
export async function getBillingHistory(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { history: await svc.getBillingHistory(req.user.id) });
}

// POST /subscriptions/shift-pass — Pricing V2 §6 Single Shift Pass purchase
export async function purchaseShiftPass(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  const pass = await svc.purchaseShiftPass(req.user.id, role as UserRole);
  success(res, { pass }, 201);
}

// POST /subscriptions/cancel — Pricing V2 §11.1: effective at the end of the paid period
export async function cancelSubscription(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  const subscriptions = await svc.cancelMySubscription(req.user.id, role as UserRole);
  success(res, { subscriptions });
}

// POST /subscriptions/resume — Plan Manager demo "Resume renewal"
export async function resumeSubscription(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  success(res, { subscriptions: await svc.resumeMySubscription(req.user.id, role as UserRole) });
}

// POST /subscriptions/add-on/:id/cancel — remove one add-on at the end of its paid period
export async function cancelAddOn(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  const subscriptions = await svc.cancelMyAddOn(req.user.id, role as UserRole, String(req.params.id));
  success(res, { subscriptions });
}

// GET /subscriptions/me/allowance — introductory-action usage for the active role
export async function getIntroductoryAllowance(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  const allowance = await svc.getIntroductoryAllowance(req.user.id, role as UserRole);
  // Whether a response uses an introductory action: the same rule applyToJob() charges by.
  const planKey = await svc.getActiveBasePlanKey(req.user.id, role as UserRole);
  const freeTier = role === "PROVIDER" ? (!planKey || planKey.endsWith("_FREE")) : !!planKey?.endsWith("_FREE");
  success(res, { allowance: { ...allowance, freeTier } });
}

// POST /subscriptions/add-on — Available Now / Growth / Speed on top of a paid base plan
export async function activateAddOn(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const role = req.activeRole;
  if (!role) throw new UnauthorizedError("No active role");
  const { planId } = req.body as { planId?: string };
  if (!planId) throw new BadRequestError("planId is required");
  const subscription = await svc.activateAddOn(req.user.id, role as UserRole, planId);
  success(res, { subscription }, 201);
}
