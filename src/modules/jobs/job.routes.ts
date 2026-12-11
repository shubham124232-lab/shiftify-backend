import { Router } from "express";
import { asyncHandler } from "../../utils/async-handler";
import { requireAuth } from "../../middleware/auth.middleware";
import { blockManagedSelfService, blockManagedMarketplaceBrowse } from "../../middleware/managed.middleware";
import * as ctrl from "./job.controller";
import * as reviewCtrl from "./review.controller";
import * as assignmentCtrl from "./job-assignment.controller";
import * as incidentCtrl from "../incidents/incident.controller";
import { providerGate, providerCreateGate, providerCapOnly } from "./provider-permissions";

const router = Router();

// All routes require authentication
router.use(requireAuth);

// Provider gates (approved capability matrix, 2026-12-08). They run only when the request acts as PROVIDER.
// Participant, Coordinator and Support Worker requests pass straight through unchanged.

// ── Jobs CRUD ──────────────────────────────────────────────────────────────
router.post  ("/",                                    blockManagedSelfService, providerCreateGate, asyncHandler(ctrl.createJob));
router.get   ("/",                                    blockManagedMarketplaceBrowse, asyncHandler(ctrl.listJobs));
router.get   ("/live-dashboard",                      blockManagedMarketplaceBrowse, asyncHandler(ctrl.listLiveDashboardJobs));
router.get   ("/my",                                  asyncHandler(ctrl.listMyJobs));
router.get   ("/my-offers",                           providerCapOnly(["BR"]), asyncHandler(ctrl.listMyOffers));
router.get   ("/connections/mine",                    providerCapOnly(["BR"]), asyncHandler(ctrl.listMyConnections));
router.get   ("/earnings/mine",                       providerCapOnly(["BIL"]), asyncHandler(ctrl.listMyEarnings));
router.get   ("/messages/threads",                    providerCapOnly(["MR"]), asyncHandler(ctrl.listMessageThreads));
router.patch ("/meet-and-greet/:magId/respond",       providerCapOnly(["BR"]), asyncHandler(ctrl.respondToMeetAndGreet));
router.patch ("/change-request/:changeRequestId/respond", providerCapOnly(["RM"]), asyncHandler(ctrl.respondToJobChange));
router.get   ("/:id",                                 asyncHandler(ctrl.getJob));
router.patch ("/:id",                                 providerGate({ poster: ["RM", "IA"] }), asyncHandler(ctrl.updateDraftJob));
router.delete("/:id",                                 providerGate({ poster: ["RM"] }), asyncHandler(ctrl.deleteDraftJob));
router.get   ("/:id/activity",                        asyncHandler(ctrl.getJobActivity));
router.patch ("/:id/cancel",                          providerGate({ poster: ["RM", "IA"], responder: ["BR"] }), asyncHandler(ctrl.cancelJob));
router.post  ("/:id/replacement",                     providerGate({ poster: ["RC"], intakeDenied: true }), asyncHandler(ctrl.createReplacementRequest));
router.post  ("/:id/duplicate",                       providerGate({ poster: ["RC"], intakeDenied: true }), asyncHandler(ctrl.duplicateJob));
router.patch ("/:id/publish",                         providerGate({ poster: ["RM", "IA"] }), asyncHandler(ctrl.publishJob));
router.patch ("/:id/publish-external",                providerGate({ poster: ["RM"], intakeDenied: true }), asyncHandler(ctrl.publishJobExternally));

