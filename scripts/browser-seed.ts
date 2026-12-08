/* eslint-disable no-console */
// Browser-check seed (PDF scenario). Writes accounts and request ids to OUT_FILE. Based on org-permissions-e2e.ts.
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

const SUF = String(Math.floor(100000 + Math.random() * 900000));
import { writeFileSync } from "fs";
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
  const r = await req("POST", "/auth/register", { email, phone, password: PASSWORD, name: NAMES[tag] ?? NAMES[tag] ?? `Perm ${tag}`, role });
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
    businessName: NAMES[tag] ?? `Perm ${tag}`, abn: validAbn(), ndisRegistered: true, ndisProviderNumber: "4-PERM01",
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


const NAMES: Record<string, string> = {
  claire: "Claire Coordinator", bob: "Bob Worker", dana: "Dana Worker", org: "Care Partners", owner: "Care Partners",
  adm: "Alex Administrator", bm1: "Bree Branch Manager", bm2: "Ben Branch Manager", intake: "Ivy Intake", wf: "Wes Workforce", ro: "Rae Read-only",
  part: "Pat Participant", mw1: "Mia Team Worker", mw2: "Max Team Worker",
};
const OUT_FILE = process.env.OUT_FILE ?? "browser-seed.json";

(async () => {
  const claire = await register("COORDINATOR", "claire");
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, claire.token);
  await req("POST", "/users/me/profile/coordinator", { roleType: "INDEPENDENT" }, claire.token);
  await docs(claire, "COORDINATOR");
  await activate(claire, "COORDINATOR_BASIC", "COORDINATOR");
  const bob = await worker("bob");
  const dana = await worker("dana");
  const P = await participant("part");
  const org = await providerOrg("org");
  await prisma.providerProfile.update({ where: { userId: org.id }, data: { businessName: "Care Partners" } });
  const b1 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: "Parramatta branch" } });
  const b2 = await prisma.providerBranch.create({ data: { providerUserId: org.id, name: "Blacktown branch" } });
  const A = {
    adm: await admin(org.id, "ADMINISTRATOR", [], "adm"),
    bm1: await admin(org.id, "BRANCH_MANAGER", [b1.id], "bm1"),
    bm2: await admin(org.id, "BRANCH_MANAGER", [b2.id], "bm2"),
    intake: await admin(org.id, "INTAKE", [b1.id], "intake"),
    wf: await admin(org.id, "WORKFORCE", [b1.id], "wf"),
    ro: await admin(org.id, "READ_ONLY", [b1.id], "ro"),
  };
  const mw1 = await worker("mw1");
  const mw2 = await worker("mw2");
  for (const w of [mw1, mw2]) await prisma.user.update({ where: { id: w.id }, data: { accountType: "MANAGED", parentUserId: org.id } });
  await req("POST", "/provider-org/worker-links", { workerUserId: mw1.id, branchId: b1.id }, org.token);

  const sc = (title: string) => jobBody(title, { inlineParticipant: { name: `Sam Participant ${SUF}`, suburb: "Parramatta" } });
  // R1: responses stage (PDF page 1)
  const r1 = jobOf(await req("POST", "/jobs", sc("Personal Care"), claire.token));
  await req("POST", `/jobs/${r1.id}/apply`, { proposedRate: 45 }, bob.token);
  await req("POST", `/jobs/${r1.id}/apply`, {}, A.bm1.token);
  await req("POST", `/jobs/${r1.id}/apply`, { proposedRate: 48 }, dana.token);
  // R2: offer sent to Bob (PDF pages 2 and 3)
  const r2 = jobOf(await req("POST", "/jobs", sc("Personal Care - offer"), claire.token));
  const r2b = data(await req("POST", `/jobs/${r2.id}/apply`, { proposedRate: 45 }, bob.token));
  await req("POST", `/jobs/${r2.id}/apply`, {}, A.bm1.token);
  await req("PATCH", `/jobs/${r2.id}/applications/${(r2b.application ?? r2b).id}/select`, { offerRate: 45 }, claire.token);
  // R3: offer sent to the Provider organisation (Provider accept screen)
  const r3 = jobOf(await req("POST", "/jobs", sc("Community Access - Provider offer"), claire.token));
  const r3p = data(await req("POST", `/jobs/${r3.id}/apply`, {}, A.bm1.token));
  await req("PATCH", `/jobs/${r3.id}/applications/${(r3p.application ?? r3p).id}/select`, { offerRate: 62 }, claire.token);
  // R4: confirmed Provider booking, worker to be assigned, concern raised (PDF page 4, Provider path)
  const r4 = jobOf(await req("POST", "/jobs", sc("Personal Care - confirmed"), claire.token));
  const r4p = data(await req("POST", `/jobs/${r4.id}/apply`, {}, A.bm1.token));
  await req("PATCH", `/jobs/${r4.id}/applications/${(r4p.application ?? r4p).id}/select`, { offerRate: 60 }, claire.token);
  await req("PATCH", `/jobs/${r4.id}/confirm-assignment`, {}, A.bm1.token);
  await req("POST", `/jobs/${r4.id}/concerns`, { category: "TIMING", message: "Please confirm arrival time." }, claire.token);
  // R5: confirmed worker booking (PDF page 4, worker path)
  const r5 = jobOf(await req("POST", "/jobs", sc("Personal Care - Bob confirmed"), claire.token));
  const r5b = data(await req("POST", `/jobs/${r5.id}/apply`, { proposedRate: 45 }, bob.token));
  await req("POST", `/jobs/${r5.id}/apply`, {}, A.bm1.token);
  await req("PATCH", `/jobs/${r5.id}/applications/${(r5b.application ?? r5b).id}/select`, { offerRate: 45 }, claire.token);
  await req("PATCH", `/jobs/${r5.id}/confirm-assignment`, {}, bob.token);
  // R6: organisation-posted request in branch 1 with responses; R7: Intake's own draft
  const r6 = jobOf(await req("POST", "/jobs", jobBody("Weekend support shift", { branchId: b1.id }), A.bm1.token));
  await req("POST", `/jobs/${r6.id}/apply`, { proposedRate: 50 }, bob.token);
  await req("POST", `/jobs/${r6.id}/apply`, { proposedRate: 47 }, dana.token);
  const r7 = jobOf(await req("POST", "/jobs", jobBody("Intake draft", { branchId: b1.id, asDraft: true }), A.intake.token));
  // R8: open Participant request for the Opportunity board
  const r8 = jobOf(await req("POST", "/jobs", jobBody("Morning routine support"), P.token));

  const email = (t: string) => `${t}${SUF}@perm.test`;
  const out = {
    suffix: SUF, password: PASSWORD,
    accounts: Object.fromEntries(["claire", "bob", "dana", "part", "org", "adm", "bm1", "bm2", "intake", "wf", "ro", "mw1"].map((t) => [t, email(t)])),
    jobs: { r1: r1.id, r2: r2.id, r3: r3.id, r4: r4.id, r5: r5.id, r6: r6.id, r7: r7.id, r8: r8.id },
    branches: { b1: b1.id, b2: b2.id },
  };
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out.jobs));
  await prisma.$disconnect();
})().catch(async (e) => { console.error("CRASH", e); await prisma.$disconnect(); process.exit(1); });
