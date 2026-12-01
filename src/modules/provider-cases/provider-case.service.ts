// Provider Participants (client demo, Nov 2026): private cases an organisation keeps for people it supports.
// A case starts PENDING. Recording authority makes it ACTIVE, and only an ACTIVE case in an active branch can have
// staffing posted for it. Withdrawing authority or archiving stops new linked staffing; history is kept.

import { prisma } from "../../lib/prisma";
import { BadRequestError, ConflictError, NotFoundError } from "../../lib/errors";

export const CASE_STATUSES = ["PENDING", "ACTIVE", "WITHDRAWN", "ARCHIVED"] as const;
type CaseStatus = (typeof CASE_STATUSES)[number];
export type CaseAction = "record" | "withdraw" | "archive";

/** Branch ids an Administrator is limited to; null means the whole organisation. */
type Scope = string[] | null;

const inScope = (scope: Scope, branchId: string | null) => !scope || (branchId != null && scope.includes(branchId));

async function branchNames(providerUserId: string) {
  const rows = await prisma.providerBranch.findMany({ where: { providerUserId }, select: { id: true, name: true, isActive: true } });
  return new Map(rows.map((b) => [b.id, b]));
}

function view(
  c: { id: string; name: string; service: string; suburb: string; branchId: string | null; ownerName: string | null; status: string; authorityRecordedAt: Date | null; createdAt: Date },
  branches: Map<string, { name: string; isActive: boolean }>,
) {
  const branch = c.branchId ? branches.get(c.branchId) : undefined;
  return {
    id: c.id, name: c.name, service: c.service, suburb: c.suburb, branchId: c.branchId, branch: branch?.name ?? null,
    owner: c.ownerName, status: c.status, authorityRecordedAt: c.authorityRecordedAt, createdAt: c.createdAt,
    canPost: c.status === "ACTIVE" && !!branch?.isActive,
  };
}

export async function listCases(providerUserId: string, scope: Scope, q?: { status?: string; search?: string }) {
  const [rows, branches] = await Promise.all([
    prisma.providerCase.findMany({ where: { providerUserId }, orderBy: { createdAt: "desc" } }),
    branchNames(providerUserId),
  ]);
  const status = q?.status && q.status !== "ALL" ? q.status : null;
  const search = (q?.search ?? "").trim().toLowerCase();
  return rows
    .filter((c) => inScope(scope, c.branchId))
    .filter((c) => (status ? (status === "OPEN" ? c.status !== "ARCHIVED" : status === "ACTIVE_PENDING" ? c.status === "ACTIVE" || c.status === "PENDING" : c.status === status) : true))
    .filter((c) => !search || [c.name, c.service, c.suburb, branches.get(c.branchId ?? "")?.name ?? ""].some((v) => v.toLowerCase().includes(search)))
    .map((c) => view(c, branches));
}

export async function createCase(providerUserId: string, scope: Scope, input: { name: string; service: string; suburb: string; branchId: string }) {
  const name = input.name.trim(), suburb = input.suburb.trim();
  if (!name || !suburb) throw new BadRequestError("Enter a name and suburb.");
  const branch = await prisma.providerBranch.findFirst({ where: { id: input.branchId, providerUserId } });
  if (!branch || !branch.isActive || !inScope(scope, branch.id)) throw new BadRequestError("An active branch is required.");
  const dup = await prisma.providerCase.findFirst({ where: { providerUserId, branchId: branch.id, name: { equals: name, mode: "insensitive" } } });
  if (dup) throw new ConflictError("A case with that name already exists in this branch.");
  const manager = branch.managerUserId ? await prisma.user.findUnique({ where: { id: branch.managerUserId }, select: { name: true } }) : null;
  const owner = manager?.name ?? (await prisma.user.findUnique({ where: { id: providerUserId }, select: { name: true } }))?.name ?? null;
  const created = await prisma.providerCase.create({ data: { providerUserId, name, service: input.service, suburb, branchId: branch.id, ownerName: owner } });
  return view(created, await branchNames(providerUserId));
}

async function load(providerUserId: string, scope: Scope, id: string) {
  const c = await prisma.providerCase.findFirst({ where: { id, providerUserId } });
  if (!c || !inScope(scope, c.branchId)) throw new NotFoundError("Participant case");
  return c;
}

export async function getCase(providerUserId: string, scope: Scope, id: string) {
  const c = await load(providerUserId, scope, id);
  const [branches, shifts] = await Promise.all([
    branchNames(providerUserId),
    prisma.supportRequest.findMany({
      where: { providerCaseId: id, postedByUserId: providerUserId },
      select: { id: true, title: true, status: true, urgency: true, suburb: true, scheduledStartAt: true, selectedApplicantUserId: true },
      orderBy: { scheduledStartAt: "desc" }, take: 50,
    }),
  ]);
  const workerIds = [...new Set(shifts.map((s) => s.selectedApplicantUserId).filter((x): x is string => !!x))];
  const workers = workerIds.length ? await prisma.user.findMany({ where: { id: { in: workerIds } }, select: { id: true, name: true } }) : [];
  return { case: view(c, branches), shifts, team: workers.map((w) => w.name) };
}

export async function applyAction(providerUserId: string, scope: Scope, id: string, action: CaseAction) {
  const c = await load(providerUserId, scope, id);
  const next: Record<CaseAction, { from: CaseStatus[]; to: CaseStatus }> = {
    record: { from: ["PENDING"], to: "ACTIVE" },
    withdraw: { from: ["ACTIVE"], to: "WITHDRAWN" },
    archive: { from: ["PENDING", "ACTIVE", "WITHDRAWN"], to: "ARCHIVED" },
  };
  const rule = next[action];
  if (!rule.from.includes(c.status as CaseStatus)) throw new ConflictError("That action is not available for this case.");
  await prisma.providerCase.update({
    where: { id },
    data: { status: rule.to, ...(action === "record" ? { authorityRecordedAt: new Date() } : {}) },
  });
  return getCase(providerUserId, scope, id);
}

/** Used when a request is posted for a case: current authority and an active branch are required. */
export async function assertCanPostFor(providerUserId: string, caseId: string) {
  const c = await prisma.providerCase.findFirst({ where: { id: caseId, providerUserId } });
  if (!c) throw new NotFoundError("Participant case");
  const branch = c.branchId ? await prisma.providerBranch.findUnique({ where: { id: c.branchId }, select: { isActive: true } }) : null;
  if (c.status !== "ACTIVE" || !branch?.isActive) throw new BadRequestError("Current authority and an active branch are required.");
  return c;
}