// ── Lifecycle ──────────────────────────────────────────────────────────────
router.patch ("/:id/assign-worker",                   providerGate({ responder: ["WA"] }), asyncHandler(ctrl.assignWorker));
router.post  ("/:id/direct-offer",                    providerGate({ poster: ["OF"] }), asyncHandler(ctrl.sendDirectOffer));
router.patch ("/:id/decline-offer",                   blockManagedSelfService, providerGate({ responder: ["BR"] }), asyncHandler(ctrl.declineOffer));
router.patch ("/:id/undo-offer",                      providerGate({ poster: ["OF"] }), asyncHandler(ctrl.undoOffer));
router.patch ("/:id/release-reopen",                  providerGate({ poster: ["RM", "IA"] }), asyncHandler(ctrl.releaseAndReopen));
router.patch ("/:id/withdraw-offer",                  providerGate({ poster: ["OF"] }), asyncHandler(ctrl.withdrawOffer));
router.patch ("/:id/undo-accept",                     blockManagedSelfService, providerGate({ responder: ["BR"] }), asyncHandler(ctrl.undoAcceptance));
router.get   ("/:id/rosterable-workers",              providerGate({ responder: ["WA"] }), asyncHandler(ctrl.listRosterableWorkers));
router.patch ("/:id/confirm-assignment",              blockManagedSelfService, providerGate({ responder: ["BR"] }), asyncHandler(ctrl.confirmAssignment));
router.patch ("/:id/attendance",                      providerGate({ responder: ["SA"] }), asyncHandler(ctrl.confirmAttendance));
router.patch ("/:id/start",                           providerGate({ responder: ["SE"] }), asyncHandler(ctrl.startJob));
router.patch ("/:id/complete",                        providerGate({ responder: ["SC"] }), asyncHandler(ctrl.completeJob));
router.patch ("/:id/worker-payment",                  providerGate({ responder: ["BIL"], billing: true }), asyncHandler(ctrl.setWorkerPaymentStatus));
router.patch ("/:id/confirm",                         providerGate({ poster: ["SF"] }), asyncHandler(ctrl.confirmJob));
router.patch ("/:id/question-completion",             providerGate({ poster: ["SF"] }), asyncHandler(ctrl.questionCompletion));

// ── Multi-worker roster (additive to assign-worker above) ──────────────────
router.post  ("/:id/assignments",                     providerGate({ poster: ["WA"] }), asyncHandler(assignmentCtrl.createAssignment));
router.get   ("/:id/assignments",                     asyncHandler(assignmentCtrl.listAssignments));
router.patch ("/:id/assignments/:assignmentId/status", providerGate({ poster: ["WA"] }), asyncHandler(assignmentCtrl.updateAssignmentStatus));

