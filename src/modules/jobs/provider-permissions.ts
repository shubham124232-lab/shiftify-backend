import type { NextFunction, Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { ForbiddenError, NotFoundError } from "../../lib/errors";

// Provider organisation capability matrix (approved 2026-12-08). Owner holds every capability.
// Enforced on the server for every Provider-acting request. Hiding buttons in Web is not enforcement.
export const CAP = {
  RR: "request.read",
  RC: "request.create",
  RM: "request.manage",
  IA: "request.manage-own-limited",
  AR: "applicants.list",
  AP: "applicants.profile",
  AS: "applicants.shortlist",
  AJ: "applicants.decline",
  AN: "applicants.note",
  OF: "offer.send",
  DOC: "applicants.documents",
  MR: "messages.read",
  MS: "messages.send",
  BR: "booking.respond",
  WA: "worker.assign",
  SE: "shift.start",
  SA: "shift.attendance",
  SC: "shift.complete",
  SF: "shift.confirm-completion",
  BIL: "billingAccess",
} as const;
export type Cap = keyof typeof CAP;

const DECISION_CAPS: Cap[] = ["RR", "RC", "RM", "AR", "AP", "AS", "AJ", "AN", "OF", "DOC", "MR", "MS", "BR", "WA", "SE", "SA", "SC", "SF"];

// Presets. BIL is not in these lists: it comes from billingAccess on the Administrator record.
const PRESET_CAPS: Record<string, Cap[]> = {
  ADMINISTRATOR: DECISION_CAPS,
  BRANCH_MANAGER: DECISION_CAPS,
  INTAKE: ["RR", "RC", "IA", "AR", "AS"],
  WORKFORCE: ["RR", "WA"],
  READ_ONLY: ["RR"],
};

export interface ProviderActor {
  orgId: string;        // req.user.id while acting as Provider (organisation id)
  personId: string;     // req.actorUserId (the human)
  isOwner: boolean;     // no Administrator record: organisation owner
  preset: string | null;
  branchIds: string[];
  billingAccess: boolean;
}

/** Null when the request is not acting as a Provider (Participant, Coordinator, Worker flows are unaffected). */
export function providerActor(req: Request): ProviderActor | null {
  if (req.activeRole !== "PROVIDER" || !req.user) return null;
  const admin = req.providerAdmin;
  return {
    orgId: req.user.id,
    personId: req.actorUserId ?? req.user.id,
    isOwner: !admin,
    preset: admin?.rolePreset ?? null,
    branchIds: admin?.branchIds ?? [],
    billingAccess: admin ? admin.billingAccess : true,
  };
}

export function hasCap(actor: ProviderActor, cap: Cap): boolean {
  if (cap === "BIL") return actor.billingAccess; // billing is a flag, not a preset list (Owner: always true)
  if (actor.isOwner) return true;
  return (PRESET_CAPS[actor.preset ?? ""] ?? []).includes(cap);
}

/** Owner and ADMINISTRATOR act across all branches (approved). Others only in their assigned branches. */
// Every capability this session holds, for UI that is not tied to one request (navigation, inbox).
export function sessionCapabilities(actor: ProviderActor): Cap[] {
  return (Object.keys(CAP) as Cap[]).filter((c) => hasCap(actor, c));
}

export function allBranches(actor: ProviderActor): boolean {
  return actor.isOwner || actor.preset === "ADMINISTRATOR";
}

/** Null branch (Provider-owned request with no branch, or a Participant/Coordinator request) is visible only to all-branch roles. */
export function canSeeBranch(actor: ProviderActor, branchId: string | null | undefined): boolean {
  if (allBranches(actor)) return true;
  if (!branchId) return false;
  return actor.branchIds.includes(branchId);
}

export function isIntake(actor: ProviderActor): boolean {
  return actor.preset === "INTAKE";
}

export interface ProviderGate {
  /** Capabilities that allow the action when the organisation is the poster (request owner). */
  poster?: Cap[];
  /** Capabilities that allow the action when the organisation is a responder (applicant, selected or assigned). */
  responder?: Cap[];
  /** Skip the relationship check (for POST apply, where the organisation is not yet a responder). Uses `responder` caps. */
  noRelation?: boolean;
  /** INTAKE refused outright even when it holds the capability (duplicate, replacement, external publish). */
  intakeDenied?: boolean;
  /** Extra requirement: billingAccess flag on the Administrator record (featured shift). */
  billing?: boolean;
  /** Route parameter that holds the request id (default "id"; job-invites uses "jobId"). */
  param?: string;
}

/**
 * Route gate. Runs before the service. Non-Provider requests pass straight through.
 * - Not related to the request: 404 (does not reveal the request).
 * - Related but capability missing or out of branch scope: 403 (poster) or 403 (responder).
 * - Poster-side actions on a request outside the organisation's branches: 404.
 */
export function providerGate(gate: ProviderGate) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const actor = providerActor(req);
      if (!actor) return next();
      if (gate.intakeDenied && isIntake(actor)) throw new ForbiddenError("Your role cannot do this.");
      if (gate.billing && !actor.billingAccess) throw new ForbiddenError("Billing access is needed for this.");

      const jobId = req.params[gate.param ?? "id"];
      // Routes without a request id (e.g. meet-and-greet, change-request, earnings): capability only.
      if (!jobId) {
        const list = gate.poster ?? gate.responder ?? [];
        if (!list.some((c) => hasCap(actor, c))) throw new ForbiddenError("Your role cannot do this.");
        return next();
      }
      const job = await prisma.supportRequest.findUnique({
        where: { id: jobId },
        select: {
          postedByUserId: true, branchId: true, createdByActorUserId: true,
          selectedApplicantUserId: true, assignedWorkerUserId: true,
        },
      });
      if (!job) return next(); // the service returns the standard not-found response

      const capOk = (c: Cap) =>
        c === "IA"
          ? isIntake(actor) && job.createdByActorUserId === actor.personId
          : hasCap(actor, c);
      const anyCap = (list: Cap[] | undefined) => !!list && list.some(capOk);

      const posterRel = job.postedByUserId === actor.orgId;
      if (posterRel) {
        if (!canSeeBranch(actor, job.branchId)) throw new NotFoundError("Request not found");
        if (!anyCap(gate.poster)) throw new ForbiddenError("Your role cannot do this on this request.");
        return next();
      }

      if (gate.noRelation) {
        if (!anyCap(gate.responder)) throw new ForbiddenError("Your role cannot respond to requests.");
        return next();
      }

      const responderRel =
        job.selectedApplicantUserId === actor.orgId ||
        job.assignedWorkerUserId === actor.orgId ||
        !!(await prisma.jobApplication.findUnique({
          where: { jobId_applicantUserId: { jobId, applicantUserId: actor.orgId } },
          select: { id: true },
        }));
      if (!responderRel) throw new NotFoundError("Request not found");
      if (!anyCap(gate.responder)) throw new ForbiddenError("Your role cannot do this on this booking.");
      return next();
    } catch (err) {
      next(err);
    }
  };
}

