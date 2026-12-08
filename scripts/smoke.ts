/* eslint-disable no-console */
// Shiftify API smoke suite — hits a RUNNING server (dev/test DB only!).
//
//   npm run smoke                      # all sections
//   npm run smoke -- --only=jobs,auth  # selected sections
//   SMOKE_BASE_URL=http://host:5000 npm run smoke
//
// Sections: health, auth, roles, profile, dashboard, jobs, counters,
//           notifications, subscriptions, listings, gates
//
// Creates throwaway users (…@smoke.test) and jobs titled "[SMOKE] …".
// Never point this at production.

const BASE = process.env.SMOKE_BASE_URL ?? "http://localhost:5000";
const ONLY = (process.argv.find((a) => a.startsWith("--only="))?.split("=")[1] ?? "")
  .split(",").map((s) => s.trim()).filter(Boolean);

const SUF = String(Math.floor(100000 + Math.random() * 900000));
const PASSWORD = "Passw0rd!23";

let passCount = 0;
let failCount = 0;

function report(ok: boolean, name: string, extra = ""): boolean {
  if (ok) { passCount++; console.log(`PASS | ${name}`); }
  else    { failCount++; console.log(`FAIL | ${name} | ${extra}`); }
  return ok;
}

interface Res { status: number; body: any }

