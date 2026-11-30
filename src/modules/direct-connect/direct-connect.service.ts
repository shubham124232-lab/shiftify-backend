import { prisma } from "../../lib/prisma";
import {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  BadRequestError,
} from "../../lib/errors";
import { notify } from "../../lib/notify";
import type { UserRole } from "@prisma/client";
import type {
  CreateDirectConnectInput,
  RespondDirectConnectInput,
} from "../../validators/direct-connect.schema";

// ─── Legacy no-shift "recruit to my roster" Direct Connect ─────────────────────
// Provider feature guide (5 Nov 2026): Direct Connect requires an active external staffing request and is included in
// paid plans with no fee. This endpoint has no staffing request, so new invites are refused and Providers are sent to
// the job-linked flow (POST /job-invites/:jobId). Listing and responding to existing rows still work, with no charge.
export async function createDirectConnect(
  providerUserId: string,
  activeRole: UserRole,
  input: CreateDirectConnectInput,
) {
  if (activeRole !== "PROVIDER") {
    throw new ForbiddenError("Only providers can send Direct Connect invites");
  }
  if (activeRole === "PROVIDER") {
    throw new BadRequestError("Direct Connect must be sent from an active external staffing request. Choose the request, then invite the worker.");
  }

  const worker = await prisma.user.findUnique({
    where:   { id: input.workerUserId },
    include: { roles: true },
  });
  if (!worker || !worker.roles.some((r) => r.role === "SUPPORT_WORKER")) {
    throw new NotFoundError("Support worker not found");
  }

  const existing = await prisma.directConnectRequest.findFirst({
    where: { providerUserId, workerUserId: input.workerUserId, status: "PENDING" },
  });
  if (existing) {
    throw new ConflictError("A Direct Connect invite to this worker is already pending");
  }

  const request = await prisma.directConnectRequest.create({
    data: {
      providerUserId,
      workerUserId: input.workerUserId,
      message:      input.message,
      status:       "PENDING",
    },
    include: {
      provider: { select: { id: true, name: true } },
      worker:   { select: { id: true, name: true } },
    },
  });

  void notify.sendPushNotification(
    input.workerUserId,
    "Direct Connect invite",
    `${request.provider.name} wants to connect with you directly.`,
    { directConnectRequestId: request.id },
    "DIRECT_CONNECT_REQUEST",
  );

  return request;
}

// ─── List Direct Connect requests for the current user ────────────────────────

export async function listDirectConnects(userId: string, activeRole: UserRole) {
  const where = activeRole === "PROVIDER"
    ? { providerUserId: userId }
    : { workerUserId: userId };

  return prisma.directConnectRequest.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      provider: { select: { id: true, name: true } },
      worker:   { select: { id: true, name: true } },
    },
  });
}

// ─── Worker accepts or declines ────────────────────────────────────────────────

export async function respondToDirectConnect(
  requestId: string,
  workerUserId: string,
  input: RespondDirectConnectInput,
) {
  const request = await prisma.directConnectRequest.findUnique({ where: { id: requestId } });
  if (!request) throw new NotFoundError("Direct Connect invite not found");
  if (request.workerUserId !== workerUserId) {
    throw new ForbiddenError("You are not the recipient of this invite");
  }
  if (request.status !== "PENDING") {
    throw new BadRequestError("Invite is already " + request.status.toLowerCase());
  }

  const newStatus = input.action === "ACCEPT" ? "ACCEPTED" : "DECLINED";
  const mockReceiptRef: string | null = null; // Direct Connect carries no fee, so no receipt is recorded.

  const updated = await prisma.directConnectRequest.update({
    where: { id: requestId },
    data:  { status: newStatus, mockReceiptRef },
    include: {
      provider: { select: { id: true, name: true } },
      worker:   { select: { id: true, name: true } },
    },
  });

  const providerBody = input.action === "ACCEPT"
    ? `${updated.worker.name} accepted your Direct Connect invite.`
    : `${updated.worker.name} declined your Direct Connect invite.`;

  void notify.sendPushNotification(
    request.providerUserId,
    "Direct Connect update",
    providerBody,
    { directConnectRequestId: updated.id },
    "DIRECT_CONNECT_RESPONDED",
  );

  return updated;
}
