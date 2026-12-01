import path from "path";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { env } from "./config/env";
import authRoutes         from "./modules/auth/auth.routes";
import userRoutes         from "./modules/users/user.routes";
import linkingRoutes      from "./modules/linking/linking.routes";
import notificationRoutes from "./modules/notifications/notification.routes";
import subscriptionRoutes from "./modules/subscriptions/subscription.routes";
import adminRoutes        from "./modules/admin/admin.routes";
import profileRoutes      from "./modules/profiles/profile.routes";
import availabilityRoutes from "./modules/profiles/availability.routes";
import documentRoutes     from "./modules/documents/document.routes";
import dashboardRoutes    from "./modules/dashboard/dashboard.routes";
import jobRoutes          from "./modules/jobs/job.routes";
import reviewRoutes       from "./modules/jobs/review.routes";
import pmRoutes           from "./modules/pm/pm.routes";
import pmWorkspaceRoutes  from "./modules/pm/pm-workspace.routes";
import directConnectRoutes from "./modules/direct-connect/direct-connect.routes";
import uploadRoutes       from "./modules/upload/upload.routes";
import listingRoutes      from "./modules/listings/listing.routes";
import workerRoutes       from "./modules/workers/worker.routes";
import coordinatorRoutes  from "./modules/coordinators/coordinator.routes";
import savedSearchRoutes  from "./modules/saved-searches/saved-search.routes";
import coordinatorConnectionRoutes from "./modules/coordinator-connections/coordinator-connection.routes";
import savedProfessionalRoutes     from "./modules/saved-professionals/saved-professional.routes";
import supportPersonRoutes          from "./modules/support-persons/support-person.routes";
import teamMemberRoutes             from "./modules/team-members/team-member.routes";
import shiftBlastRoutes             from "./modules/shift-blasts/shift-blast.routes";
import jobInviteRoutes             from "./modules/job-invites/job-invite.routes";
import providerOrgRoutes            from "./modules/provider-org/provider-org.routes";
import providerWorkspaceRoutes      from "./modules/provider-workspace/provider-workspace.routes";
import supportTicketRoutes          from "./modules/support-tickets/support-ticket.routes";
import referEarnRoutes              from "./modules/refer-earn/refer-earn.routes";
import availabilityListingRoutes    from "./modules/availability-listings/availability-listing.routes";
import professionalSearchRoutes     from "./modules/professional-search/professional-search.routes";
import directInquiryRoutes          from "./modules/direct-inquiries/direct-inquiry.routes";
import publicProfileRoutes          from "./modules/public-profiles/public-profile.routes";
import publicShiftboardRoutes       from "./modules/public-shiftboard/public-shiftboard.routes";
import publicHomeRoutes            from "./modules/public-home/public-home.routes";
import workerCheckRoutes           from "./modules/worker-checks/worker-checks.routes";
import coordinatorCaseRoutes       from "./modules/coordinator-cases/coordinator-case.routes";
import providerCaseRoutes          from "./modules/provider-cases/provider-case.routes";
import providerDraftRoutes         from "./modules/provider-drafts/provider-draft.routes";
import { errorMiddleware } from "./middleware/error.middleware";
import { requireAuth }    from "./middleware/auth.middleware";
import { asyncHandler }   from "./utils/async-handler";
import { listInvoices }   from "./modules/jobs/job.controller";

const app = express();

// CORS — allow Web (3000) and any future client listed in CORS_ORIGIN
const allowedOrigins = new Set(env.CORS_ORIGIN.split(",").map((o) => o.trim()).filter(Boolean));
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // curl / postman / Flutter
      if (allowedOrigins.has(origin)) return cb(null, true);
      return cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
  }),
);

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// ── Static file serving (dev only) ─────────────────────────────────────────
// Serves uploaded files at GET /uploads/<relPath>.
// In production this route is never reached — files are served from S3/R2
// directly (pre-signed URLs returned by document.service.ts → buildFileUrl()).
// The UPLOAD_DIR env var points to the same folder Multer writes to.
app.use(
  "/uploads",
  express.static(path.resolve(env.UPLOAD_DIR)),
);

// ── Health ──────────────────────────────────────────────────────────────────
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "shiftify-backend", env: env.NODE_ENV });
});

// ── API docs (static reference page) ────────────────────────────────────────
app.get("/api-docs", (_req, res) => {
  res.sendFile(path.resolve(__dirname, "public", "api-docs.html"));
});

// ── Public (no auth) ─────────────────────────────────────────────────────────
// The Live Shiftboard marketing page — the only job-listing route in the app
// that intentionally never runs requireAuth. Mounted here, not inside the
// requireAuth-gated /jobs router.
app.use("/public/shiftboard", publicShiftboardRoutes);
app.use("/public/home", publicHomeRoutes);

// ── Routes ──────────────────────────────────────────────────────────────────
// More-specific /users/me/* paths MUST come BEFORE the /users catch-all so
// Express doesn't try to route them through user.routes.ts first.
app.use("/users/me/profile",      profileRoutes);
app.use("/users/me/availability", availabilityRoutes);
app.use("/users/me/documents",    documentRoutes);

app.use("/auth",          authRoutes);
app.use("/users",         userRoutes);
app.use("/linking",       linkingRoutes);
app.use("/notifications", notificationRoutes);
app.use("/subscriptions", subscriptionRoutes);
app.use("/admin",         adminRoutes);
app.use("/dashboard",     dashboardRoutes);
app.use("/jobs",          jobRoutes);
app.use("/reviews",       reviewRoutes);
app.get ("/invoices",     requireAuth, asyncHandler(listInvoices));
app.use("/pm",            pmRoutes);
app.use("/pm",            pmWorkspaceRoutes);
app.use("/direct-connect", directConnectRoutes);
app.use("/upload",        uploadRoutes);
app.use("/provider/listings", listingRoutes);
app.use("/workers",       workerRoutes);
app.use("/coordinators",  coordinatorRoutes);
app.use("/saved-searches", savedSearchRoutes);
app.use("/coordinator-connections", coordinatorConnectionRoutes);
app.use("/saved-professionals",     savedProfessionalRoutes);
app.use("/support-persons",         supportPersonRoutes);
app.use("/team-members",            teamMemberRoutes);
app.use("/shift-blasts",            shiftBlastRoutes);
app.use("/job-invites",             jobInviteRoutes);
app.use("/provider-org",            providerOrgRoutes);
app.use("/provider-workspace",      providerWorkspaceRoutes);
app.use("/support-tickets",         supportTicketRoutes);
app.use("/refer-and-earn",          referEarnRoutes);
app.use("/availability-listings",   availabilityListingRoutes);
app.use("/professional-search",     professionalSearchRoutes);
app.use("/direct-inquiries",         directInquiryRoutes);
app.use("/public-profiles",          publicProfileRoutes);
app.use("/worker-checks",            workerCheckRoutes);
app.use("/coordinator-cases",        coordinatorCaseRoutes);
app.use("/provider-cases",           providerCaseRoutes);
app.use("/provider-drafts",          providerDraftRoutes);

// ── 404 ─────────────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
});

// ── Global error handler (must be last) ─────────────────────────────────────
app.use(errorMiddleware);

export default app;
