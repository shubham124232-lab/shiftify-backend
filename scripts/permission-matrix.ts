/* eslint-disable no-console */
// Provider organisation permission matrix test.
//
//   npx tsx scripts/permission-matrix.ts            # Part A only unless DATABASE_URL is local
//
// Part A (no database): every preset × capability against the approved matrix, branch visibility,
//   capability-only gates and the create gate.
// Part B (database): providerGate relations (poster / responder / unrelated / out-of-branch / IA creator)
//   and M2 worker-assign scope (linked, unlinked, multi-branch, unlink). Runs ONLY when DATABASE_URL points
//   at localhost / 127.0.0.1 (a disposable local database). Any other host (Neon, production) is refused.
//   Every fixture row it creates is tagged "[PERM-MATRIX]" and deleted at the end.

import type { NextFunction, Request, Response } from "express";
import {
  type Cap, type ProviderActor, CAP, hasCap, canSeeBranch, providerCapOnly, providerCreateGate, providerGate,
  assertWorkerInAssignScope,
} from "../src/modules/jobs/provider-permissions";

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, extra = ""): void {
  if (ok) { pass++; console.log(`PASS | ${name}`); }
  else    { fail++; console.log(`FAIL | ${name}${extra ? ` | ${extra}` : ""}`); }
}

// ─── Approved matrix (2026-12-08). BIL comes from billingAccess, tested separately. ─────────────
const ALL: Cap[] = (Object.keys(CAP) as Cap[]).filter((c) => c !== "BIL");
const DECISION: Cap[] = ["RR", "RC", "RM", "AR", "AP", "AS", "AJ", "AN", "OF", "DOC", "MR", "MS", "BR", "WA", "SE", "SA", "SC", "SF"];
const EXPECTED: Record<string, Cap[]> = {
  OWNER: ALL,
  ADMINISTRATOR: DECISION,
  BRANCH_MANAGER: DECISION,
  INTAKE: ["RR", "RC", "IA", "AR", "AS"],
  WORKFORCE: ["RR", "WA"],
  READ_ONLY: ["RR"],
};

function actor(preset: string, branchIds: string[] = ["b1"], billingAccess = false, orgId = "org", personId = "person"): ProviderActor {
  const isOwner = preset === "OWNER";
  return { orgId, personId, isOwner, preset: isOwner ? null : preset, branchIds: isOwner ? [] : branchIds, billingAccess: isOwner ? true : billingAccess };
}

function mockReq(a: ProviderActor, extra: { params?: Record<string, string>; body?: unknown } = {}): Request {
  return {
    activeRole: "PROVIDER",
    user: { id: a.orgId },
    actorUserId: a.personId,
    providerAdmin: a.isOwner ? undefined : { id: `adm-${a.personId}`, rolePreset: a.preset, billingAccess: a.billingAccess, branchIds: a.branchIds },
    params: extra.params ?? {},
    body: extra.body ?? {},
  } as unknown as Request;
}

type Mw = (req: Request, res: Response, next: NextFunction) => unknown;
async function runMw(mw: Mw, req: Request): Promise<number> {
  return new Promise((resolve) => {
    const next: NextFunction = (err?: unknown) => resolve(err ? ((err as { status?: number }).status ?? 500) : 200);
    Promise.resolve(mw(req, {} as Response, next)).catch(() => resolve(500));
  });
}