/** Capability-only gate for list and person-scoped routes (no request id). Non-Provider requests pass. */
export function providerCapOnly(caps: Cap[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const actor = providerActor(req);
      if (!actor) return next();
      if (!caps.some((c) => hasCap(actor, c))) throw new ForbiddenError("Your role cannot do this.");
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Capabilities the acting Provider holds on one request, for the Web to show or hide controls.
 * Display hint only: every route re-checks on the server with providerGate.
 */
export async function viewerCapabilitiesFor(
  actor: ProviderActor,
  jobs: { id: string; postedByUserId: string; branchId: string | null; createdByActorUserId: string | null }[],
): Promise<Record<string, Cap[]>> {
  const out: Record<string, Cap[]> = {};
  const all = (Object.keys(CAP) as Cap[]);
  for (const j of jobs) {
    // Responder context (external request, or a booking the organisation was offered): responder capabilities only.
    if (j.postedByUserId !== actor.orgId) { out[j.id] = all.filter((c) => c !== "IA" && hasCap(actor, c)); continue; }
    if (!canSeeBranch(actor, j.branchId)) { out[j.id] = []; continue; }
    out[j.id] = all.filter((c) => (c === "IA" ? isIntake(actor) && j.createdByActorUserId === actor.personId : hasCap(actor, c)));
  }
  return out;
}

/** Who may assign workers: all branches (Owner, ADMINISTRATOR) or only linked workers in these branches. */
export interface AssignScope {
  allBranches: boolean;
  branchIds: string[];
}

export function assignScopeOf(req: Request): AssignScope | undefined {
  const actor = providerActor(req);
  if (!actor) return undefined;
  return { allBranches: allBranches(actor), branchIds: actor.branchIds };
}

/**
 * M2 eligibility: a managed worker is in scope for a branch-limited actor only through an active
 * ProviderWorkerLink (workerUserId + providerUserId + removedAt null) whose branchId is one of the actor's branches.
 * Unlinked workers are therefore out of scope for Branch Manager and Workforce.
 */
export async function assertWorkerInAssignScope(orgId: string, workerId: string, scope: AssignScope | undefined, message: string): Promise<void> {
  if (!scope || scope.allBranches) return;
  const link = await prisma.providerWorkerLink.findFirst({
    where:  { providerUserId: orgId, workerUserId: workerId, removedAt: null, branchId: { in: scope.branchIds } },
    select: { id: true },
  });
  if (!link) throw new ForbiddenError(message);
}

/**
 * Create gate: POST / for a Provider. Checks RC and that the branch in the body is within scope
 * (branch-less requests only for all-branch roles). INTAKE may create (IA creator recorded).
 */
export async function providerCreateGate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = providerActor(req);
    if (!actor) return next();
    if (!hasCap(actor, "RC")) throw new ForbiddenError("Your role cannot create requests.");
    const branchId = (req.body as { branchId?: string | null } | undefined)?.branchId ?? null;
    if (branchId && !allBranches(actor) && !actor.branchIds.includes(branchId)) {
      throw new ForbiddenError("That branch is not in your scope.");
    }
    if (!branchId && !allBranches(actor)) {
      // Non-all-branch roles must post into a branch; branch-less posting is for Owner and ADMINISTRATOR.
      throw new ForbiddenError("Choose a branch for this request.");
    }
    next();
  } catch (err) {
    next(err);
  }
}

