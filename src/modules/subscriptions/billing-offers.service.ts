// Provider feature guide (5 Nov 2026) — "Final Provider referral and sales code rules".
//
//  • Referred customer (peer code): 50% off the first eligible monthly subscription payment; renewals at full price.
//  • Sales code: same 50% first-payment offer; the salesperson earns 10% of the ACTUAL amount paid on the first
//    payment and on every successful monthly renewal. Free signup and failed renewals earn nothing.
//  • One peer-referral OR sales code per checkout — discounts never stack.
//  • Both offers apply only to Provider, Support Worker and Support Coordinator monthly subscriptions.
//    Annual plans, Shift Pass and Pay-as-you-go are excluded. One introductory offer per new customer.
//  • Refer & Earn: every 10 qualifying registrations unlock one free month, applied to the referrer's next
//    monthly invoice. Campaign window / repeat limits are open decisions, so no cap is coded here.
//  • Salesperson wallet: PENDING → AVAILABLE → PAID_OUT; a refunded/reversed payment reverses its commission.
//
// Billing is still the Phase 1 mock: no card is charged. These rows record what each payment would be, so the
// rules can be tested end to end, and Stripe (Phase 2) can write to the same tables.
//
// The new tables are reached through `db` (an untyped view of the Prisma client) so this file compiles even
// before `prisma generate` has picked up the new models; run `npx prisma migrate dev` to create them.

import { randomUUID } from "crypto";
import { prisma } from "../../lib/prisma";
import { BadRequestError, ConflictError, NotFoundError } from "../../lib/errors";
import type { UserRole } from "@prisma/client";

const db = prisma;

export const INTRO_DISCOUNT_RATE = 0.5;
export const SALES_COMMISSION_RATE = 0.1;
export const OFFER_ROLES: UserRole[] = ["PROVIDER", "SUPPORT_WORKER", "COORDINATOR"];

const round2 = (n: number) => Math.round(n * 100) / 100;
const normaliseCode = (c?: string | null) => (c ?? "").trim().toUpperCase();

export function addMonths(d: Date, months: number): Date {
  const out = new Date(d);
  const day = out.getDate();
  out.setMonth(out.getMonth() + months);
  if (out.getDate() < day) out.setDate(0); // 31 Jan + 1 month → last day of Feb, not 3 Mar
  return out;
}

interface PlanLike { id: string; key: string; name?: string; amountAud: unknown; isAddOn?: boolean }

export interface ResolvedOffer {
  source: "REFERRAL" | "SALES_CODE";
  code: string;
  label: string;
  salesCodeId?: string;
  referralId?: string;
  referrerUserId?: string;
}

export interface CheckoutQuote {
  listAmountAud: number;
  discountAud: number;
  amountDueAud: number;
  offer: ResolvedOffer | null;
  offerEligiblePlan: boolean;
  note: string | null;
}

function isOfferEligiblePlan(role: UserRole, plan: PlanLike): boolean {
  return OFFER_ROLES.includes(role) && !plan.isAddOn && !plan.key.endsWith("_ANNUAL") && Number(plan.amountAud) > 0;
}

// "First eligible monthly subscription payment" — any earlier paid base-plan subscription or payment rules it out.
async function hasPriorPaidPlan(userId: string, excludeSubscriptionId?: string): Promise<boolean> {
  const priorPayment = await db.subscriptionPayment.count({ where: { userId, listAmountAud: { gt: 0 } } });
  if (priorPayment > 0) return true;
  const priorSub = await prisma.userSubscription.count({
    where: {
      userId,
      plan: { isAddOn: false, amountAud: { gt: 0 } },
      ...(excludeSubscriptionId ? { id: { not: excludeSubscriptionId } } : {}),
    },
  });
  return priorSub > 0;
}

