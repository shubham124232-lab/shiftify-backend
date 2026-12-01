import { Router } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireBillingAccess } from "../../middleware/role.middleware";
import { quoteCheckout, activateSubscription, listPlans, getMySubscription, getMyActiveSubscriptions, purchaseShiftPass, cancelSubscription, resumeSubscription, cancelAddOn, getIntroductoryAllowance, activateAddOn, getBillingHistory } from "./subscription.controller";

const router = Router();

// Public — no auth needed to browse available plans.
router.get("/plans",    asyncHandler(listPlans));

// Authenticated
router.post("/activate",   requireAuth, requireBillingAccess, asyncHandler(activateSubscription));
router.post("/quote",      requireAuth, requireBillingAccess, asyncHandler(quoteCheckout));
router.get ("/me",         requireAuth, asyncHandler(getMySubscription));
router.get ("/me/all",     requireAuth, asyncHandler(getMyActiveSubscriptions));
router.post("/shift-pass", requireAuth, requireBillingAccess, asyncHandler(purchaseShiftPass));
router.post("/add-on",    requireAuth, requireBillingAccess, asyncHandler(activateAddOn));
router.post("/cancel",     requireAuth, requireBillingAccess, asyncHandler(cancelSubscription));
router.post("/resume",     requireAuth, requireBillingAccess, asyncHandler(resumeSubscription));
router.post("/add-on/:id/cancel", requireAuth, requireBillingAccess, asyncHandler(cancelAddOn));
router.get ("/me/history", requireAuth, asyncHandler(getBillingHistory));
router.get ("/me/allowance", requireAuth, asyncHandler(getIntroductoryAllowance));

export default router;
