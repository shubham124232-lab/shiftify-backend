import type { Request, Response } from "express";
import { ForbiddenError, UnauthorizedError } from "../../lib/errors";
import { success } from "../../utils/response";
import { providerActor } from "../jobs/provider-permissions";
import * as svc from "./worker-link.service";

function ownerOrAdministrator(req: Request): void {
  const actor = providerActor(req);
  if (!actor) throw new ForbiddenError("Only the Provider organisation can manage worker links.");
  if (!(actor.isOwner || actor.preset === "ADMINISTRATOR")) {
    throw new ForbiddenError("Only the owner or an Administrator can link workers to branches.");
  }
}

// GET /provider-org/worker-links
export async function listWorkerLinks(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  success(res, { links: await svc.listWorkerLinks(req.user.id) });
}

// POST /provider-org/worker-links  { workerUserId, branchId, teamMemberId? }
export async function createWorkerLink(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  ownerOrAdministrator(req);
  const body = (req.body ?? {}) as { workerUserId?: unknown; branchId?: unknown; teamMemberId?: unknown };
  if (typeof body.workerUserId !== "string" || typeof body.branchId !== "string") {
    throw new ForbiddenError("Choose a worker and a branch.");
  }
  const link = await svc.createWorkerLink(req.user.id, req.actorUserId ?? req.user.id, {
    workerUserId: body.workerUserId,
    branchId: body.branchId,
    teamMemberId: typeof body.teamMemberId === "string" && body.teamMemberId ? body.teamMemberId : null,
  });
  success(res, { link }, 201);
}

// DELETE /provider-org/worker-links/:id
export async function removeWorkerLink(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  ownerOrAdministrator(req);
  success(res, await svc.removeWorkerLink(req.user.id, req.params.id));
}