// Works out which (if any) introductory offer applies. Throws a 4xx error for a code that is entered but cannot be
// used, so the checkout can explain why; an automatic referral offer that doesn't apply is simply not offered.
export async function resolveOffer(
  userId: string,
  role: UserRole,
  plan: PlanLike,
  rawCode?: string | null,
  opts: { excludeSubscriptionId?: string } = {},
): Promise<CheckoutQuote> {
  const list = round2(Number(plan.amountAud));
  const eligiblePlan = isOfferEligiblePlan(role, plan);
  const code = normaliseCode(rawCode);
  const referral = await prisma.referral.findUnique({ where: { referredUserId: userId } });
  const prior = eligiblePlan ? await hasPriorPaidPlan(userId, opts.excludeSubscriptionId) : true;

  let offer: ResolvedOffer | null = null;
  let note: string | null = null;

  if (code) {
    if (!eligiblePlan) {
      throw new BadRequestError("Codes apply only to the first monthly Provider, Support Worker or Support Coordinator subscription payment. Annual plans, Shift Pass and Pay-as-you-go are excluded.");
    }
    if (prior) {
      throw new BadRequestError("This introductory offer is only available on a customer's first eligible monthly subscription payment.");
    }
    const sales = await db.salesCode.findFirst({ where: { code, active: true } });
    if (sales) {
      if (referral) {
        throw new ConflictError("A referral offer already applies to your account. Discounts cannot be combined — one code per checkout.");
      }
      offer = { source: "SALES_CODE", code, label: `Sales code ${code} — 50% off your first monthly payment`, salesCodeId: sales.id };
    } else {
      const peer = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
      if (!peer) throw new BadRequestError("That code isn't valid. Check it and try again.");
      if (peer.id === userId) throw new BadRequestError("You can't use your own referral code.");
      if (referral && referral.code !== code) {
        throw new ConflictError("Your account already has a referral offer from another code. Discounts cannot be combined — one code per checkout.");
      }
      offer = { source: "REFERRAL", code, label: `Referral code ${code} — 50% off your first monthly payment`, referralId: referral?.id, referrerUserId: peer.id };
    }
  } else if (referral && eligiblePlan && !prior) {
    offer = { source: "REFERRAL", code: referral.code, label: `Referral code ${referral.code} — 50% off your first monthly payment`, referralId: referral.id, referrerUserId: referral.referrerUserId };
  } else if (referral && !eligiblePlan) {
    note = "Your referral offer applies only to a first monthly subscription payment. Annual plans, Shift Pass and Pay-as-you-go are excluded.";
  }

  const discount = offer ? round2(list * INTRO_DISCOUNT_RATE) : 0;
  return { listAmountAud: list, discountAud: discount, amountDueAud: round2(list - discount), offer, offerEligiblePlan: eligiblePlan, note };
}

// Records the first payment for a newly created base subscription, plus any sales commission.
export async function recordFirstPayment(params: {
  userId: string;
  role: UserRole;
  subscriptionId: string;
  plan: PlanLike;
  activatedAt: Date;
  code?: string | null;
}) {
  const { userId, role, subscriptionId, plan, activatedAt } = params;
  const quote = await resolveOffer(userId, role, plan, params.code, { excludeSubscriptionId: subscriptionId });
  const offer = quote.offer;

  // A peer code typed at checkout (not at registration) still records attribution for the referrer.
  let referralId = offer?.referralId ?? null;
  if (offer?.source === "REFERRAL" && !referralId && offer.referrerUserId) {
    const created = await prisma.referral.upsert({
      where:  { referredUserId: userId },
      update: {},
      create: { referrerUserId: offer.referrerUserId, referredUserId: userId, code: offer.code },
    });
    referralId = created.id;
  }

  const yearly = plan.key.endsWith("_ANNUAL");
  const payment = await db.subscriptionPayment.create({
    data: {
      userId, subscriptionId, planId: plan.id, role, kind: "FIRST",
      listAmountAud: quote.listAmountAud, discountAud: quote.discountAud, amountPaidAud: quote.amountDueAud,
      discountSource: offer?.source ?? null, code: offer?.code ?? null,
      salesCodeId: offer?.salesCodeId ?? null, referralId,
      periodStart: activatedAt, periodEnd: addMonths(activatedAt, yearly ? 12 : 1),
      mockReceiptRef: quote.listAmountAud > 0 ? `DEV-${randomUUID().toUpperCase()}` : null,
    },
  });
  if (offer?.salesCodeId && quote.amountDueAud > 0) {
    await db.salesCommission.create({
      data: { salesCodeId: offer.salesCodeId, paymentId: payment.id, amountAud: round2(quote.amountDueAud * SALES_COMMISSION_RATE) },
    });
  }
  return { payment, quote };
}

