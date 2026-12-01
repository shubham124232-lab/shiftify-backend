import { Router } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireRole } from "../../middleware/role.middleware";
import * as ctrl from "./professional-search.controller";

const router = Router();

// SC-F01-06 "Find directly". Participants may also search (Participant demo "Find Support" workers and Providers);
// connecting and full profiles stay Coordinator-only.
router.use(requireAuth);

router.get ("/",         requireRole("COORDINATOR", "PARTICIPANT", "PLAN_MANAGER"), asyncHandler(ctrl.search));
router.post("/connect",  requireRole("COORDINATOR"), asyncHandler(ctrl.connect));
router.get ("/:userId",  requireRole("COORDINATOR"), asyncHandler(ctrl.getProfile));

export default router;
