/* eslint-disable no-console */
// Provider organisation permissions, end to end over HTTP against a RUNNING server on a disposable database.
//
//   SMOKE_BASE_URL=http://localhost:5001 DATABASE_URL=<local disposable> npx tsx scripts/org-permissions-e2e.ts
//
// Refuses to run unless DATABASE_URL is localhost / 127.0.0.1 (the setup writes rows directly).
// Setup only (administrator records, branches, managed-worker conversion, offer expiry clock) goes through Prisma;
// every check is an HTTP call made as the real person's token.

const BASE = process.env.SMOKE_BASE_URL ?? "http://localhost:5001";
{
  let host = "";
  try { host = new URL(process.env.DATABASE_URL ?? "").hostname; } catch { /* empty */ }
  if (host !== "localhost" && host !== "127.0.0.1") {
    console.log("BLOCKED | DATABASE_URL is not a local database. This suite never runs against Neon or production.");
    process.exit(2);
  }
}

import { prisma } from "../src/lib/prisma";
import { expireStaleOffers } from "../src/modules/jobs/job.service";

const SUF = String(Math.floor(100000 + Math.random() * 900000));
const PASSWORD = "Passw0rd!23";
let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, extra = ""): boolean {
  if (ok) { pass++; console.log(`PASS | ${name}`); }
  else    { fail++; console.log(`FAIL | ${name}${extra ? ` | ${extra}` : ""}`); }
  return ok;
}

interface Res { status: number; body: any }
async function req(method: string, path: string, body?: unknown, token?: string): Promise<Res> {
  const r = await fetch(BASE + path, {
    signal: AbortSignal.timeout(20000), method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: r.status, body: parsed };
}
const data = (r: Res) => r.body?.data ?? r.body;
const short = (r: Res) => `status=${r.status} ${JSON.stringify(r.body).slice(0, 180)}`;

interface Actor { token: string; id: string; devCode: string; tag: string }

async function register(role: string, tag: string): Promise<Actor> {
  const email = `${tag}${SUF}@perm.test`;
  const phone = `+6141${Math.floor(1000000 + Math.random() * 8999999)}`;
  const r = await req("POST", "/auth/register", { email, phone, password: PASSWORD, name: `Perm ${tag}`, role });
  if (r.status !== 201) throw new Error(`register ${tag}: ${short(r)}`);
  const d = data(r);
  const a = { token: d.accessToken ?? d.tokens?.accessToken, id: d.user?.id, devCode: String(d._dev_code ?? d._dev?.code ?? ""), tag };
  await req("POST", "/auth/verify/confirm", { channel: "phone", code: a.devCode }, a.token);
  return a;
}

const REQUIRED_DOCS: Record<string, string[]> = {
  SUPPORT_WORKER: ["POLICE_CHECK", "NDIS_SCREENING", "FIRST_AID", "CPR", "MANUAL_HANDLING", "DRIVERS_LICENCE", "PUBLIC_LIABILITY_INSURANCE", "PERSONAL_ACCIDENT_INSURANCE", "QUALIFICATION_CERTIFICATE"],
  PROVIDER: ["PUBLIC_LIABILITY_INSURANCE", "PROFESSIONAL_INDEMNITY", "NDIS_AUDIT"],
  COORDINATOR: ["POLICE_CHECK", "PROFESSIONAL_INDEMNITY", "PUBLIC_LIABILITY_INSURANCE", "QUALIFICATION_CERTIFICATE"],
};
async function docs(a: Actor, role: string): Promise<void> {
  for (const docType of REQUIRED_DOCS[role] ?? []) {
    const form = new FormData();
    form.append("docType", docType);
    form.append("file", new Blob([`perm test ${docType}`], { type: "application/pdf" }), `${docType}.pdf`);
    const r = await fetch(BASE + "/users/me/documents", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: form });
    if (r.status !== 201) throw new Error(`doc ${docType} for ${a.tag}: ${r.status}`);
  }
}
async function activate(a: Actor, planKey?: string, role?: string): Promise<void> {
  let planId: string | undefined;
  if (planKey && role) {
    const r = await req("GET", `/subscriptions/plans?role=${role}`, undefined, a.token);
    const plans = Array.isArray(data(r)) ? data(r) : data(r).plans ?? [];
    planId = plans.find((p: any) => p.key === planKey)?.id;
  }
  const r = await req("POST", "/subscriptions/activate", planId ? { planId } : {}, a.token);
  if (r.status !== 200) throw new Error(`activate ${a.tag}: ${short(r)}`);
}