// ─── Mock monthly renewals ─────────────────────────────────────────────────────
// Stand-in for Stripe's renewal webhook: every active, non-cancelled monthly base plan gets one RENEWAL payment
// per elapsed month. An unlocked Refer & Earn reward makes that invoice free. A subscription that started with a
// sales code pays the salesperson 10% of each successful renewal. Annual renewals and referral rewards for annual
// subscribers are open decisions in the guide, so they are not handled here.
export async function runMockRenewals(now = new Date()): Promise<{ renewals: number; freeMonths: number; commissions: number }> {
  const subs = await prisma.userSubscription.findMany({
    where: { status: "ACTIVE", cancelledAt: null, plan: { isAddOn: false, amountAud: { gt: 0 }, NOT: { key: { endsWith: "_ANNUAL" } } } },
    include: { plan: true },
  });
  let renewals = 0, freeMonths = 0, commissions = 0;
  for (const sub of subs) {
    const first = await db.subscriptionPayment.findFirst({ where: { subscriptionId: sub.id, kind: "FIRST" } });
    if (!first) continue; // created before payments were recorded — nothing to renew from
    let last = await db.subscriptionPayment.findFirst({ where: { subscriptionId: sub.id }, orderBy: { periodEnd: "desc" } });
    for (let i = 0; i < 12 && last && new Date(last.periodEnd) <= now; i++) {
      const list = round2(Number(sub.plan.amountAud));
      const reward = await db.referralReward.findFirst({ where: { referrerUserId: sub.userId, status: "UNLOCKED" }, orderBy: { milestone: "asc" } });
      const paid = reward ? 0 : list;
      const periodStart = new Date(last.periodEnd);
      const payment = await db.subscriptionPayment.create({
        data: {
          userId: sub.userId, subscriptionId: sub.id, planId: sub.planId, role: sub.plan.role, kind: "RENEWAL",
          listAmountAud: list, discountAud: round2(list - paid), amountPaidAud: paid,
          discountSource: reward ? "REFERRAL_REWARD" : null, rewardId: reward?.id ?? null,
          salesCodeId: first.salesCodeId ?? null,
          periodStart, periodEnd: addMonths(periodStart, 1),
          mockReceiptRef: `DEV-${randomUUID().toUpperCase()}`,
        },
      });
      renewals++;
      if (reward) {
        await db.referralReward.update({ where: { id: reward.id }, data: { status: "APPLIED", appliedAt: now, paymentId: payment.id } });
        freeMonths++;
      }
      if (first.salesCodeId && paid > 0) {
        await db.salesCommission.create({ data: { salesCodeId: first.salesCodeId, paymentId: payment.id, amountAud: round2(paid * SALES_COMMISSION_RATE) } });
        commissions++;
      }
      last = payment;
    }
  }
  return { renewals, freeMonths, commissions };
}

// ─── Refer & Earn rewards ──────────────────────────────────────────────────────
// Unlocks one reward per completed block of `target` qualified referrals (only while the referrer is eligible).
export async function syncReferralRewards(referrerUserId: string, qualified: number, eligible: boolean, target: number) {
  if (eligible) {
    const milestones = Math.floor(qualified / target);
    for (let m = 1; m <= milestones; m++) {
      await db.referralReward.upsert({
        where:  { referrerUserId_milestone: { referrerUserId, milestone: m } },
        update: {},
        create: { referrerUserId, milestone: m },
      });
    }
  }
  return db.referralReward.findMany({ where: { referrerUserId }, orderBy: { milestone: "asc" } }) as Promise<
    { id: string; milestone: number; status: string; unlockedAt: Date; appliedAt: Date | null; paymentId: string | null }[]
  >;
}

// Next monthly renewal date for a subscription that has recorded payments (the billing cycle a free month covers).
export async function nextRenewalDate(userId: string): Promise<Date | null> {
  const last = await db.subscriptionPayment.findFirst({
    where: { userId, status: "SUCCEEDED", kind: { in: ["FIRST", "RENEWAL"] } },
    orderBy: { periodEnd: "desc" },
  });
  return last ? new Date(last.periodEnd) : null;
}