// ── Applications ───────────────────────────────────────────────────────────
router.post  ("/:id/apply",                           blockManagedSelfService, providerGate({ noRelation: true, responder: ["BR"] }), asyncHandler(ctrl.applyToJob));
router.get   ("/:id/applications",                    providerGate({ poster: ["AR"] }), asyncHandler(ctrl.listApplications));
router.post  ("/:id/concerns",                        providerGate({ poster: ["RM"] }), asyncHandler(ctrl.raiseConcern));
router.get   ("/:id/applications/:appId/documents",   providerGate({ poster: ["DOC"] }), asyncHandler(ctrl.listApplicantDocuments));
router.get   ("/:id/applications/:appId/documents/:documentId/view", providerGate({ poster: ["DOC"] }), asyncHandler(ctrl.viewApplicantDocument));
router.patch ("/:id/applications/:appId/select",      providerGate({ poster: ["OF"] }), asyncHandler(ctrl.selectApplicant));
router.get   ("/:id/rebook-candidates",               providerGate({ poster: ["OF"] }), asyncHandler(ctrl.listRebookCandidates));
router.patch ("/:id/applications/:appId/rebook",      providerGate({ poster: ["OF"] }), asyncHandler(ctrl.rebookApplicant));
router.post  ("/:id/featured-shift",                  providerGate({ poster: ["RM"], billing: true }), asyncHandler(ctrl.purchaseFeaturedShift));
router.patch ("/:id/applications/:appId/shortlist",   providerGate({ poster: ["AS"] }), asyncHandler(ctrl.shortlistApplicant));
router.patch ("/:id/applications/:appId/unshortlist", providerGate({ poster: ["AS"] }), asyncHandler(ctrl.unshortlistApplicant));
router.patch ("/:id/applications/:appId/confirm",     providerGate({ poster: ["OF"] }), asyncHandler(ctrl.confirmProviderOffer));
router.patch ("/:id/applications/:appId/decline",     providerGate({ poster: ["AJ"] }), asyncHandler(ctrl.declineApplicant));
router.patch ("/:id/applications/:appId/note",        providerGate({ poster: ["AN"] }), asyncHandler(ctrl.setApplicationNote));
router.patch ("/:id/applications/:appId/counter",     providerGate({ poster: ["AJ"] }), asyncHandler(ctrl.respondToCounter));
router.patch ("/:id/applications/:appId/accept-posted-rate", providerGate({ responder: ["BR"] }), asyncHandler(ctrl.acceptPostedRate));
router.patch ("/:id/applications/:appId/withdraw",    providerGate({ responder: ["BR"] }), asyncHandler(ctrl.withdrawApplication));
router.patch ("/:id/decline-assignment",              providerGate({ responder: ["BR"] }), asyncHandler(ctrl.declineAssignment));
router.patch ("/:id/pause",                           providerGate({ poster: ["RM", "IA"] }), asyncHandler(ctrl.pauseJob));
router.patch ("/:id/resume",                          providerGate({ poster: ["RM", "IA"] }), asyncHandler(ctrl.resumeJob));
router.patch ("/:id/extend",                          providerGate({ poster: ["RM"], intakeDenied: true }), asyncHandler(ctrl.extendJob));
router.post  ("/:id/rebroadcast",                     providerGate({ poster: ["RM"], intakeDenied: true }), asyncHandler(ctrl.rebroadcastJob));
router.patch ("/:id/close-connection",                providerGate({ poster: ["RM"], responder: ["BR"] }), asyncHandler(ctrl.closeConnection));
router.patch ("/:id/filled-externally",               providerGate({ poster: ["RM"], intakeDenied: true }), asyncHandler(ctrl.markFilledExternally));
router.patch ("/:id/save",                            blockManagedSelfService, asyncHandler(ctrl.bookmarkJob));
router.delete("/:id/save",                            blockManagedSelfService, asyncHandler(ctrl.removeBookmark));
router.patch ("/:id/running-late",                    providerGate({ responder: ["SA"] }), asyncHandler(ctrl.notifyRunningLate));
router.patch ("/:id/worker-note",                     providerGate({ responder: ["SA"] }), asyncHandler(ctrl.saveWorkerNote));
router.post  ("/:id/meet-and-greet",                  providerGate({ poster: ["RM"], responder: ["BR"] }), asyncHandler(ctrl.proposeMeetAndGreet));
router.post  ("/:id/change-request",                  providerGate({ responder: ["BR"] }), asyncHandler(ctrl.requestJobChange));

// ── Messaging (pair rules in the service; capability here) ─────────────────
router.post  ("/:id/messages",                        providerGate({ poster: ["MS"], responder: ["MS"] }), asyncHandler(ctrl.sendMessage));
router.get   ("/:id/messages",                        providerGate({ poster: ["MR"], responder: ["MR"] }), asyncHandler(ctrl.getMessages));
router.patch ("/:id/messages/read",                   providerGate({ poster: ["MR"], responder: ["MR"] }), asyncHandler(ctrl.markThreadRead));
router.patch ("/:id/messages/archive",                providerGate({ poster: ["MR"], responder: ["MR"] }), asyncHandler(ctrl.archiveThread));

// ── Invoices ───────────────────────────────────────────────────────────────
router.get   ("/:id/invoice-recipients",              providerGate({ poster: ["BIL"], responder: ["BIL"], billing: true }), asyncHandler(ctrl.getInvoiceRecipients));
router.post  ("/:id/invoice",                         providerGate({ poster: ["BIL"], responder: ["BIL"], billing: true }), asyncHandler(ctrl.createInvoice));

// ── Reviews ────────────────────────────────────────────────────────────────
router.post  ("/:id/reviews",                         providerGate({ poster: ["RM"], responder: ["BR"] }), asyncHandler(reviewCtrl.createReview));
router.get   ("/:id/reviews",                         asyncHandler(reviewCtrl.listReviews));

// ── Incidents (pilot safety gate; party-based, no preset restriction — approved) ─
router.post  ("/:id/incidents",                       asyncHandler(incidentCtrl.createIncident));
router.get   ("/:id/incidents/draft",                 asyncHandler(incidentCtrl.getDraftIncident));
router.patch ("/:id/incidents/:incidentId",           asyncHandler(incidentCtrl.updateIncident));

export default router;