async function partA(): Promise<void> {
  console.log("\n── Part A: capability matrix (no database) ──");
  for (const [preset, allowed] of Object.entries(EXPECTED)) {
    const a = actor(preset);
    for (const c of ALL) {
      // IA is creator-bound; hasCap reports the preset holding it. Owner holds it via isOwner.
      const want = allowed.includes(c);
      check(hasCap(a, c) === want, `${preset} ${c} = ${want ? "allow" : "deny"}`);
    }
  }

  console.log("\n── Part A: billing flag ──");
  check(hasCap(actor("OWNER"), "BIL"), "OWNER BIL always");
  check(!hasCap(actor("ADMINISTRATOR", [], false), "BIL"), "ADMINISTRATOR without billingAccess: no BIL");
  check(hasCap(actor("ADMINISTRATOR", [], true), "BIL"), "ADMINISTRATOR with billingAccess: BIL");
  check(hasCap(actor("READ_ONLY", ["b1"], true), "BIL"), "READ_ONLY with billingAccess flag: BIL (flag is the only source)");

  console.log("\n── Part A: branch visibility ──");
  check(canSeeBranch(actor("OWNER"), "b9"), "OWNER sees any branch");
  check(canSeeBranch(actor("OWNER"), null), "OWNER sees branch-less");
  check(canSeeBranch(actor("ADMINISTRATOR", []), "b9"), "ADMINISTRATOR is all-branch");
  check(canSeeBranch(actor("ADMINISTRATOR", []), null), "ADMINISTRATOR sees branch-less");
  check(canSeeBranch(actor("BRANCH_MANAGER", ["b1"]), "b1"), "BRANCH_MANAGER sees own branch");
  check(!canSeeBranch(actor("BRANCH_MANAGER", ["b1"]), "b2"), "BRANCH_MANAGER blocked from other branch");
  check(!canSeeBranch(actor("BRANCH_MANAGER", ["b1"]), null), "BRANCH_MANAGER blocked from branch-less");
  check(canSeeBranch(actor("INTAKE", ["b1", "b2"]), "b2"), "multi-branch INTAKE sees second branch");

  console.log("\n── Part A: capability-only gates (no request id) ──");
  const capOnlyCases: [string, Cap[], string, number][] = [
    ["my-offers BR", ["BR"], "WORKFORCE", 403], ["my-offers BR", ["BR"], "BRANCH_MANAGER", 200],
    ["message threads MR", ["MR"], "INTAKE", 403], ["message threads MR", ["MR"], "ADMINISTRATOR", 200],
    ["earnings BIL", ["BIL"], "ADMINISTRATOR", 403], ["earnings BIL", ["BIL"], "OWNER", 200],
  ];
  for (const [name, caps, preset, want] of capOnlyCases) {
    check(await runMw(providerCapOnly(caps) as Mw, mockReq(actor(preset))) === want, `${name}: ${preset} → ${want}`);
  }
  const nonProvider = { activeRole: "PARTICIPANT", user: { id: "p" }, params: {}, body: {} } as unknown as Request;
  check(await runMw(providerCapOnly(["BR"]) as Mw, nonProvider) === 200, "non-Provider request passes capability gate");

  console.log("\n── Part A: create gate ──");
  const createCases: [string, number, unknown][] = [
    ["OWNER", 200, {}], ["ADMINISTRATOR", 200, {}], ["BRANCH_MANAGER", 403, {}],
    ["BRANCH_MANAGER", 200, { branchId: "b1" }], ["BRANCH_MANAGER", 403, { branchId: "b2" }],
    ["INTAKE", 200, { branchId: "b1" }], ["INTAKE", 403, {}], ["WORKFORCE", 403, { branchId: "b1" }], ["READ_ONLY", 403, { branchId: "b1" }],
  ];
  for (const [preset, want, body] of createCases) {
    check(await runMw(providerCreateGate as Mw, mockReq(actor(preset), { body })) === want, `create ${preset} ${JSON.stringify(body)} → ${want}`);
  }
}

function dbIsLocal(): boolean {
  const url = process.env.DATABASE_URL ?? "";
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1";
  } catch { return false; }
}