function validAbn(): string {
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  for (;;) {
    const d = Array.from({ length: 11 }, () => Math.floor(Math.random() * 10));
    d[0] = 1 + Math.floor(Math.random() * 9);
    if (d.reduce((s, v, i) => s + (i === 0 ? v - 1 : v) * w[i], 0) % 89 === 0) return d.join("");
  }
}

async function participant(tag: string): Promise<Actor> {
  const a = await register("PARTICIPANT", tag);
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  await activate(a);
  return a;
}
async function worker(tag: string): Promise<Actor> {
  const a = await register("SUPPORT_WORKER", tag);
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  await req("POST", "/users/me/profile/worker", { rightToWork: "CITIZEN", servicesOffered: ["PERSONAL_CARE"], experienceLevel: "EXPERIENCED", suburb: "Parramatta", serviceAreas: ["Parramatta"] }, a.token);
  await docs(a, "SUPPORT_WORKER");
  await activate(a, "WORKER_BASIC", "SUPPORT_WORKER");
  return a;
}
async function providerOrg(tag: string): Promise<Actor> {
  const a = await register("PROVIDER", tag);
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  const r = await req("POST", "/users/me/profile/provider", {
    businessName: `Perm ${tag}`, abn: validAbn(), ndisRegistered: true, ndisProviderNumber: "4-PERM01",
    coreServices: ["PERSONAL_CARE"], registeredSupports: ["PERSONAL_CARE"], registrationExpiryDate: null, registrationDeclaration: true,
  }, a.token);
  if (r.status !== 200) throw new Error(`provider profile ${tag}: ${short(r)}`);
  await docs(a, "PROVIDER");
  await activate(a, "PROVIDER_ORG_STARTER", "PROVIDER");
  return a;
}
// An Administrator person: a Provider login with no organisation profile of their own, attached to the org.
async function admin(orgId: string, preset: string, branchIds: string[], tag: string, billingAccess = false): Promise<Actor> {
  const a = await register("PROVIDER", tag);
  await prisma.providerAdministrator.create({
    data: { providerUserId: orgId, userId: a.id, rolePreset: preset, status: "ACTIVE", billingAccess, acceptedAt: new Date(), branches: { connect: branchIds.map((id) => ({ id })) } },
  });
  return a;
}

function jobBody(title: string, extra: Record<string, unknown> = {}) {
  const start = new Date(Date.now() + 72 * 3600 * 1000);
  const end = new Date(Date.now() + 74 * 3600 * 1000);
  return {
    title: `[PERM] ${title}`, description: "Automated permission test request — safe to delete.",
    category: "PERSONAL_CARE", urgency: "ROUTINE", suburb: "Parramatta", state: "NSW", postcode: "2150",
    scheduledStartAt: start.toISOString(), scheduledEndAt: end.toISOString(),
    totalHours: 2, budgetType: "FIXED_HOURLY", budgetPerHour: 55, visibilityTarget: "ALL", asDraft: false, ...extra,
  };
}
const jobOf = (r: Res) => data(r).job ?? data(r);