// ─── Payments for billing history ─────────────────────────────────────────────
export async function listPayments(userId: string) {
  const rows = await db.subscriptionPayment.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 50 });
  const plans = await prisma.plan.findMany({ where: { id: { in: rows.map((r: { planId: string }) => r.planId) } }, select: { id: true, name: true } });
  const name = new Map(plans.map((p) => [p.id, p.name]));
  return rows.map((r: Record<string, unknown>) => ({ ...r, planName: name.get(r.planId as string) ?? "Plan" }));
}

// ─── Admin: sales codes and salesperson wallets ───────────────────────────────
export async function adminListSalesCodes() {
  const codes = await db.salesCode.findMany({ orderBy: { createdAt: "desc" } });
  const commissions = await db.salesCommission.findMany({});
  return codes.map((c: { id: string }) => {
    const mine = commissions.filter((x: { salesCodeId: string }) => x.salesCodeId === c.id);
    const sum = (status: string) => round2(mine.filter((x: { status: string }) => x.status === status).reduce((a: number, x: { amountAud: unknown }) => a + Number(x.amountAud), 0));
    return { ...c, wallet: { pending: sum("PENDING"), available: sum("AVAILABLE"), paidOut: sum("PAID_OUT"), reversed: sum("REVERSED") } };
  });
}

export async function adminCreateSalesCode(input: { code: string; salespersonName: string; salespersonEmail?: string | null }) {
  const code = normaliseCode(input.code);
  if (!/^[A-Z0-9-]{3,30}$/.test(code)) throw new BadRequestError("Codes use 3–30 letters, numbers or hyphens.");
  if (!input.salespersonName?.trim()) throw new BadRequestError("Enter the salesperson's name.");
  const clash = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
  if (clash) throw new ConflictError("That code is already used as a referral code.");
  const existing = await db.salesCode.findUnique({ where: { code } });
  if (existing) throw new ConflictError("That sales code already exists.");
  return db.salesCode.create({ data: { code, salespersonName: input.salespersonName.trim(), salespersonEmail: input.salespersonEmail?.trim() || null } });
}

export async function adminSetSalesCodeActive(id: string, active: boolean) {
  const row = await db.salesCode.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("Sales code not found");
  return db.salesCode.update({ where: { id }, data: { active } });
}

export async function adminListCommissions(salesCodeId?: string) {
  const rows = await db.salesCommission.findMany({ where: salesCodeId ? { salesCodeId } : {}, orderBy: { createdAt: "desc" }, take: 200 });
  const payments = await db.subscriptionPayment.findMany({ where: { id: { in: rows.map((r: { paymentId: string }) => r.paymentId) } } });
  const byId = new Map(payments.map((p: { id: string }) => [p.id, p]));
  return rows.map((r: { paymentId: string }) => ({ ...r, payment: byId.get(r.paymentId) ?? null }));
}

export async function adminSetCommissionStatus(id: string, status: "AVAILABLE" | "PAID_OUT") {
  const row = await db.salesCommission.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("Commission not found");
  if (row.status === "REVERSED") throw new BadRequestError("A reversed commission can't be paid out.");
  if (status === "PAID_OUT" && row.status === "PENDING") throw new BadRequestError("Mark the commission available before paying it out.");
  return db.salesCommission.update({
    where: { id },
    data: status === "AVAILABLE" ? { status, availableAt: new Date() } : { status, paidOutAt: new Date() },
  });
}

// Refunding/reversing a payment reverses the commission earned on it.
export async function adminRefundPayment(paymentId: string) {
  const payment = await db.subscriptionPayment.findUnique({ where: { id: paymentId } });
  if (!payment) throw new NotFoundError("Payment not found");
  if (payment.status === "REFUNDED") throw new BadRequestError("This payment is already refunded.");
  const now = new Date();
  const updated = await db.subscriptionPayment.update({ where: { id: paymentId }, data: { status: "REFUNDED", refundedAt: now } });
  await db.salesCommission.updateMany({ where: { paymentId, status: { not: "REVERSED" } }, data: { status: "REVERSED", reversedAt: now } });
  return updated;
}

export async function adminListPayments() {
  return db.subscriptionPayment.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
}