async function req(method: string, path: string, body?: unknown, token?: string): Promise<Res> {
  try {
    const r = await fetch(BASE + path, {
      signal: AbortSignal.timeout(20000), // a stalled request fails fast instead of hanging the run
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    return { status: r.status, body: parsed };
  } catch (err) {
    return { status: 0, body: { error: String(err) } };
  }
}

const data = (r: Res) => r.body?.data ?? r.body;
const errCode = (r: Res) => r.body?.error?.code;

// ─── Actors ───────────────────────────────────────────────────────────────────

// Test-setup only: links a worker to a Provider and reads or moves booking state. The checks themselves go through HTTP.
import { prisma } from "../src/lib/prisma";
import { remindUnassignedProviderBookings } from "../src/modules/jobs/job.service";

interface Actor { token: string; id?: string; email: string; phone: string; devCode?: string }
const actors: Record<string, Actor> = {};

async function register(role: string, tag: string): Promise<Actor | null> {
  const email = `${tag}${SUF}@smoke.test`;
  const phone = `+6140${Math.floor(1000000 + Math.random() * 8999999)}`;
  const r = await req("POST", "/auth/register", { email, phone, password: PASSWORD, name: `Smoke ${tag}`, role });
  if (!report(r.status === 201, `register ${tag} (${role})`, JSON.stringify(r.body).slice(0, 200))) return null;
  const d = data(r);
  return {
    token: d.accessToken ?? d.tokens?.accessToken,
    id: d.user?.id,
    email, phone,
    devCode: String(d._dev_code ?? d._dev?.code ?? ""),
  };
}

async function verifyPhone(a: Actor, tag: string): Promise<void> {
  const r = await req("POST", "/auth/verify/confirm", { channel: "phone", code: a.devCode }, a.token);
  report(r.status === 200, `verify phone ${tag}`, JSON.stringify(r.body).slice(0, 150));
}

async function activate(a: Actor, tag: string, planKey?: string, role?: string): Promise<void> {
  let planId: string | undefined;
  if (planKey && role) {
    const r = await req("GET", `/subscriptions/plans?role=${role}`, undefined, a.token);
    const plans = Array.isArray(data(r)) ? data(r) : data(r).plans ?? [];
    planId = plans.find((p: any) => p.key === planKey)?.id;
  }
  const r = await req("POST", "/subscriptions/activate", planId ? { planId } : {}, a.token);
  report(r.status === 200, `activate ${tag}${planKey ? ` (${planKey})` : ""}`, JSON.stringify(r.body).slice(0, 150));
}

async function workerProfile(a: Actor, tag: string): Promise<void> {
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  const r = await req("POST", "/users/me/profile/worker",
    { rightToWork: "CITIZEN", servicesOffered: ["PERSONAL_CARE"], experienceLevel: "EXPERIENCED", suburb: "Parramatta", serviceAreas: ["Parramatta"] }, a.token);
  report(r.status === 200, `worker profile ${tag}`, JSON.stringify(r.body).slice(0, 150));
}

// Mirrors Backend/src/middleware/marketplace.middleware.ts REQUIRED_DOCS_BY_ROLE.
// The doc-submission gate blocks canApply/canPost until these exist, so any
// actor exercising apply/post must submit them first — otherwise every job
// application in this suite fails on missing docs before it ever reaches the
// gate the test actually means to check (subscription, limits, etc).
const REQUIRED_DOCS: Record<string, string[]> = {
  SUPPORT_WORKER: [
    "POLICE_CHECK", "NDIS_SCREENING", "FIRST_AID", "CPR", "MANUAL_HANDLING",
    "DRIVERS_LICENCE", "PUBLIC_LIABILITY_INSURANCE", "PERSONAL_ACCIDENT_INSURANCE",
    "QUALIFICATION_CERTIFICATE",
  ],
  COORDINATOR: [
    "POLICE_CHECK", "PROFESSIONAL_INDEMNITY", "PUBLIC_LIABILITY_INSURANCE",
    "QUALIFICATION_CERTIFICATE",
  ],
  PROVIDER: ["PUBLIC_LIABILITY_INSURANCE", "PROFESSIONAL_INDEMNITY", "NDIS_AUDIT"],
  PLAN_MANAGER: [
    "ABN_CONFIRMATION", "NDIS_REGISTRATION_PROOF", "BUSINESS_REP_PROOF",
    "BUSINESS_ADDRESS_EVIDENCE", "CONTACT_IDENTITY_EVIDENCE", "BANK_FINANCE_EVIDENCE",
  ],
};

async function submitRequiredDocs(a: Actor, role: string, tag: string): Promise<void> {
  const docTypes = REQUIRED_DOCS[role];
  if (!docTypes) return;
  let allOk = true;
  for (const docType of docTypes) {
    const form = new FormData();
    form.append("docType", docType);
    form.append("file", new Blob([`smoke test document — ${docType}`], { type: "application/pdf" }), `${docType}.pdf`);
    const r = await fetch(BASE + "/users/me/documents", {
      method: "POST",
      headers: { Authorization: `Bearer ${a.token}` },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (r.status !== 201) allOk = false;
  }
  report(allOk, `submit required docs (${tag})`, `types=${docTypes.length}`);
}

async function ensureParticipant(): Promise<Actor> {
  if (actors.participant) return actors.participant;
  const a = (await register("PARTICIPANT", "part"))!;
  await verifyPhone(a, "participant");
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  await activate(a, "participant");
  actors.participant = a;
  return a;
}

async function ensureWorker(): Promise<Actor> {
  if (actors.worker) return actors.worker;
  const a = (await register("SUPPORT_WORKER", "work"))!;
  await verifyPhone(a, "worker");
  await workerProfile(a, "worker");
  await submitRequiredDocs(a, "SUPPORT_WORKER", "worker");
  await activate(a, "worker", "WORKER_BASIC", "SUPPORT_WORKER");
  actors.worker = a;
  return a;
}

async function makeWorker(tag: string): Promise<Actor> {
  const a = (await register("SUPPORT_WORKER", tag))!;
  await verifyPhone(a, tag);
  await workerProfile(a, tag);
  await submitRequiredDocs(a, "SUPPORT_WORKER", tag);
  await activate(a, tag, "WORKER_BASIC", "SUPPORT_WORKER");
  return a;
}

// A random ABN that passes the ABN checksum. Each Provider needs its own (ABNs are unique).
function validAbn(): string {
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  for (;;) {
    const d = Array.from({ length: 11 }, () => Math.floor(Math.random() * 10));
    d[0] = 1 + Math.floor(Math.random() * 9);
    const sum = d.reduce((s, v, i) => s + (i === 0 ? v - 1 : v) * w[i], 0);
    if (sum % 89 === 0) return d.join("");
  }
}

// Provider with a self-declared NDIS registration (Part B). Supports and expiry drive the NDIA rule.
async function makeProvider(tag: string, supports: string[], expiry: string | null = null, ndis = true): Promise<Actor> {
  const a = (await register("PROVIDER", tag))!;
  await verifyPhone(a, tag);
  await req("PATCH", "/users/me", { defaultSuburb: "Parramatta", defaultState: "NSW" }, a.token);
  const r = await req("POST", "/users/me/profile/provider", {
    businessName: `Smoke ${tag}`, abn: validAbn(), ndisRegistered: ndis,
    ndisProviderNumber: ndis ? "4-SMOKE01" : undefined, coreServices: ["PERSONAL_CARE"],
    registeredSupports: supports, registrationExpiryDate: expiry, registrationDeclaration: true,
  }, a.token);
  report(r.status === 200, `provider profile ${tag}`, JSON.stringify(r.body).slice(0, 150));
  await submitRequiredDocs(a, "PROVIDER", tag);
  await activate(a, tag, "PROVIDER_FREE", "PROVIDER");
  return a;
}

function jobBody(title: string) {
  // Routine: 72-96h ahead, at 00:00 UTC (10-11am Sydney) so the 1h shift never crosses a Sydney
  // midnight. A clock-relative start failed the same-day proposed-hours rule when CI ran late evening Sydney time.
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 4));
  const end = new Date(start.getTime() + 3600 * 1000);
  return {
    title: `[SMOKE] ${title}`, description: "Automated smoke test job — safe to delete.",
    category: "PERSONAL_CARE", urgency: "ROUTINE",
    suburb: "Parramatta", state: "NSW", postcode: "2150",
    scheduledStartAt: start.toISOString(), scheduledEndAt: end.toISOString(),
    totalHours: 1, budgetType: "FIXED_HOURLY", budgetPerHour: 55.5,
    visibilityTarget: "ALL", asDraft: false,
  };
}

// ─── Sections ────────────────────────────────────────────────────────────────

const sections: Record<string, () => Promise<void>> = {

  async health() {
    const r = await req("GET", "/health");
    report(r.status === 200 && r.body?.status === "ok", "health endpoint", JSON.stringify(r.body).slice(0, 100));
  },

  async auth() {
    const a = await register("PARTICIPANT", "auth");
    if (!a) return;
    await verifyPhone(a, "auth-user");

    // login (handles both direct-token and OTP flows)
    let r = await req("POST", "/auth/login", { identifier: a.email, password: PASSWORD });
    let d = data(r);
    if (d.pendingToken) {
      const code = String(d._dev_code ?? d._dev?.code ?? "");
      r = await req("POST", "/auth/login/verify", { pendingToken: d.pendingToken, code });
      d = data(r);
    }
    const loginTok: string | undefined = d.accessToken ?? d.tokens?.accessToken;
    report(!!loginTok, "login returns access token", JSON.stringify(r.body).slice(0, 200));

    if (loginTok) {
      r = await req("GET", "/users/me", undefined, loginTok);
      report(r.status === 200 && !!data(r).user, "GET /users/me after login", JSON.stringify(r.body).slice(0, 150));
    }

    r = await req("POST", "/auth/password/forgot", { identifier: a.email });
    report(r.status === 200, "forgot password (no-enum)", JSON.stringify(r.body).slice(0, 120));

    r = await req("GET", `/auth/check-username?username=smoke_${SUF}`);
    report(r.status === 200, "check-username", JSON.stringify(r.body).slice(0, 120));

    actors.authUser = a;
  },

  async roles() {
    const a = actors.authUser ?? (await register("PARTICIPANT", "role"))!;
    // One login holds one role: a second role needs a separate sign-up.
    let r = await req("POST", "/auth/roles", { role: "SUPPORT_WORKER" }, a.token);
    report(r.status === 403 && errCode(r) === "FORBIDDEN", "second role on one login is blocked", `status=${r.status} code=${errCode(r)}`);

    r = await req("POST", "/auth/switch-role", { role: "SUPPORT_WORKER" }, a.token);
    report(r.status === 403 && errCode(r) === "FORBIDDEN", "switch to a role the login does not hold is blocked", `status=${r.status} code=${errCode(r)}`);
  },

  async profile() {
    const w = await ensureWorker();
    let r = await req("POST", "/users/me/profile/worker", { bio: "Updated by smoke suite", hourlyRate: 52 }, w.token);
    report(r.status === 200, "profile update (worker bio/rate)", JSON.stringify(r.body).slice(0, 150));

    r = await req("GET", "/users/me/profile/worker", undefined, w.token);
    const prof = data(r).profile ?? data(r);
    report(r.status === 200 && prof?.bio === "Updated by smoke suite", "profile GET reflects update", JSON.stringify(prof).slice(0, 150));

    r = await req("GET", "/users/me/profile/progress", undefined, w.token);
    report(r.status === 200, "profile progress endpoint", JSON.stringify(r.body).slice(0, 120));

    r = await req("PATCH", "/users/me", { name: "Smoke Worker Renamed" }, w.token);
    report(r.status === 200, "PATCH /users/me (name)", JSON.stringify(r.body).slice(0, 120));
  },

  async dashboard() {
    const p = await ensureParticipant();
    const w = await ensureWorker();
    for (const [tag, a] of [["participant", p], ["worker", w]] as const) {
      const r = await req("GET", "/dashboard/summary", undefined, a.token);
      const s = data(r).summary ?? data(r);
      report(r.status === 200 && !!s.role && !!s.stats, `dashboard summary (${tag})`, `role=${s.role} keys=${Object.keys(s).length}`);
    }
  },

  async jobs() {
    const p = await ensureParticipant();
    const w = await ensureWorker();

    let r = await req("POST", "/jobs", jobBody("Lifecycle"), p.token);
    if (!report(r.status === 201, "post job", JSON.stringify(r.body).slice(0, 200))) return;
    const jid = (data(r).job ?? data(r)).id;

    r = await req("GET", `/jobs/${jid}`, undefined, p.token);
    const jd = data(r).job ?? data(r);
    report(String(jd.budgetPerHour).startsWith("55.5"), "budget persisted", `budgetPerHour=${jd.budgetPerHour}`);

    r = await req("GET", "/jobs?suburb=Parramatta&limit=50&sortBy=newest", undefined, w.token);
    const found = (data(r).jobs ?? []).some((x: any) => x.id === jid);
    report(r.status === 200 && found, "job visible on load board", `found=${found}`);

    r = await req("POST", `/jobs/${jid}/apply`,
      { note: "smoke", availabilityType: "YES_EXACT", rateResponse: "ACCEPT", introduction: "Smoke suite application.", applicationData: { connectAcknowledgement: true, documentsConfirmed: true } }, w.token);
    report(r.status === 201 || r.status === 200, "worker applies (structured)", JSON.stringify(r.body).slice(0, 200));

    r = await req("GET", `/jobs/${jid}`, undefined, p.token);
    const apps = (data(r).job ?? data(r)).applications ?? [];
    const appId = apps[0]?.id;
    report(!!appId && apps[0]?.rateResponse === "ACCEPT", "application embedded + structured", JSON.stringify(apps).slice(0, 150));
    if (!appId) return;

    for (const [name, method, path, tok, want] of [
      ["shortlist", "PATCH", `/jobs/${jid}/applications/${appId}/shortlist`, p.token, 200],
      ["select → ASSIGNED", "PATCH", `/jobs/${jid}/applications/${appId}/select`, p.token, 200],
      ["confirm assignment", "PATCH", `/jobs/${jid}/confirm-assignment`, w.token, 200],
      ["start", "PATCH", `/jobs/${jid}/start`, w.token, 200],
      ["complete", "PATCH", `/jobs/${jid}/complete`, w.token, 200],
      ["confirm", "PATCH", `/jobs/${jid}/confirm`, p.token, 200],
    ] as const) {
      const rr = await req(method, path, {}, tok);
      report(rr.status === want, name, JSON.stringify(rr.body).slice(0, 200));
    }

    r = await req("GET", `/jobs/${jid}`, undefined, p.token);
    const st = (data(r).job ?? data(r)).status;
    report(st === "CONFIRMED", "final status CONFIRMED", `status=${st}`);

    // messages on a fresh open job
    r = await req("POST", "/jobs", jobBody("Messages"), p.token);
    const mjid = (data(r).job ?? data(r)).id;
    await req("POST", `/jobs/${mjid}/apply`, { note: "msg test", applicationData: { connectAcknowledgement: true } }, w.token);
    r = await req("POST", `/jobs/${mjid}/messages`, { body: "Hello from smoke suite" }, w.token);
    report(r.status === 201 || r.status === 200, "send job message", JSON.stringify(r.body).slice(0, 150));
    r = await req("GET", `/jobs/${mjid}/messages`, undefined, p.token);
    report(r.status === 200, "list job messages", JSON.stringify(r.body).slice(0, 120));
    (actors as any)._msgJobId = mjid;
  },

  async counters() {
    // Self-sufficient: baseline → own confirm flow → assert increments.
    const w = await ensureWorker();
    let r = await req("GET", "/users/me/profile/worker", undefined, w.token);
    let prof = data(r).profile ?? data(r);
    const baseCompleted = prof?.totalCompleted ?? 0;

    // #66: run a full mini lifecycle and confirm it
    const p0 = await ensureParticipant();
    r = await req("POST", "/jobs", jobBody("CounterConfirm"), p0.token);
    const cjid = (data(r).job ?? data(r)).id;
    await req("POST", `/jobs/${cjid}/apply`, { note: "counter test", applicationData: { connectAcknowledgement: true } }, w.token);
    r = await req("GET", `/jobs/${cjid}`, undefined, p0.token);
    const capp = ((data(r).job ?? data(r)).applications ?? [])[0]?.id;
    await req("PATCH", `/jobs/${cjid}/applications/${capp}/select`, {}, p0.token);
    await req("PATCH", `/jobs/${cjid}/confirm-assignment`, {}, w.token);
    await req("PATCH", `/jobs/${cjid}/start`, {}, w.token);
    await req("PATCH", `/jobs/${cjid}/complete`, {}, w.token);
    await req("PATCH", `/jobs/${cjid}/confirm`, {}, p0.token);

    r = await req("GET", "/users/me/profile/worker", undefined, w.token);
    prof = data(r).profile ?? data(r);
    report((prof?.totalCompleted ?? 0) === baseCompleted + 1, "#66 totalCompleted incremented on confirm", `before=${baseCompleted} after=${prof?.totalCompleted}`);

    // #65: participant cancels an ASSIGNED job → totalCancelledByClient++
    const p = await ensureParticipant();
    r = await req("POST", "/jobs", jobBody("CancelAttribution"), p.token);
    const jid = (data(r).job ?? data(r)).id;
    await req("POST", `/jobs/${jid}/apply`, { note: "cancel test", applicationData: { connectAcknowledgement: true } }, w.token);
    r = await req("GET", `/jobs/${jid}`, undefined, p.token);
    const appId = ((data(r).job ?? data(r)).applications ?? [])[0]?.id;
    await req("PATCH", `/jobs/${jid}/applications/${appId}/select`, {}, p.token);
    r = await req("PATCH", `/jobs/${jid}/cancel`, { reason: "smoke cancel attribution" }, p.token);
    report(r.status === 200, "cancel ASSIGNED job", JSON.stringify(r.body).slice(0, 150));

    r = await req("GET", `/jobs/${jid}`, undefined, p.token);
    const jd = data(r).job ?? data(r);
    report(jd.cancelledByRole === "PARTICIPANT", "#65 cancelledByRole recorded", `cancelledByRole=${jd.cancelledByRole}`);

    r = await req("GET", "/users/me/profile/worker", undefined, w.token);
    prof = data(r).profile ?? data(r);
    report((prof?.totalCancelledByClient ?? 0) >= 1, "#65 totalCancelledByClient incremented", `totalCancelledByClient=${prof?.totalCancelledByClient}`);
  },

  async notifications() {
    const w = await ensureWorker();
    let r = await req("GET", "/notifications", undefined, w.token);
    const list = data(r).notifications ?? (Array.isArray(data(r)) ? data(r) : []);
    report(r.status === 200, "list notifications", `count=${list.length}`);

    if (list.length) {
      r = await req("PATCH", `/notifications/${list[0].id}/read`, {}, w.token);
      report(r.status === 200, "mark one read", JSON.stringify(r.body).slice(0, 120));
    }
    r = await req("PATCH", "/notifications/read-all", {}, w.token);
    report(r.status === 200, "mark all read", JSON.stringify(r.body).slice(0, 120));
  },

  async subscriptions() {
    const r = await req("GET", "/subscriptions/plans");
    const plans = Array.isArray(data(r)) ? data(r) : data(r).plans ?? [];
    report(r.status === 200 && plans.length >= 10, "plan catalogue seeded", `count=${plans.length}`);

    const w = await ensureWorker();
    const me = await req("GET", "/subscriptions/me", undefined, w.token);
    report(me.status === 200, "GET /subscriptions/me", JSON.stringify(me.body).slice(0, 150));

    // #68 — PM must verify phone BEFORE activation
    const pm = await register("PLAN_MANAGER", "pm");
    if (pm) {
      const plansR = await req("GET", "/subscriptions/plans?role=PLAN_MANAGER", undefined, pm.token);
      const pl = (Array.isArray(data(plansR)) ? data(plansR) : data(plansR).plans ?? []);
      const basic = pl.find((x: any) => x.key === "PLAN_MANAGER_BASIC");
      let rr = await req("POST", "/subscriptions/activate", { planId: basic?.id }, pm.token);
      report(rr.status === 400, "#68 PM activation blocked without phone verify", `status=${rr.status} ${JSON.stringify(rr.body).slice(0, 120)}`);
      await verifyPhone(pm, "pm");
      rr = await req("POST", "/subscriptions/activate", { planId: basic?.id }, pm.token);
      report(rr.status === 200, "#68 PM activation OK after phone verify", JSON.stringify(rr.body).slice(0, 120));
    }
  },

  async listings() {
    const pr = await register("PROVIDER", "prov");
    if (!pr) return;
    await verifyPhone(pr, "provider");
    await activate(pr, "provider", "PROVIDER_ORG_STARTER", "PROVIDER");

    let r = await req("POST", "/provider/listings",
      { listingCategory: "SERVICE", listingType: "IMMEDIATE_INTAKE", title: "[SMOKE] Service Listing", serviceCategory: "Personal Care", description: "Smoke test listing — safe to delete.", suburb: "Parramatta", serviceMode: "IN_PERSON", fundingTypes: ["Plan-managed"], acknowledgement: true }, pr.token);
    report(r.status === 201, "create SERVICE listing", JSON.stringify(r.body).slice(0, 200));

    r = await req("POST", "/provider/listings",
      { listingCategory: "HOUSING", vacancyCategory: "SIL", title: "[SMOKE] SIL Vacancy", description: "Smoke test vacancy — safe to delete.", suburb: "Liverpool", vacancyCount: 2, urgency: "AVAILABLE_NOW", acknowledgement: true }, pr.token);
    report(r.status === 201, "create HOUSING listing", JSON.stringify(r.body).slice(0, 200));

    r = await req("GET", "/provider/listings", undefined, pr.token);
    report(r.status === 200 && (data(r).listings ?? []).length >= 2, "list own listings", `count=${(data(r).listings ?? []).length}`);
  },

  async gates() {
    const p = await ensureParticipant();
    const g = await register("SUPPORT_WORKER", "gate");
    if (!g) return;
    await workerProfile(g, "gate-worker"); // profiled + docs submitted, but NOT subscribed
    await submitRequiredDocs(g, "SUPPORT_WORKER", "gate-worker");

    const r = await req("POST", "/jobs", jobBody("GateTest"), p.token);
    const jid = (data(r).job ?? data(r)).id;
    const rr = await req("POST", `/jobs/${jid}/apply`, { note: "gate", applicationData: { connectAcknowledgement: true } }, g.token);
    report(rr.status === 403 && errCode(rr) === "SUBSCRIPTION_REQUIRED",
      "unsubscribed worker blocked (SUBSCRIPTION_REQUIRED)", `status=${rr.status} code=${errCode(rr)}`);
  },

  // Booking flow v3 case 12: the RESPONSES_USE_FREE_ACTIONS switch. Run once against a normal server (switch on)
  // and once against a server started with RESPONSES_USE_FREE_ACTIONS=false, passing SMOKE_FREE_ACTIONS_OFF=1.
  async freeactions() {
    const off = process.env.SMOKE_FREE_ACTIONS_OFF === "1";
    const p = await ensureParticipant();
    const prov = await makeProvider("free", ["PERSONAL_CARE"]);
    if (!prov.id) return;
    // Test setup: use up the 10 introductory actions directly.
    await prisma.providerProfile.update({ where: { userId: prov.id }, data: { introductoryActionsUsed: 10 } });
    const jr = await req("POST", "/jobs", jobBody("Free actions switch"), p.token);
    const jid = (data(jr).job ?? data(jr)).id as string;
    const ar = await req("POST", `/jobs/${jid}/apply`, {}, prov.token);
    const used = (await prisma.providerProfile.findUnique({ where: { userId: prov.id }, select: { introductoryActionsUsed: true } }))?.introductoryActionsUsed;
    if (off) {
      report(ar.status === 201, "case 12 switch off: free-tier Provider past the limit can respond", `status=${ar.status} ${JSON.stringify(ar.body).slice(0, 140)}`);
      report(used === 10, "case 12 switch off: no introductory action deducted", `used=${used}`);
    } else {
      report(ar.status === 403 && errCode(ar) === "SUBSCRIPTION_LIMIT", "case 12 switch on: free-tier Provider past the limit is blocked", `status=${ar.status} code=${errCode(ar)}`);
    }
  },

  // Booking flow v3 cases reachable without a Provider account. Not covered here (need a Provider profile,
  // a timed job or the cron): NDIA rule (3), Provider accept with no worker (6), assign and swap (7),
  // reminder cron (8), concern (10), dual-role path (13). Case 12 is the freeactions section.
  async booking() {
    const p = await ensureParticipant();
    const w = await ensureWorker();
    const w2 = await makeWorker("work2");

    // Case 1: empty-body respond on the posted terms.
    const jbody = jobBody("Booking responses");
    const jr = await req("POST", "/jobs", jbody, p.token);
    const jid = (data(jr).job ?? data(jr)).id as string;
    const ar = await req("POST", `/jobs/${jid}/apply`, {}, w.token);
    const app1 = data(ar).application ?? data(ar);
    report(ar.status === 201 && app1?.applicationData?.responseType === "POSTED_TERMS",
      "empty-body respond uses posted terms (SW)", `status=${ar.status} body=${JSON.stringify(ar.body).slice(0, 160)}`);

    // Case 2: details with shorter hours -> PARTIAL for a Support Worker.
    const start = Date.parse(jbody.scheduledStartAt);
    const end = Date.parse(jbody.scheduledEndAt);
    const pr = await req("POST", `/jobs/${jid}/apply`, {
      note: "Can do the core hours", proposedRate: 52,
      proposedStartAt: new Date(start + 10 * 60000).toISOString(), proposedEndAt: new Date(end - 10 * 60000).toISOString(),
    }, w2.token);
    const app2 = data(pr).application ?? data(pr);
    report(pr.status === 201 && app2?.applicationData?.availability === "PARTIAL" && app2?.applicationData?.responseType === "WITH_DETAILS",
      "SW details with shorter hours is PARTIAL", `status=${pr.status} body=${JSON.stringify(pr.body).slice(0, 160)}`);

    // Case 9: message privacy. A message to worker 1's pair is not visible to worker 2.
    const secret = `pair-only-${SUF}`;
    const msg = await req("POST", `/jobs/${jid}/messages`, { body: secret, counterpartUserId: w.id }, p.token);
    report(msg.status === 201, "poster messages one responder's pair", `status=${msg.status} ${JSON.stringify(msg.body).slice(0, 160)}`);
    const w2Msgs = await req("GET", `/jobs/${jid}/messages`, undefined, w2.token);
    const w2List: any[] = data(w2Msgs).messages ?? data(w2Msgs) ?? [];
    report(!JSON.stringify(w2List).includes(secret), "applicant B can't read applicant A's thread", `status=${w2Msgs.status}`);

    // Case 11: paged, counted response list.
    const list = await req("GET", `/jobs/${jid}/applications?page=1&pageSize=1`, undefined, p.token);
    const d = data(list);
    report(list.status === 200 && d.total === 2 && (d.applications ?? []).length === 1 && d.pageSize === 1,
      "response list paginates with total", `status=${list.status} total=${d.total}`);

    // Cases 4 and 5 on a second job: offer carries final terms, accept copies them, undo returns to OPEN.
    const jr2 = await req("POST", "/jobs", jobBody("Booking offer terms"), p.token);
    const jid2 = (data(jr2).job ?? data(jr2)).id as string;
    const a2 = await req("POST", `/jobs/${jid2}/apply`, {}, w.token);
    const appId2 = (data(a2).application ?? data(a2)).id as string;
    const sendOffer = await req("PATCH", `/jobs/${jid2}/applications/${appId2}/select`,
      { offerRate: 60, offerStartAt: new Date(start).toISOString(), offerEndAt: new Date(start + 2 * 3600000).toISOString() }, p.token);
    report(sendOffer.status === 200 && (data(sendOffer).job ?? data(sendOffer)).status === "OFFERED",
      "send offer sets OFFERED with final terms", `status=${sendOffer.status} ${JSON.stringify(sendOffer.body).slice(0, 160)}`);

    const undo = await req("PATCH", `/jobs/${jid2}/undo-offer`, { appId: appId2 }, p.token);
    const afterUndo = await req("GET", `/jobs/${jid2}`, undefined, p.token);
    report(undo.status === 200 && (data(afterUndo).job ?? data(afterUndo)).status === "OPEN",
      "undo offer returns request to OPEN", `undo=${undo.status} after=${(data(afterUndo).job ?? data(afterUndo)).status}`);

    await req("PATCH", `/jobs/${jid2}/applications/${appId2}/select`,
      { offerRate: 60, offerStartAt: new Date(start).toISOString(), offerEndAt: new Date(start + 2 * 3600000).toISOString() }, p.token);
    const accept = await req("PATCH", `/jobs/${jid2}/confirm-assignment`, {}, w.token);
    const after = await req("GET", `/jobs/${jid2}`, undefined, p.token);
    const booked = data(after).job ?? data(after);
    report(accept.status === 200 && booked.status === "ASSIGNED" && Number(booked.totalHours) === 2 && Number(booked.budgetPerHour) === 60,
      "accept copies offer hours and rate to the booking", `status=${accept.status} booking=${booked?.status} hours=${booked?.totalHours} rate=${booked?.budgetPerHour}`);

    // Case 3: NDIA-managed rule. Providers need a matching, unexpired self-declared registration; Support Workers are never blocked.
    const jn = await req("POST", "/jobs", { ...jobBody("NDIA rule"), category: "COMMUNITY_ACCESS", fundingType: "NDIA_MANAGED" }, p.token);
    const jnid = (data(jn).job ?? data(jn)).id as string;
    const notReg = await makeProvider("provnotreg", [], null, false);
    const wrong = await makeProvider("provwrong", ["PERSONAL_CARE"]);
    const expired = await makeProvider("provexp", ["COMMUNITY_ACCESS"], "2020-01-01");
    const ok = await makeProvider("provok", ["COMMUNITY_ACCESS"]);
    const blocked = (r: Res) => r.status === 403 && JSON.stringify(r.body).includes("NOT_ELIGIBLE");
    const rNot = await req("POST", `/jobs/${jnid}/apply`, {}, notReg.token);
    const rWrong = await req("POST", `/jobs/${jnid}/apply`, {}, wrong.token);
    const rExp = await req("POST", `/jobs/${jnid}/apply`, {}, expired.token);
    report(blocked(rNot) && blocked(rWrong) && blocked(rExp), "NDIA rule blocks unregistered, wrong-support and expired Providers at respond",
      `not=${rNot.status} wrong=${rWrong.status} expired=${rExp.status}`);
    const rOk = await req("POST", `/jobs/${jnid}/apply`, {}, ok.token);
    report(rOk.status === 201, "matching self-declared Provider can respond", `status=${rOk.status} ${JSON.stringify(rOk.body).slice(0, 160)}`);
    const rSw = await req("POST", `/jobs/${jnid}/apply`, {}, w.token);
    report(rSw.status === 201, "Support Worker is not blocked by the NDIA rule", `status=${rSw.status} ${JSON.stringify(rSw.body).slice(0, 160)}`);

    // Provider path: a Provider accepts with no worker (case 6), then a worker is assigned and swapped (case 7).
    const pbody = jobBody("Provider path");
    const pj = data(await req("POST", "/jobs", pbody, p.token));
    const pjId = (pj.job ?? pj).id as string;
    const pStart = pbody.scheduledStartAt;
    const pEnd = pbody.scheduledEndAt;
    const prov = await makeProvider("provflow", ["PERSONAL_CARE"]);
    const pApp = data(await req("POST", `/jobs/${pjId}/apply`, {}, prov.token));
    const pAppId = (pApp.application ?? pApp).id as string;
    const pSel = await req("PATCH", `/jobs/${pjId}/applications/${pAppId}/select`,
      { offerRate: 58, offerStartAt: pStart, offerEndAt: pEnd }, p.token);
    const pAccept = await req("PATCH", `/jobs/${pjId}/confirm-assignment`, {}, prov.token);
    const pGet = await req("GET", `/jobs/${pjId}`, undefined, prov.token);
    const pBooked = data(pGet).job ?? data(pGet);
    report(pSel.status === 200 && pAccept.status === 200 && pBooked.status === "ASSIGNED" && !!pBooked.workerConfirmedAt && pBooked.assignedWorkerUserId == null,
      "Provider accepts with no worker: confirmed, worker to be assigned",
      `select=${pSel.status} accept=${pAccept.status} status=${pBooked.status} worker=${pBooked.assignedWorkerUserId}`);

    const w3 = (await makeWorker("provw3"))!;
    const w4 = (await makeWorker("provw4"))!;
    // Managed team members: link to the Provider directly (team onboarding is outside this suite).
    await prisma.user.update({ where: { id: w3.id! }, data: { parentUserId: prov.id! } });
    await prisma.user.update({ where: { id: w4.id! }, data: { parentUserId: prov.id! } });
    const assign1 = await req("PATCH", `/jobs/${pjId}/assign-worker`, { workerUserId: w3.id }, prov.token);
    const afterAssign = data(await req("GET", `/jobs/${pjId}`, undefined, prov.token));
    report(assign1.status === 200 && (afterAssign.job ?? afterAssign).assignedWorkerUserId === w3.id,
      "Provider assigns a worker after confirmation", `status=${assign1.status} ${JSON.stringify(assign1.body).slice(0, 160)}`);

    // Clash: w3 is already on pjob at the same hours, so a second confirmed booking can't take w3.
    const qj = data(await req("POST", "/jobs", { ...jobBody("Clash check"), scheduledStartAt: pStart, scheduledEndAt: pEnd }, p.token));
    const qjId = (qj.job ?? qj).id as string;
    const qApp = data(await req("POST", `/jobs/${qjId}/apply`, {}, prov.token));
    await req("PATCH", `/jobs/${qjId}/applications/${(qApp.application ?? qApp).id}/select`, { offerRate: 58, offerStartAt: pStart, offerEndAt: pEnd }, p.token);
    await req("PATCH", `/jobs/${qjId}/confirm-assignment`, {}, prov.token);
    const clash = await req("PATCH", `/jobs/${qjId}/assign-worker`, { workerUserId: w3.id }, prov.token);
    report(clash.status >= 400, "assigning a worker with an overlapping booking is rejected", `status=${clash.status} ${JSON.stringify(clash.body).slice(0, 160)}`);

    // Swap before the shift: w3 out, w4 in. Notifications are push-only, so they are not checked here.
    const swap = await req("PATCH", `/jobs/${pjId}/assign-worker`, { workerUserId: w4.id }, prov.token);
    const afterSwap = data(await req("GET", `/jobs/${pjId}`, undefined, prov.token));
    report(swap.status === 200 && (afterSwap.job ?? afterSwap).assignedWorkerUserId === w4.id && (afterSwap.job ?? afterSwap).status === "ASSIGNED",
      "swap keeps the booking confirmed and moves the worker", `status=${swap.status} ${JSON.stringify(swap.body).slice(0, 160)}`);

    // Case 8: reminder cron. Routine band: Provider reminded 24h after confirmation; poster alerted 24h before start.
    const rj = data(await req("POST", "/jobs", jobBody("Reminder check"), p.token));
    const rjId = (rj.job ?? rj).id as string;
    const rApp = data(await req("POST", `/jobs/${rjId}/apply`, {}, prov.token));
    await req("PATCH", `/jobs/${rjId}/applications/${(rApp.application ?? rApp).id}/select`,
      { offerRate: 58, offerStartAt: pStart, offerEndAt: pEnd }, p.token);
    const rAccept = await req("PATCH", `/jobs/${rjId}/confirm-assignment`, {}, prov.token);
    const rRow = await prisma.supportRequest.findUnique({ where: { id: rjId }, select: { workerConfirmedAt: true, scheduledStartAt: true } });
    const sentKeys = async () => {
      const a = await prisma.jobApplication.findUnique({ where: { jobId_applicantUserId: { jobId: rjId, applicantUserId: prov.id! } }, select: { applicationData: true } });
      return ((a?.applicationData as { unassignedReminders?: { sentKeys?: string[] } } | null)?.unassignedReminders?.sentKeys ?? []) as string[];
    };
    if (rAccept.status === 200 && rRow?.workerConfirmedAt) {
      const confirmedMs = rRow.workerConfirmedAt.getTime();
      const startMs = rRow.scheduledStartAt.getTime();
      await remindUnassignedProviderBookings(new Date(confirmedMs + 25 * 3600000));
      const first = await sentKeys();
      await remindUnassignedProviderBookings(new Date(confirmedMs + 25 * 3600000));
      const second = await sentKeys();
      report(first.includes("p-after-1440") && second.length === first.length,
        "Provider gets the 24h-after-confirmation reminder once", `keys=${first.join(",")}`);
      await remindUnassignedProviderBookings(new Date(startMs - 23 * 3600000));
      const third = await sentKeys();
      await remindUnassignedProviderBookings(new Date(startMs - 23 * 3600000));
      const fourth = await sentKeys();
      report(third.includes("poster-1440") && third.includes("p-before-1440") && fourth.length === third.length,
        "poster alert and 24h-before reminder fire once", `keys=${third.join(",")}`);
    } else {
      report(false, "reminder check booking confirmed", `accept=${rAccept.status}`);
    }

    // Case 10: concern on a confirmed Provider booking reaches the Provider's pair thread.
    const concern = await req("POST", `/jobs/${pjId}/concerns`, { category: "SAFETY", message: `Smoke concern ${SUF}` }, p.token);
    const pThread = await req("GET", `/jobs/${pjId}/messages`, undefined, prov.token);
    report((concern.status === 200 || concern.status === 201) && JSON.stringify(pThread.body).includes(`Smoke concern ${SUF}`),
      "concern posts to the Provider's thread", `concern=${concern.status} thread=${pThread.status}`);

    // NDIA rule at offer and accept time (Part B). Registration expires after the Provider applied.
    const offerProv = await makeProvider("provoffer", ["COMMUNITY_ACCESS"]);
    const oApp = data(await req("POST", `/jobs/${jnid}/apply`, {}, offerProv.token));
    await prisma.providerProfile.update({ where: { userId: offerProv.id! }, data: { registrationExpiryDate: new Date("2020-01-01") } });
    const oSel = await req("PATCH", `/jobs/${jnid}/applications/${(oApp.application ?? oApp).id}/select`, { offerRate: 58 }, p.token);
    report(blocked(oSel), "NDIA rule blocks an offer to a Provider whose registration has expired", `status=${oSel.status} ${JSON.stringify(oSel.body).slice(0, 160)}`);

    const okApp = data(rOk);
    const okSel = await req("PATCH", `/jobs/${jnid}/applications/${(okApp.application ?? okApp).id}/select`, { offerRate: 58 }, p.token);
    await prisma.providerProfile.update({ where: { userId: ok.id! }, data: { registrationExpiryDate: new Date("2020-01-01") } });
    const nAccept = await req("PATCH", `/jobs/${jnid}/confirm-assignment`, {}, ok.token);
    report(okSel.status === 200 && blocked(nAccept), "NDIA rule blocks acceptance after the registration expires",
      `select=${okSel.status} accept=${nAccept.status} ${JSON.stringify(nAccept.body).slice(0, 160)}`);
  },
};

// ─── Runner ──────────────────────────────────────────────────────────────────

(async () => {
  console.log(`Smoke suite → ${BASE}  (suffix ${SUF})`);
  const names = ONLY.length ? ONLY : Object.keys(sections);
  for (const n of names) {
    if (!sections[n]) { console.log(`SKIP | unknown section "${n}"`); continue; }
    console.log(`\n── ${n} ──`);
    try { await sections[n](); }
    catch (e) { report(false, `${n} section crashed`, String(e)); }
  }
  console.log(`\n==== ${passCount} passed, ${failCount} failed ====`);
  process.exit(failCount ? 1 : 0);
})();
