import { Router } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { uploadMiddleware } from "../../middleware/upload.middleware";
import * as ctrl from "./support-ticket.controller";

const router = Router();
router.use(requireAuth);
// JSON requests pass straight through multer; multipart ones may carry one "attachment" file.
router.post("/", uploadMiddleware.single("attachment"), asyncHandler(ctrl.createTicket));
router.get("/", asyncHandler(ctrl.listTickets));
router.get("/:id", asyncHandler(ctrl.getTicket));
router.get("/:id/attachment", asyncHandler(ctrl.getAttachment));
router.post("/:id/replies", asyncHandler(ctrl.replyToTicket));
router.post("/:id/resolve", asyncHandler(ctrl.resolveTicket));
router.post("/:id/reopen", asyncHandler(ctrl.reopenTicket));

export default router;