async function partB(): Promise<void> {
  console.log("\n── Part B: request relations and M2 assign scope (local database) ──");
  if (!dbIsLocal()) {
    console.log("BLOCKED | DATABASE_URL is not localhost/127.0.0.1. Part B never runs against Neon or production.");
    return;
  }
  const { prisma } = await import("../src/lib/prisma");
  const tag = `[PERM-MATRIX] ${Date.now()}`;
  const ids: { users: string[]; jobs: string[]; branches: string[] } = { users: [], jobs: [], branches: [] };
  try {
    const mkUser = async (name: string, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({ data: { name: `${tag} ${name}`, status: "ACTIVE", ...extra } });
      ids.users.push(u.id); return u;
    };
    const org = await mkUser("org");
    const other = await mkUser("other org");
    const participant = await mkUser("participant");
    const intakePerson = await mkUser("intake person");
    const b1 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: `${tag} b1` } });
    const b2 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: `${tag} b2` } });
    ids.branches.push(b1.id, b2.id);

    const job = async (postedBy: string, branchId: string | null, createdBy: string | null = null) => {
      const start = new Date(Date.now() + 7 * 864e5);
      const j = await prisma.supportRequest.create({ data: {
        postedByUserId: postedBy, forParticipantUserId: participant.id, title: tag, description: tag, category: "PERSONAL_CARE",
        suburb: "Test", state: "NSW", scheduledStartAt: start, scheduledEndAt: new Date(start.getTime() + 2 * 36e5),
        branchId, createdByActorUserId: createdBy,
      } });
      ids.jobs.push(j.id); return j;
    };
    const ownB1 = await job(org.id, b1.id);
    const ownNoBranch = await job(org.id, null);
    const intakeOwn = await job(org.id, b1.id, intakePerson.id);
    const external = await job(other.id, null);
    const unrelated = await job(other.id, null);
    await prisma.jobApplication.create({ data: { jobId: external.id, applicantUserId: org.id, applicantRole: "PROVIDER" } });

    const gate = (g: Parameters<typeof providerGate>[0]) => providerGate(g) as Mw;
    const cases: [string, Mw, ProviderActor, string, number][] = [
      ["edit own b1 (RM)", gate({ poster: ["RM", "IA"] }), actor("BRANCH_MANAGER", [b1.id]), ownB1.id, 200],
      ["edit own b1 out of branch", gate({ poster: ["RM", "IA"] }), actor("BRANCH_MANAGER", [b2.id]), ownB1.id, 404],
      ["edit branch-less as BRANCH_MANAGER", gate({ poster: ["RM", "IA"] }), actor("BRANCH_MANAGER", [b1.id]), ownNoBranch.id, 404],
      ["edit branch-less as ADMINISTRATOR", gate({ poster: ["RM", "IA"] }), actor("ADMINISTRATOR", []), ownNoBranch.id, 200],
      ["INTAKE edits own draft (IA)", gate({ poster: ["RM", "IA"] }), actor("INTAKE", [b1.id], false, org.id, intakePerson.id), intakeOwn.id, 200],
      ["INTAKE edits someone else's", gate({ poster: ["RM", "IA"] }), actor("INTAKE", [b1.id], false, org.id, "someone-else"), intakeOwn.id, 403],
      ["INTAKE duplicate denied", gate({ poster: ["RC"], intakeDenied: true }), actor("INTAKE", [b1.id], false, org.id, intakePerson.id), intakeOwn.id, 403],
      ["READ_ONLY offer denied", gate({ poster: ["OF"] }), actor("READ_ONLY", [b1.id]), ownB1.id, 403],
      ["concerns RM: BRANCH_MANAGER", gate({ poster: ["RM"] }), actor("BRANCH_MANAGER", [b1.id]), ownB1.id, 200],
      ["concerns RM: INTAKE denied", gate({ poster: ["RM"] }), actor("INTAKE", [b1.id]), ownB1.id, 403],
      ["responder withdraw BR: BRANCH_MANAGER", gate({ responder: ["BR"] }), actor("BRANCH_MANAGER", [b1.id], false, org.id), external.id, 200],
      ["responder withdraw BR: WORKFORCE denied", gate({ responder: ["BR"] }), actor("WORKFORCE", [b1.id], false, org.id), external.id, 403],
      ["responder assign WA: WORKFORCE", gate({ responder: ["WA"] }), actor("WORKFORCE", [b1.id], false, org.id), external.id, 200],
      ["running-late SA: WORKFORCE denied", gate({ responder: ["SA"] }), actor("WORKFORCE", [b1.id], false, org.id), external.id, 403],
      ["unrelated request: 404", gate({ responder: ["BR"] }), actor("OWNER", [], true, org.id), unrelated.id, 404],
      ["apply (noRelation) BR: BRANCH_MANAGER on branch-less external", gate({ responder: ["BR"], noRelation: true }), actor("BRANCH_MANAGER", [b1.id], false, org.id), unrelated.id, 200],
      ["apply (noRelation) BR: INTAKE denied", gate({ responder: ["BR"], noRelation: true }), actor("INTAKE", [b1.id], false, org.id), unrelated.id, 403],
    ];
    for (const [name, mw, a, jobId, want] of cases) {
      const got = await runMw(mw, mockReq({ ...a, orgId: org.id }, { params: { id: jobId } }));
      check(got === want, `${name} → ${want}`, `got ${got}`);
    }

    // M2: worker ↔ branch link scope.
    const worker = await mkUser("managed worker", { accountType: "MANAGED", parentUserId: org.id });
    const scopeB1 = { allBranches: false, branchIds: [b1.id] };
    const scopeB2 = { allBranches: false, branchIds: [b2.id] };
    const scopeAll = { allBranches: true, branchIds: [] };
    const inScope = async (scope: typeof scopeB1) => assertWorkerInAssignScope(org.id, worker.id, scope, "x").then(() => true, () => false);
    check(!(await inScope(scopeB1)), "unlinked worker: BRANCH_MANAGER b1 cannot assign");
    check(await inScope(scopeAll), "unlinked worker: Owner/ADMINISTRATOR can assign");
    const link1 = await prisma.providerWorkerLink.create({ data: { providerUserId: org.id, workerUserId: worker.id, branchId: b1.id } });
    check(await inScope(scopeB1), "linked to b1: b1 can assign");
    check(!(await inScope(scopeB2)), "linked to b1: b2 cannot assign");
    await prisma.providerWorkerLink.create({ data: { providerUserId: org.id, workerUserId: worker.id, branchId: b2.id } });
    check(await inScope(scopeB2), "multi-branch: linked to b2 too, b2 can assign");
    await prisma.providerWorkerLink.update({ where: { id: link1.id }, data: { removedAt: new Date() } });
    check(!(await inScope(scopeB1)), "after unlink from b1: b1 cannot assign");
    check(await inScope(scopeB2), "after unlink from b1: b2 still can");
    let dup = false;
    try { await prisma.providerWorkerLink.create({ data: { providerUserId: org.id, workerUserId: worker.id, branchId: b2.id } }); } catch { dup = true; }
    check(dup, "unique (provider, worker, branch) rejects a duplicate");
  } finally {
    // Cleanup: links cascade with users/branches; delete children before parents.
    await prisma.jobApplication.deleteMany({ where: { jobId: { in: ids.jobs } } });
    await prisma.supportRequest.deleteMany({ where: { id: { in: ids.jobs } } });
    await prisma.providerWorkerLink.deleteMany({ where: { branchId: { in: ids.branches } } });
    await prisma.providerBranch.deleteMany({ where: { id: { in: ids.branches } } });
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
    await prisma.$disconnect();
  }
}

(async () => {
  await partA();
  await partB();
  console.log(`\nResult: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
