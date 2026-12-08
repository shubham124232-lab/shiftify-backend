// Seed script — creates SUPER_ADMIN + one test user per role (multi-role identity model).
// Run with: npm run seed
// Idempotent: re-running is safe (upserts on email, or username for managed accounts).

import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import { REQUIRED_DOCS_BY_ROLE } from "../src/middleware/marketplace.middleware";

const prisma = new PrismaClient();

async function hash(p: string) {
  return bcrypt.hash(p, 10);
}

const DEFAULT_PASSWORD = "Password@123";

async function main() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL || "admin@shiftify.local";
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || "Admin@123";
  const adminName = process.env.SEED_ADMIN_NAME || "Shiftify Admin";

  console.log("[seed] Creating SUPER_ADMIN...");
  const admin = await prisma.user.upsert({
    where: { email: adminEmail.toLowerCase() },
    update: {},
    create: {
      email: adminEmail.toLowerCase(),
      passwordHash: await hash(adminPassword),
      name: adminName,
      accountType: "SELF",
      adminTier: "SUPER_ADMIN",
      status: "ACTIVE",
      emailVerified: true,
      roles: { create: { role: "ADMIN", isActiveDefault: true } },
    },
  });
  console.log(`  ✓ admin: ${admin.email}`);

  console.log("[seed] Seeding subscription plans...");

  const plans = [
  // Pricing V2 (20 Aug 2026) §2/§3 — names, prices and inclusions follow V2 exactly.
  { key: "WORKER_FREE",          role: "SUPPORT_WORKER" as const, name: "Worker — Free",            amountAud: 0,     isAddOn: false, features: ["Profile, visibility and shift browsing", "10 once-only introductory Connect actions (no expiry)", "Receive invitations and message existing connections"] },
  { key: "WORKER_BASIC",         role: "SUPPORT_WORKER" as const, name: "Shiftify Basic",           amountAud: 49.99, isAddOn: false, features: ["Unlimited eligible Connect actions", "My Schedule and Available Now", "Profile discovery and matching notifications", "Messaging and relevant notifications", "Direct Connect access"] },
  { key: "WORKER_BASIC_ANNUAL",  role: "SUPPORT_WORKER" as const, name: "Shiftify Basic (Annual)",  amountAud: 389.92, isAddOn: false, features: ["Unlimited eligible Connect actions", "My Schedule and Available Now", "Profile discovery and matching notifications", "Messaging and relevant notifications", "Direct Connect access", "Billed annually — 35% discount"] },
  // Worker guide (5 Nov 2026): Available Now is included in Basic — the old $24.99 add-on is no longer seeded.
  { key: "COORDINATOR_FREE",     role: "COORDINATOR"    as const, name: "Coordinator — Free",       amountAud: 0,     isAddOn: false, features: ["Professional profile and platform visibility", "10 once-only introductory actions (no expiry)", "Receive participant enquiries"] },
  { key: "COORDINATOR_BASIC",    role: "COORDINATOR"    as const, name: "Shiftify Pro",             amountAud: 49.99, isAddOn: false, features: ["Unlimited support-request posts", "Multiple-participant workspace", "Request and response management", "Messaging and core business tools"] },
  // Annual billing for the same Pro tier — 35% off the $49.99/mo x 12 rate (V2 §3.6).
  { key: "COORDINATOR_BASIC_ANNUAL", role: "COORDINATOR" as const, name: "Shiftify Pro (Annual)", amountAud: 389.92, isAddOn: false, features: ["Unlimited support-request posts", "Multiple-participant workspace", "Request and response management", "Messaging and core business tools", "Billed annually — 35% discount"] },
  { key: "COORDINATOR_GROWTH",   role: "COORDINATOR"    as const, name: "Growth add-on",            amountAud: 29.99, isAddOn: true,  features: ["Direct Invite", "Expanded professional network access", "Enhanced profile visibility", "Requires Shiftify Pro"] },
  { key: "COORDINATOR_GROWTH_ANNUAL", role: "COORDINATOR" as const, name: "Growth add-on (Annual)", amountAud: 233.92, isAddOn: true, features: ["Direct Invite", "Expanded professional network access", "Enhanced profile visibility", "Requires Shiftify Pro", "Billed annually — 35% discount"] },
  { key: "COORDINATOR_SPEED",    role: "COORDINATOR"    as const, name: "Speed add-on",             amountAud: 19.99, isAddOn: true,  features: ["Available Now worker filter", "Fast replacement tools", "Priority urgent workflow", "Requires Shiftify Pro"] },
  { key: "COORDINATOR_SPEED_ANNUAL", role: "COORDINATOR" as const, name: "Speed add-on (Annual)", amountAud: 155.92, isAddOn: true, features: ["Available Now worker filter", "Fast replacement tools", "Priority urgent workflow", "Requires Shiftify Pro", "Billed annually — 35% discount"] },
  // Provider free tier — V2 §2: 10 once-only introductory Provider actions, then a
  // paid plan or a $19.99 Shift Pass. Same `_FREE` key convention as the SW/SC rows.
  { key: "PROVIDER_FREE",        role: "PROVIDER"       as const, name: "Provider — Free",          amountAud: 0,     isAddOn: false, features: ["10 once-only introductory Provider actions (no expiry)", "Provider profile, notifications and history"] },
  // The legacy per-listing Provider plans (Basic/Growth/Speed) were removed from the seed (Provider journey
  // 2 Oct 2026 §1). Existing database rows are left untouched so old UserSubscription links still resolve.
  { key: "PLAN_MANAGER_BASIC",   role: "PLAN_MANAGER"   as const, name: "Plan Manager — Basic",     amountAud: 19.99, isAddOn: false, features: ["Unlimited genuine connections and authorised sourcing", "Connected-user activity", "Professional network", "Referral review and messages", "Administration tracking"] },
  // Provider organisation tiers (Pricing V2 §4/§5) — Branch/Administrator/Team
  // Member capacity. These are now the ONLY active Provider base plans.
  { key: "PROVIDER_ORG_STARTER", role: "PROVIDER" as const, name: "Starter", amountAud: 99.99,  isAddOn: false, features: ["2 Administrators", "10 Team Members", "2 Branches"], maxAdministrators: 2,  maxTeamMembers: 10,  maxBranches: 2 },
  { key: "PROVIDER_ORG_TEAM",    role: "PROVIDER" as const, name: "Team",    amountAud: 199.99, isAddOn: false, features: ["5 Administrators", "25 Team Members", "5 Branches"], maxAdministrators: 5,  maxTeamMembers: 25,  maxBranches: 5 },
  { key: "PROVIDER_ORG_GROWTH",  role: "PROVIDER" as const, name: "Growth",  amountAud: 499.99, isAddOn: false, features: ["7 Administrators", "50 Team Members", "7 Branches"], maxAdministrators: 7,  maxTeamMembers: 50,  maxBranches: 7 },
  { key: "PROVIDER_ORG_SCALE",   role: "PROVIDER" as const, name: "Scale",   amountAud: 799.99, isAddOn: false, features: ["10 Administrators", "100 Team Members", "10 Branches"], maxAdministrators: 10, maxTeamMembers: 100, maxBranches: 10 },
  // Annual Provider pricing — 35% off twelve monthly payments (V2 §5.1).
  { key: "PROVIDER_ORG_STARTER_ANNUAL", role: "PROVIDER" as const, name: "Starter (Annual)", amountAud: 779.92,  isAddOn: false, features: ["2 Administrators", "10 Team Members", "2 Branches", "Billed annually — 35% discount"], maxAdministrators: 2,  maxTeamMembers: 10,  maxBranches: 2 },
  { key: "PROVIDER_ORG_TEAM_ANNUAL",    role: "PROVIDER" as const, name: "Team (Annual)",    amountAud: 1559.92, isAddOn: false, features: ["5 Administrators", "25 Team Members", "5 Branches", "Billed annually — 35% discount"], maxAdministrators: 5,  maxTeamMembers: 25,  maxBranches: 5 },
  { key: "PROVIDER_ORG_GROWTH_ANNUAL",  role: "PROVIDER" as const, name: "Growth (Annual)",  amountAud: 3899.92, isAddOn: false, features: ["7 Administrators", "50 Team Members", "7 Branches", "Billed annually — 35% discount"], maxAdministrators: 7,  maxTeamMembers: 50,  maxBranches: 7 },
  { key: "PROVIDER_ORG_SCALE_ANNUAL",   role: "PROVIDER" as const, name: "Scale (Annual)",   amountAud: 6239.92, isAddOn: false, features: ["10 Administrators", "100 Team Members", "10 Branches", "Billed annually — 35% discount"], maxAdministrators: 10, maxTeamMembers: 100, maxBranches: 10 },
];

  const planRows: Record<string, { id: string }> = {};
  for (const plan of plans) {
    const caps = {
      maxAdministrators: (plan as any).maxAdministrators ?? null,
      maxTeamMembers:    (plan as any).maxTeamMembers ?? null,
      maxBranches:       (plan as any).maxBranches ?? null,
    };
    const active = (plan as any).active ?? true;
    const row = await (prisma as any).plan.upsert({
      where:  { key: plan.key },
      update: { name: plan.name, amountAud: plan.amountAud, active, features: plan.features, isAddOn: plan.isAddOn, ...caps },
      create: { ...plan, active, ...caps },
    });
    planRows[plan.key] = row;
    console.log(`  ✓ plan: ${plan.key} (AUD ${plan.amountAud})`);
  }

  // Gives a user an ACTIVE subscription on the given plan key — idempotent
  // (skips if an active subscription for that plan already exists).
  async function activateSubscription(userId: string, planKey: string) {
    const existing = await (prisma as any).userSubscription.findFirst({
      where: { userId, planId: planRows[planKey].id, status: "ACTIVE" },
    });
    if (existing) return;
    await (prisma as any).userSubscription.create({
      data: {
        userId,
        planId: planRows[planKey].id,
        status: "ACTIVE",
        mockReceiptRef: `SEED-${planKey}`,
      },
    });
  }

  // Uploads a placeholder copy of every document type REQUIRED_DOCS_BY_ROLE
  // requires for `role` — without this, seeded accounts fail the submission
  // gate in canAccessMarketplace() the moment they try to post/apply. Idempotent
  // (skips a docType that's already on file for this user).
  async function seedRequiredDocs(userId: string, role: keyof typeof REQUIRED_DOCS_BY_ROLE) {
    const required = REQUIRED_DOCS_BY_ROLE[role];
    if (!required || required.length === 0) return;

    const existing = await prisma.document.findMany({
      where:  { userId, docType: { in: required } },
      select: { docType: true },
    });
    const have = new Set(existing.map((d) => d.docType));

    for (const docType of required) {
      if (have.has(docType)) continue;
      await prisma.document.create({
        data: {
          userId,
          docType,
          filePath:  `seed/${userId}/${docType.toLowerCase()}.pdf`,
          fileName:  `${docType.toLowerCase()}.pdf`,
          mimeType:  "application/pdf",
          sizeBytes: 1024,
          status:    "UPLOADED",
        },
      });
    }
  }

  console.log("[seed] Creating test users...");

  // PARTICIPANT — also holds a SUPPORT_WORKER role to demo multi-role switching.
  const participant = await prisma.user.upsert({
    where: { email: "alice.participant@shiftify.local" },
    update: {},
    create: {
      email: "alice.participant@shiftify.local",
      phone: "+61400000001",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Alice Participant",
      accountType: "SELF",
      status: "ACTIVE",
      emailVerified: true,
      phoneVerified: true,
      defaultSuburb: "Footscray",
      defaultState: "VIC",
      defaultPostcode: "3011",
      roles: {
        create: [
          { role: "PARTICIPANT", isActiveDefault: true },
          { role: "SUPPORT_WORKER" }, // multi-role demo: Alice can switch hats
        ],
      },
      participantProfile: {
        create: {
          preferredName: "Alice",
          ageGroup: "Adult",
          gender: "Female",
          ndisNumber: "TEST-43011234",
          fundingManagementType: "PLAN",
          primaryDisability: "Physical disability",
          riskSafetyNotes: "Falls risk — please assist with transfers.",
        },
      },
      // Alice also holds SUPPORT_WORKER — without this, switching to that hat
      // hits the same "missing requirements" wall she just got fixed for.
      workerProfile: {
        create: {
          gender: "Female",
          suburb: "Footscray",
          state: "VIC",
          postcode: "3011",
          rightToWork: "CITIZEN",
          workType: "CONTRACTOR",
          servicesOffered: ["PERSONAL_CARE", "COMMUNITY_ACCESS"],
          experienceLevel: "SOME_EXPERIENCE",
          availabilityType: "CASUAL",
          travelRadiusKm: 15,
          hasVehicle: true,
          bio: "Support worker profile (multi-role demo).",
        },
      },
      addresses: {
        create: {
          street: "12 Barkly Street",
          suburb: "Footscray",
          state: "VIC",
          postcode: "3011",
        },
      },
    },
  });
  console.log(`  ✓ participant: ${participant.email}`);
  await activateSubscription(participant.id, "WORKER_FREE"); // covers her SUPPORT_WORKER hat
  await seedRequiredDocs(participant.id, "SUPPORT_WORKER"); // covers her SUPPORT_WORKER hat

  // SUPPORT_WORKER (solo, self-registered)
  const worker = await prisma.user.upsert({
    where: { email: "bob.worker@shiftify.local" },
    update: {},
    create: {
      email: "bob.worker@shiftify.local",
      phone: "+61400000002",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Bob Worker",
      accountType: "SELF",
      status: "ACTIVE",
      emailVerified: true,
      phoneVerified: true,
      defaultSuburb: "Sunshine",
      defaultState: "VIC",
      defaultPostcode: "3020",
      roles: { create: { role: "SUPPORT_WORKER", isActiveDefault: true } },
      workerProfile: {
        create: {
          gender: "Male",
          rightToWork: "CITIZEN",
          workType: "CONTRACTOR",
          servicesOffered: ["PERSONAL_CARE", "COMMUNITY_ACCESS", "TRANSPORT"],
          experienceLevel: "EXPERIENCED",
          availabilityType: "CASUAL",
          travelRadiusKm: 20,
          hasVehicle: true,
          insuranceValid: true,
          hourlyRate: 45,
          bio: "Solo support worker available for personal care and community access.",
          isAvailableNow: true,
        },
      },
      addresses: {
        create: {
          street: "5 Hampshire Road",
          suburb: "Sunshine",
          state: "VIC",
          postcode: "3020",
        },
      },
    },
  });
  console.log(`  ✓ worker: ${worker.email}`);
  await activateSubscription(worker.id, "WORKER_FREE"); // needed to apply to jobs
  await prisma.user.update({ where: { id: worker.id }, data: { referralCode: "SW-ALEX01" } }).catch(() => undefined); // SC guide demo code
  await seedRequiredDocs(worker.id, "SUPPORT_WORKER");

  // PROVIDER
  const provider = await prisma.user.upsert({
    where: { email: "carepartners@shiftify.local" },
    update: {},
    create: {
      email: "carepartners@shiftify.local",
      phone: "+61399990001",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Care Partners Admin",
      accountType: "SELF",
      status: "ACTIVE",
      emailVerified: true,
      phoneVerified: true,
      defaultSuburb: "Melbourne",
      defaultState: "VIC",
      defaultPostcode: "3000",
      roles: { create: { role: "PROVIDER", isActiveDefault: true } },
      providerProfile: {
        create: {
          businessName: "Care Partners",
          legalEntityName: "Care Partners Pty Ltd",
          abn: "12345678901",
          businessStructure: "COMPANY",
          ndisRegistered: true,
          ndisProviderNumber: "4050001234",
          yearsInOperation: "3-5",
          primaryContactName: "Care Partners Admin",
          primaryContactRole: "Director",
          primaryContactPhone: "+61399990001",
          primaryContactEmail: "carepartners@shiftify.local",
          coreServices: ["PERSONAL_CARE", "COMMUNITY_ACCESS", "OVERNIGHT_SUPPORT"],
          offersSil: true,
          serviceMode: "IN_PERSON",
          workforceSize: "10-50",
          billingMethod: "Via Plan Manager",
          businessDescription: "Registered NDIS provider serving inner-west Melbourne.",
          businessAddress: "100 Collins Street, Melbourne VIC 3000",
          serviceAreas: ["Melbourne", "Footscray", "Richmond"],
          fundingAccepted: ["Plan-managed", "NDIA-managed"],
        },
      },
      addresses: {
        create: {
          street: "100 Collins Street",
          suburb: "Melbourne",
          state: "VIC",
          postcode: "3000",
        },
      },
    },
  });
  console.log(`  ✓ provider: ${provider.email}`);
  await activateSubscription(provider.id, "PROVIDER_ORG_STARTER"); // no free tier — gated without this
  // Provider guide demo codes: peer referral code PRO-CARE01 (this Provider) and sales code SALES10.
  await prisma.user.update({ where: { id: provider.id }, data: { referralCode: "PRO-CARE01" } }).catch(() => undefined);
  await prisma.salesCode.upsert({
    where:  { code: "SALES10" },
    update: {},
    create: { code: "SALES10", salespersonName: "Demo Salesperson", salespersonEmail: "sales@shiftify.local" },
  });
  console.log("  ✓ demo codes: referral PRO-CARE01, sales SALES10");
  await seedRequiredDocs(provider.id, "PROVIDER");

  // Provider's worker — a MANAGED account: logs in by username, no email/phone, parent-owned.
  const providerWorker = await prisma.user.upsert({
    where: { username: "dana.worker" },
    update: {},
    create: {
      username: "dana.worker",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Dana Worker",
      accountType: "MANAGED",
      status: "ACTIVE",
      parentUserId: provider.id,
      defaultSuburb: "Melbourne",
      defaultState: "VIC",
      defaultPostcode: "3000",
      roles: { create: { role: "SUPPORT_WORKER", isActiveDefault: true } },
      workerProfile: {
        create: {
          gender: "Female",
          rightToWork: "CITIZEN",
          workType: "AGENCY",
          servicesOffered: ["PERSONAL_CARE", "OVERNIGHT_SUPPORT"],
          experienceLevel: "EXPERIENCED",
          availabilityType: "PART_TIME",
          travelRadiusKm: 15,
          hourlyRate: 42,
          bio: "Employed by Care Partners. Available for assigned shifts.",
        },
      },
      addresses: {
        create: {
          street: "8 Lygon Street",
          suburb: "Carlton",
          state: "VIC",
          postcode: "3053",
        },
      },
    },
  });
  console.log(`  ✓ provider-worker (managed): ${providerWorker.username}`);
  await activateSubscription(providerWorker.id, "WORKER_FREE"); // needed to apply to jobs
  await seedRequiredDocs(providerWorker.id, "SUPPORT_WORKER");

  // COORDINATOR
  const coordinator = await prisma.user.upsert({
    where: { email: "claire.coord@shiftify.local" },
    update: {},
    create: {
      email: "claire.coord@shiftify.local",
      phone: "+61400000005",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Claire Coordinator",
      accountType: "SELF",
      status: "ACTIVE",
      emailVerified: true,
      phoneVerified: true,
      defaultSuburb: "Brunswick",
      defaultState: "VIC",
      defaultPostcode: "3056",
      roles: { create: { role: "COORDINATOR", isActiveDefault: true } },
      coordinatorProfile: {
        create: {
          roleType: "INDEPENDENT",
          abn: "98765432109",
          ndisRegistered: true,
          ndisProviderNumber: "4050005678",
          yearsExperience: "3-5",
          supportCoordinationLevel: ["Support Coordination (Level 2)"],
          serviceMode: "BOTH",
          currentCapacityStatus: "Accepting New Participants",
          maxParticipantLoad: 25,
          billingMethodPreference: "Through plan manager",
          bio: "Independent support coordinator covering inner-north Melbourne.",
        },
      },
      addresses: {
        create: {
          street: "32 Sydney Road",
          suburb: "Brunswick",
          state: "VIC",
          postcode: "3056",
        },
      },
    },
  });
  console.log(`  ✓ coordinator: ${coordinator.email}`);
  await activateSubscription(coordinator.id, "COORDINATOR_FREE"); // job posting is gated on this
  // SC guide demo codes: this coordinator's referral code SC-HARBOUR01 and a second sales code ALI10.
  await prisma.user.update({ where: { id: coordinator.id }, data: { referralCode: "SC-HARBOUR01" } }).catch(() => undefined);
  await prisma.salesCode.upsert({
    where:  { code: "ALI10" },
    update: {},
    create: { code: "ALI10", salespersonName: "Ali (demo salesperson)" },
  });
  await seedRequiredDocs(coordinator.id, "COORDINATOR");

  // PLAN_MANAGER
  const planMgr = await prisma.user.upsert({
    where: { email: "pm@shiftify.local" },
    update: {},
    create: {
      email: "pm@shiftify.local",
      phone: "+61399990002",
      passwordHash: await hash(DEFAULT_PASSWORD),
      name: "Pat Plan-Manager",
      accountType: "SELF",
      status: "ACTIVE",
      emailVerified: true,
      phoneVerified: true,
      defaultSuburb: "Richmond",
      defaultState: "VIC",
      defaultPostcode: "3121",
      roles: { create: { role: "PLAN_MANAGER", isActiveDefault: true } },
      planManagerProfile: {
        create: {
          businessName: "Plan Manager Co",
          abn: "11122233344",
          ndisRegistered: true,
          yearsInOperation: "5+",
        },
      },
      addresses: {
        create: {
          street: "200 Bridge Road",
          suburb: "Richmond",
          state: "VIC",
          postcode: "3121",
        },
      },
    },
  });
  console.log(`  ✓ plan manager: ${planMgr.email}`);
  await activateSubscription(planMgr.id, "PLAN_MANAGER_BASIC"); // no free tier — gated without this
  await seedRequiredDocs(planMgr.id, "PLAN_MANAGER");

  console.log("");
  console.log("[seed] Done. Login credentials (dev only):");
  console.log(`  Admin            : ${adminEmail} / ${adminPassword}`);
  console.log(`  Participant      : alice.participant@shiftify.local / ${DEFAULT_PASSWORD}  (also holds SUPPORT_WORKER)`);
  console.log(`  Worker (solo)    : bob.worker@shiftify.local / ${DEFAULT_PASSWORD}`);
  console.log(`  Provider         : carepartners@shiftify.local / ${DEFAULT_PASSWORD}`);
  console.log(`  Worker (managed) : username "dana.worker" / ${DEFAULT_PASSWORD}`);
  console.log(`  Coordinator      : claire.coord@shiftify.local / ${DEFAULT_PASSWORD}`);
  console.log(`  Plan Manager     : pm@shiftify.local / ${DEFAULT_PASSWORD}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