(async () => {
  console.log(`Org permission e2e → ${BASE}  (suffix ${SUF})`);

  // ── Setup ──
  const P = await participant("part");
  const org = await providerOrg("org");
  const other = await providerOrg("otherorg");
  const b1 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: `Perm b1 ${SUF}` } });
  const b2 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: `Perm b2 ${SUF}` } });
  const A = {
    ADMIN: await admin(org.id, "ADMINISTRATOR", [], "adm"),
    BM1: await admin(org.id, "BRANCH_MANAGER", [b1.id], "bm1"),
    BM2: await admin(org.id, "BRANCH_MANAGER", [b2.id], "bm2"),
    INTAKE: await admin(org.id, "INTAKE", [b1.id], "intake"),
    WF: await admin(org.id, "WORKFORCE", [b1.id], "wf"),
    RO: await admin(org.id, "READ_ONLY", [b1.id], "ro"),
  };

  // ── 1. Organisation-posted request: create gate and creator tracking ──
  console.log("\n── create and creator tracking ──");
  let r = await req("POST", "/jobs", jobBody("Org b1 request", { branchId: b1.id }), A.BM1.token);
  check(r.status === 201, "Branch Manager posts into own branch", short(r));
  const orgJob = jobOf(r);
  const orgJobRow = orgJob?.id ? await prisma.supportRequest.findUnique({ where: { id: orgJob.id }, select: { postedByUserId: true, createdByActorUserId: true } }) : null;
  check(orgJobRow?.postedByUserId === org.id && orgJobRow?.createdByActorUserId === A.BM1.id, "request posted as the organisation, creator = Branch Manager person", JSON.stringify(orgJobRow));
  r = await req("POST", "/jobs", jobBody("BM1 into b2", { branchId: b2.id }), A.BM1.token);
  check(r.status === 403, "Branch Manager cannot post into another branch", short(r));
  r = await req("POST", "/jobs", jobBody("WF post", { branchId: b1.id }), A.WF.token);
  check(r.status === 403, "Workforce cannot post", short(r));
  r = await req("POST", "/jobs", jobBody("RO post", { branchId: b1.id }), A.RO.token);
  check(r.status === 403, "Read-only cannot post", short(r));
  r = await req("POST", "/jobs", jobBody("Intake draft", { branchId: b1.id, asDraft: true }), A.INTAKE.token);
  check(r.status === 201, "Intake creates a draft in own branch", short(r));
  const intakeJob = jobOf(r);
  r = await req("POST", "/jobs", jobBody("Owner branch-less"), org.token);
  check(r.status === 201, "Owner posts a branch-less request", short(r));
  const ownerJob = jobOf(r);

  // ── 2. Poster-side capability per preset (edit = RM, IA for Intake's own) ──
  console.log("\n── poster-side presets ──");
  const edit = (id: string, t: Actor) => req("PATCH", `/jobs/${id}`, { description: "Edited by permission test." }, t.token);
  check((await edit(orgJob.id, A.ADMIN)).status === 200, "Administrator edits a branch request");
  check((await edit(orgJob.id, A.BM1)).status === 200, "Branch Manager edits own-branch request");
  check((await edit(orgJob.id, A.BM2)).status === 404, "Branch Manager of another branch: request not found (branch isolation)");
  check((await edit(orgJob.id, A.INTAKE)).status === 403, "Intake cannot edit a request it did not create");
  check((await edit(intakeJob.id, A.INTAKE)).status === 200, "Intake edits its own draft");
  check((await edit(orgJob.id, A.WF)).status === 403, "Workforce cannot edit");
  check((await edit(orgJob.id, A.RO)).status === 403, "Read-only cannot edit");
  check((await edit(ownerJob.id, A.BM1)).status === 404, "Branch Manager cannot see a branch-less organisation request");
  check((await edit(ownerJob.id, A.ADMIN)).status === 200, "Administrator edits a branch-less request");
  r = await req("POST", `/jobs/${intakeJob.id}/duplicate`, {}, A.INTAKE.token);
  check(r.status === 403, "Intake cannot duplicate (D-g)", short(r));
  r = await req("GET", `/jobs/${orgJob.id}`, undefined, A.RO.token);
  check(r.status === 200 && Array.isArray(jobOf(r).viewerCapabilities) && jobOf(r).viewerCapabilities.join() === "RR",
    "Read-only can view; viewerCapabilities = [RR]", `caps=${JSON.stringify(jobOf(r)?.viewerCapabilities)}`);
  r = await req("GET", `/jobs/${orgJob.id}`, undefined, A.BM2.token);
  check(r.status === 404, "Branch Manager of another branch: request detail not found", short(r));
  r = await req("POST", `/job-invites/${orgJob.id}`, {}, A.RO.token);
  check(r.status === 403, "Read-only cannot send invitations (OF)", short(r));

  // ── 3. Organisation isolation ──
  console.log("\n── organisation isolation ──");
  r = await req("POST", "/jobs", jobBody("Other org request"), other.token);
  const otherJob = jobOf(r);
  check((await edit(otherJob.id, A.ADMIN)).status === 404, "Administrator cannot edit another organisation's request");
  r = await req("GET", `/jobs/${otherJob.id}/applications`, undefined, A.ADMIN.token);
  check(r.status === 404, "Administrator cannot list another organisation's applicants", short(r));
  r = await req("POST", "/provider-org/worker-links", { workerUserId: other.id, branchId: b1.id }, org.token);
  check(r.status === 400, "cannot link a user who is not the organisation's managed worker", short(r));

  // ── 4. One-click Provider response (D-a) and one-click acceptance ──
  console.log("\n── respond and accept ──");
  const pBody = jobBody("Participant request");
  r = await req("POST", "/jobs", pBody, P.token);
  const pJob = jobOf(r);
  r = await req("POST", `/jobs/${pJob.id}/apply`, {}, A.WF.token);
  check(r.status === 403, "Workforce cannot respond", short(r));
  r = await req("POST", `/jobs/${pJob.id}/apply`, {}, A.RO.token);
  check(r.status === 403, "Read-only cannot respond", short(r));
  r = await req("POST", `/jobs/${pJob.id}/apply`, {}, A.INTAKE.token);
  check(r.status === 403, "Intake cannot respond", short(r));
  r = await req("POST", `/jobs/${pJob.id}/apply`, {}, A.BM1.token);
  const pApp = data(r).application ?? data(r);
  check(r.status === 201 && pApp?.applicantUserId === org.id && pApp?.applicationData?.responseType === "POSTED_TERMS" && pApp?.applicationData?.availability !== "PARTIAL",
    "Branch Manager responds in one click to an unbranched Participant request, as the organisation (FULL, posted terms)", short(r));
  r = await req("GET", `/jobs/${pJob.id}/applications`, undefined, P.token);
  const offerTo = (data(r).applications ?? []).find((x: any) => x.applicantUserId === org.id);
  const start = Date.parse(pBody.scheduledStartAt);
  r = await req("PATCH", `/jobs/${pJob.id}/applications/${offerTo?.id}/select`, { offerRate: 61, offerStartAt: new Date(start).toISOString(), offerEndAt: new Date(start + 3 * 3600000).toISOString() }, P.token);
  check(r.status === 200 && jobOf(r).status === "OFFERED", "Participant sends the offer with final terms", short(r));
  r = await req("GET", `/jobs/${pJob.id}`, undefined, A.BM1.token);
  check(Number(jobOf(r).myOfferTerms?.rate ?? jobOf(r).myOfferTerms?.offerRate) === 61 || JSON.stringify(jobOf(r).myOfferTerms ?? {}).includes("61"),
    "accept screen data carries the final offer terms (myOfferTerms)", `myOfferTerms=${JSON.stringify(jobOf(r).myOfferTerms)}`);
  r = await req("PATCH", `/jobs/${pJob.id}/confirm-assignment`, {}, A.WF.token);
  check(r.status === 403, "Workforce cannot accept the offer", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/confirm-assignment`, { workerUserId: P.id }, A.BM1.token);
  check(r.status >= 400, "Accept refuses a named worker that isn't the organisation's", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/confirm-assignment`, {}, A.BM1.token);
  r = await req("GET", `/jobs/${pJob.id}`, undefined, P.token);
  const booked = jobOf(r);
  check(booked.status === "ASSIGNED" && booked.assignedWorkerUserId == null && Number(booked.budgetPerHour) === 61 && Number(booked.totalHours) === 3,
    "Branch Manager accepts in one click: booking confirmed, terms copied, worker to be assigned", `status=${booked.status} worker=${booked.assignedWorkerUserId} rate=${booked.budgetPerHour} hours=${booked.totalHours}`);

  // ── 5. Post-confirmation assignment with M2 branch links (D-b) ──
  console.log("\n── assignment scope ──");
  const mw1 = await worker("mw1");
  const mw2 = await worker("mw2");
  for (const w of [mw1, mw2]) await prisma.user.update({ where: { id: w.id }, data: { accountType: "MANAGED", parentUserId: org.id } });
  r = await req("POST", "/provider-org/worker-links", { workerUserId: mw1.id, branchId: b1.id }, A.BM1.token);
  check(r.status === 403, "Branch Manager cannot create worker links", short(r));
  r = await req("POST", "/provider-org/worker-links", { workerUserId: mw1.id, branchId: b1.id }, org.token);
  check(r.status === 201, "Owner links managed worker 1 to branch 1", short(r));
  const link1 = data(r).link;
  r = await req("POST", "/provider-org/worker-links", { workerUserId: mw1.id, branchId: b1.id }, A.ADMIN.token);
  check(r.status === 409, "duplicate active link is a conflict", short(r));
  r = await req("GET", `/jobs/${pJob.id}/rosterable-workers`, undefined, A.WF.token);
  const roster: any[] = data(r).workers ?? data(r) ?? [];
  const mw2Row = Array.isArray(roster) ? roster.find((x: any) => (x.id ?? x.userId) === mw2.id) : null;
  check(r.status === 200 && JSON.stringify(mw2Row ?? {}).includes("Not linked"), "Workforce roster marks the unlinked worker 'Not linked to one of your branches'", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw2.id }, A.WF.token);
  check(r.status === 403, "Workforce cannot assign an unlinked worker", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw1.id }, A.BM2.token);
  check(r.status === 403, "Branch Manager of branch 2 cannot assign a branch-1 worker", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw1.id }, A.RO.token);
  check(r.status === 403, "Read-only cannot assign", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw1.id }, A.WF.token);
  check(r.status === 200, "Workforce assigns the linked worker after confirmation", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw2.id }, A.ADMIN.token);
  check(r.status === 200, "Administrator swaps in an unlinked worker (all-branch)", short(r));
  r = await req("GET", `/jobs/${pJob.id}`, undefined, P.token);
  check(jobOf(r).assignedWorkerUserId === mw2.id && jobOf(r).status === "ASSIGNED", "Participant sees the swapped worker on a confirmed booking", `worker=${jobOf(r).assignedWorkerUserId}`);
  const notes = await prisma.notification.findMany({ where: { userId: P.id }, select: { title: true, body: true } }).catch(() => []);
  check(notes.length > 0, "Participant received booking notifications", `count=${notes.length}`);
  r = await req("DELETE", `/provider-org/worker-links/${link1?.id}`, undefined, org.token);
  check(r.status === 200, "Owner unlinks worker 1", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/assign-worker`, { workerUserId: mw1.id }, A.WF.token);
  check(r.status === 403, "after unlink Workforce can no longer assign worker 1", short(r));
  r = await req("POST", "/provider-org/worker-links", { workerUserId: mw1.id, branchId: b1.id }, org.token);
  check(r.status === 201, "re-linking revives the link", short(r));

  // ── 6. Shift operations (D-h) ──
  console.log("\n── shift operations ──");
  r = await req("PATCH", `/jobs/${pJob.id}/running-late`, { minutes: 10 }, A.WF.token);
  check(r.status === 403, "Workforce cannot send running-late (SA)", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/start`, {}, A.WF.token);
  check(r.status === 403, "Workforce cannot start the shift", short(r));
  r = await req("PATCH", `/jobs/${pJob.id}/start`, {}, A.INTAKE.token);
  check(r.status === 403, "Intake cannot start the shift", short(r));

  // ── 7. Applicant handling on an organisation request ──
  console.log("\n── applicants on an organisation request ──");
  const sw1 = await worker("sw1");
  const sw2 = await worker("sw2");
  const sw3 = await worker("sw3");
  r = await req("POST", `/jobs/${orgJob.id}/apply`, { note: "first", proposedRate: 50 }, sw1.token);
  check(r.status === 201, "worker 1 responds to the organisation request", short(r));
  await req("POST", `/jobs/${orgJob.id}/apply`, {}, sw2.token);
  await req("POST", `/jobs/${orgJob.id}/apply`, { proposedRate: 70 }, sw3.token);
  r = await req("GET", `/jobs/${orgJob.id}/applications`, undefined, A.RO.token);
  check(r.status === 403, "Read-only cannot list applicants (AR)", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/applications`, undefined, A.ADMIN.token);
  const full = data(r).applications ?? [];
  check(r.status === 200 && full.length === 3, "Administrator lists all applicants", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/applications?pageSize=2&page=2`, undefined, A.ADMIN.token);
  check(data(r).total === 3 && (data(r).applications ?? []).length === 1 && data(r).page === 2, "pagination: page 2 of size 2 has 1 of 3", `total=${data(r).total}`);
  r = await req("GET", `/jobs/${orgJob.id}/applications?sort=rate`, undefined, A.ADMIN.token);
  const rates = (data(r).applications ?? []).map((x: any) => x.rate ?? null).filter((x: any) => x != null).map(Number);
  check(r.status === 200 && rates.length >= 2 && rates.every((v: number, i: number) => i === 0 || rates[i - 1] <= v), "sort=rate lists the lowest rate first", `rates=${JSON.stringify(rates)}`);
  r = await req("GET", `/jobs/${orgJob.id}/applications?sort=best`, undefined, A.ADMIN.token);
  const scores = (data(r).applications ?? []).map((x: any) => x.bestScore ?? x.score ?? null).filter((x: any) => x != null);
  check(r.status === 200 && scores.every((s: number, i: number) => i === 0 || scores[i - 1] >= s), "best-first order is non-increasing", `scores=${JSON.stringify(scores)}`);
  r = await req("GET", `/jobs/${orgJob.id}/applications?role=PROVIDER`, undefined, A.ADMIN.token);
  check(r.status === 200 && data(r).total === 0, "role filter: no Provider applicants", `total=${data(r).total}`);
  r = await req("GET", `/jobs/${orgJob.id}/applications`, undefined, A.INTAKE.token);
  const intakeKeys = Object.keys((data(r).applications ?? [])[0]?.applicant ?? {});
  const adminKeys = Object.keys(full[0]?.applicant ?? {});
  check(r.status === 200 && intakeKeys.length > 0 && intakeKeys.every((k) => ["id", "name", "avatarUrl", "providerSummary"].includes(k)) && adminKeys.length > intakeKeys.length,
    "Intake (AR without AP) gets the summary applicant list only", `intake=${intakeKeys.join(",")} admin=${adminKeys.length} keys`);
  const firstApp = full.find((x: any) => x.applicantUserId === sw1.id);
  const secondApp = full.find((x: any) => x.applicantUserId === sw2.id);
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${firstApp?.id}/note`, { note: "Private note" }, A.INTAKE.token);
  check(r.status === 403, "Intake cannot add a note (AN)", short(r));
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${firstApp?.id}/note`, { note: "Private note" }, A.BM1.token);
  check(r.status === 200, "Branch Manager adds a note", short(r));
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${firstApp?.id}/shortlist`, {}, A.WF.token);
  check(r.status === 403, "Workforce cannot shortlist", short(r));
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${firstApp?.id}/shortlist`, {}, A.BM1.token);
  check(r.status === 200, "Branch Manager shortlists", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/applications/${firstApp?.id}/documents`, undefined, A.RO.token);
  check(r.status === 403, "Read-only cannot open applicant documents (DOC)", short(r));
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${secondApp?.id}/decline`, { reason: "Not the right fit" }, A.WF.token);
  check(r.status === 403, "Workforce cannot decline", short(r));
  r = await req("PATCH", `/jobs/${orgJob.id}/applications/${secondApp?.id}/decline`, { reason: "Not the right fit" }, A.BM1.token);
  check(r.status === 200, "Branch Manager declines worker 2", short(r));

  // ── 8. Messaging privacy (D-c, D-d) ──
  console.log("\n── messaging ──");
  r = await req("GET", `/jobs/${orgJob.id}/messages`, undefined, A.BM1.token);
  check(r.status === 400, "Provider poster must name the applicant (counterpartUserId) to read messages", short(r));
  const secret = `for-sw1-only-${SUF}`;
  r = await req("POST", `/jobs/${orgJob.id}/messages`, { body: secret, counterpartUserId: sw1.id }, A.BM1.token);
  check(r.status === 201, "Branch Manager messages worker 1", short(r));
  r = await req("POST", `/jobs/${orgJob.id}/messages`, { body: "x", counterpartUserId: sw1.id }, A.RO.token);
  check(r.status === 403, "Read-only cannot send messages", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/messages?with=${sw1.id}`, undefined, A.RO.token);
  check(r.status === 403, "Read-only cannot read messages (MR)", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/messages`, undefined, sw3.token);
  check(r.status === 200 && !JSON.stringify(r.body).includes(secret), "worker 3 cannot read worker 1's thread", short(r));
  r = await req("GET", `/jobs/${orgJob.id}/messages`, undefined, sw2.token);
  check(r.status === 200, "declined worker 2 can still read its history", short(r));
  r = await req("POST", `/jobs/${orgJob.id}/messages`, { body: "still there?" }, sw2.token);
  check(r.status === 403, "declined worker 2 cannot send", short(r));
  r = await req("GET", "/jobs/messages/threads", undefined, A.BM1.token);
  const threads = JSON.stringify(data(r));
  check(r.status === 200, "Branch Manager lists threads", short(r));
  r = await req("GET", "/jobs/messages/threads", undefined, A.INTAKE.token);
  check(r.status === 403, "Intake has no message thread list (no MR)", short(r));
  r = await req("GET", "/jobs/messages/threads", undefined, sw3.token);
  check(!JSON.stringify(data(r)).includes(secret), "worker 3's thread list does not show worker 1's last message", `threadsBM=${threads.length}`);

  // ── 9. Concern activity (category and time, no body) ──
  console.log("\n── concern activity ──");
  const body = `Concern body ${SUF}`;
  r = await req("POST", `/jobs/${pJob.id}/concerns`, { category: "TIMING", message: body }, P.token);
  check(r.status === 200 || r.status === 201, "Participant raises a concern on the Provider booking", short(r));
  r = await req("GET", `/jobs/${pJob.id}/activity`, undefined, P.token);
  const ev = (data(r).activity ?? []).find((e: any) => e.type === "CONCERN_RAISED");
  check(!!ev && ev.category === "TIMING" && !JSON.stringify(data(r)).includes(body), "activity shows CONCERN_RAISED with category only", JSON.stringify(ev));
  r = await req("GET", `/jobs/${pJob.id}/messages`, undefined, A.BM1.token);
  check(r.status === 200 && JSON.stringify(r.body).includes(body), "the concern reaches the Provider's thread (responder side)", short(r));

  // ── 10. Case 5: OFFERED → expire → OPEN; Case 13: dual-role worker path ──
  console.log("\n── offer expiry and dual role ──");
  r = await req("POST", "/jobs", jobBody("Expiry"), P.token);
  const eJob = jobOf(r);
  const ew = await worker("expw");
  const eApp = data(await req("POST", `/jobs/${eJob.id}/apply`, {}, ew.token));
  r = await req("PATCH", `/jobs/${eJob.id}/applications/${(eApp.application ?? eApp).id}/select`, { offerRate: 55 }, P.token);
  await expireStaleOffers(new Date(Date.now() + 80 * 3600000));
  r = await req("GET", `/jobs/${eJob.id}`, undefined, P.token);
  check(jobOf(r).status === "OPEN", "an expired offer returns the request to OPEN", `status=${jobOf(r).status}`);

  // Dual role: the worker path checks the person's own time clashes; the Provider path does not (the Provider assigns later).
  const dBody = jobBody("Dual role");
  r = await req("POST", "/jobs", dBody, P.token);
  const dJob = jobOf(r);
  const dual = await worker("dual");
  await prisma.userRoleAssignment.create({ data: { userId: dual.id, role: "PROVIDER" } }).catch(() => undefined);
  const dApp = data(await req("POST", `/jobs/${dJob.id}/apply`, {}, dual.token));
  await req("PATCH", `/jobs/${dJob.id}/applications/${(dApp.application ?? dApp).id}/select`, { offerRate: 55 }, P.token);
  r = await req("PATCH", `/jobs/${dJob.id}/confirm-assignment`, {}, dual.token);
  check(r.status === 200, "dual-role user accepts the first booking", short(r));
  r = await req("POST", "/jobs", { ...dBody, title: "[PERM] Dual role clash" }, P.token);
  const dJob2 = jobOf(r);
  const dApp2 = data(await req("POST", `/jobs/${dJob2.id}/apply`, {}, dual.token));
  await req("PATCH", `/jobs/${dJob2.id}/applications/${(dApp2.application ?? dApp2).id}/select`, { offerRate: 55 }, P.token);
  r = await req("PATCH", `/jobs/${dJob2.id}/confirm-assignment`, {}, dual.token);
  check((dApp2.application ?? dApp2).applicantRole === "SUPPORT_WORKER" && r.status >= 400,
    "a dual-role user who applied as a Support Worker takes the worker path (own clash check applies)", `role=${(dApp2.application ?? dApp2).applicantRole} ${short(r)}`);

  // ── 12. Support Coordinator regression (existing rules, unaffected by the Provider gates) ──
  console.log("\n── coordinator regression ──");
  const sc = await register("COORDINATOR", "sc");
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, sc.token);
  r = await req("POST", "/users/me/profile/coordinator", { roleType: "INDEPENDENT" }, sc.token);
  if (r.status !== 200) throw new Error(`coordinator profile: ${short(r)}`);
  await docs(sc, "COORDINATOR");
  await activate(sc, "COORDINATOR_BASIC", "COORDINATOR");
  r = await req("POST", "/jobs", jobBody("Coordinator request", { inlineParticipant: { name: `Perm managed participant ${SUF}`, suburb: "Parramatta" } }), sc.token);
  check(r.status === 201, "Coordinator posts for a managed participant", short(r));
  const scJob = jobOf(r);
  const scApp = data(await req("POST", `/jobs/${scJob.id}/apply`, {}, A.BM1.token));
  r = await req("PATCH", `/jobs/${scJob.id}/applications/${(scApp.application ?? scApp).id}/select`, { offerRate: 57 }, sc.token);
  check(r.status === 200, "Coordinator sends an offer to the Provider organisation", short(r));
  r = await req("PATCH", `/jobs/${scJob.id}/confirm-assignment`, {}, A.BM1.token);
  check(r.status === 200, "Branch Manager accepts the Coordinator's offer", short(r));
  r = await req("POST", `/jobs/${scJob.id}/concerns`, { category: "WORKER", message: `SC concern ${SUF}` }, sc.token);
  check(r.status === 200 || r.status === 201, "Coordinator (poster) raises a concern", short(r));
  r = await req("GET", `/jobs/${scJob.id}/activity`, undefined, sc.token);
  check((data(r).activity ?? []).some((e: any) => e.type === "CONCERN_RAISED" && e.category === "WORKER"), "Coordinator's activity shows the concern category", short(r));
  r = await req("GET", `/jobs/${scJob.id}/messages`, undefined, sc.token);
  check(r.status === 200, "Coordinator reads messages without naming a counterpart (only Provider posters must)", short(r));
  r = await req("POST", `/jobs/${scJob.id}/concerns`, { category: "OTHER", message: "x" }, A.ADMIN.token);
  check(r.status === 404 || r.status === 403, "an unrelated Provider Administrator cannot raise a concern on it", short(r));

  // ── 11. Billing (BIL) ──
  console.log("\n── billing ──");
  r = await req("GET", "/jobs/earnings/mine", undefined, A.ADMIN.token);
  check(r.status === 403, "Administrator without billing access cannot open earnings", short(r));
  r = await req("GET", "/jobs/earnings/mine", undefined, org.token);
  check(r.status === 200, "Owner opens earnings", short(r));

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  await prisma.$disconnect();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error("CRASH", e); await prisma.$disconnect(); process.exit(1); });
