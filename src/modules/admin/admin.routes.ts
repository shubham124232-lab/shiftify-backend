import { Router } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireAdmin, requireSuperAdmin } from "../../middleware/role.middleware";
import * as ctrl from "./admin.controller";
import * as offers from "../subscriptions/billing-offers.service";
import * as workerChecks from "../worker-checks/worker-checks.service";
import * as providerVerification from "../provider-verification/provider-verification.service";
import { success } from "../../utils/response";
import { BadRequestError, UnauthorizedError } from "../../lib/errors";

const router = Router();

router.use(requireAuth, requireAdmin);

// ── DB Snapshot — SUPER_ADMIN only ────────────────────────────────────────────
router.get("/db-snapshot", requireSuperAdmin, asyncHandler(ctrl.getDbSnapshot));

// ── Stats ─────────────────────────────────────────────────────────────────────
router.get("/stats", asyncHandler(ctrl.getStats));
router.get("/flags", asyncHandler(ctrl.getFlags));

// ── User management ───────────────────────────────────────────────────────────
router.get("/users",              asyncHandler(ctrl.listUsers));
router.get("/users/:id",          asyncHandler(ctrl.getUser));
router.patch("/users/:id/status", asyncHandler(ctrl.updateUserStatus));
router.post("/users/:id/notify",  asyncHandler(ctrl.notifyUser));

// ── Verification queue — SUSPENDED users only ─────────────────────────────────
router.get("/verification-queue",  asyncHandler(ctrl.getSuspendedQueue));

// ── Jobs ──────────────────────────────────────────────────────────────────────
router.get("/jobs",              asyncHandler(ctrl.listJobs));
router.patch("/jobs/:id/cancel", asyncHandler(ctrl.cancelJob));

// ── Provider listings (service + SIL/SDA) moderation ─────────────────────────
router.get("/listings",              asyncHandler(ctrl.listListings));
router.patch("/listings/:id/status", asyncHandler(ctrl.updateListingStatus));

// ── Documents ─────────────────────────────────────────────────────────────────
router.get("/documents/:id/view",    asyncHandler(ctrl.viewDocument));
// Hidden 2026-11-30: documents are submit-only, nobody verifies them. Handler and service are kept.
// router.patch("/documents/:id/verify", asyncHandler(ctrl.verifyDocument));

// ── Worker Checks review (client demo sites, Nov 2026). Reviewers can't review their own checks. ──
router.get("/worker-checks",           asyncHandler(async (_req, res) => success(res, { queue: await workerChecks.listReviewQueue() })));
router.get("/worker-checks/:workerId", asyncHandler(async (req, res) => success(res, await workerChecks.getWorkerChecksForReviewer(req.params.workerId))));
router.post("/worker-checks/:workerId/:checkId/review", asyncHandler(async (req, res) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, await workerChecks.reviewCheck(req.user.id, req.params.workerId, req.params.checkId, req.body ?? {}));
}));

// ── Provider minimum business checks review ──
router.get("/provider-verifications", asyncHandler(async (_req, res) => success(res, { queue: await providerVerification.listBusinessVerificationQueue() })));
router.post("/provider-verifications/:userId/review", asyncHandler(async (req, res) => {
  if (!req.user) throw new UnauthorizedError();
  success(res, await providerVerification.reviewBusinessVerification(req.user.id, req.params.userId, req.body ?? {}));
}));

// ── Sales codes, salesperson wallets, payments (Provider guide 5 Nov 2026) ───
router.get("/sales-codes",                    asyncHandler(async (_req, res) => success(res, { codes: await offers.adminListSalesCodes() })));
router.post("/sales-codes",                   asyncHandler(async (req, res) => success(res, { code: await offers.adminCreateSalesCode(req.body ?? {}) }, 201)));
router.patch("/sales-codes/:id",              asyncHandler(async (req, res) => success(res, { code: await offers.adminSetSalesCodeActive(req.params.id, req.body?.active === true) })));
router.get("/sales-commissions",              asyncHandler(async (req, res) => success(res, { commissions: await offers.adminListCommissions(typeof req.query.salesCodeId === "string" ? req.query.salesCodeId : undefined) })));
router.patch("/sales-commissions/:id",        asyncHandler(async (req, res) => {
  const status = req.body?.status;
  if (status !== "AVAILABLE" && status !== "PAID_OUT") throw new BadRequestError("status must be AVAILABLE or PAID_OUT");
  success(res, { commission: await offers.adminSetCommissionStatus(req.params.id, status) });
}));
router.get("/subscription-payments",          asyncHandler(async (_req, res) => success(res, { payments: await offers.adminListPayments() })));
router.post("/subscription-payments/:id/refund", asyncHandler(async (req, res) => success(res, { payment: await offers.adminRefundPayment(req.params.id) })));
router.post("/billing/run-renewals",          asyncHandler(async (_req, res) => success(res, await offers.runMockRenewals())));

// ── Subscriptions ─────────────────────────────────────────────────────────────
router.get("/subscriptions",                asyncHandler(ctrl.listSubscriptions));
router.patch("/subscriptions/:id/cancel",   asyncHandler(ctrl.cancelSubscription));

// ── Broadcast ─────────────────────────────────────────────────────────────────
router.post("/broadcast", requireSuperAdmin, asyncHandler(ctrl.broadcast));

// ── Reports / Analytics ───────────────────────────────────────────────────────
router.get("/reports", asyncHandler(ctrl.getReports));

// ── Audit log — SUPER_ADMIN only ──────────────────────────────────────────────
router.get("/audit-log", requireSuperAdmin, asyncHandler(ctrl.getAuditLog));

export default router;
