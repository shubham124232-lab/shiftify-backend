import { z } from "zod";
import { optionalAuStateSchema } from "../lib/au-states";
import { phoneOptional, emailOptional } from "./shared";

export const availabilitySlotSchema = z.object({
  dayOfWeek: z.enum(["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"]),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, "startTime must be HH:MM"),
  endTime:   z.string().regex(/^\d{2}:\d{2}$/, "endTime must be HH:MM"),
});

const vehicleDetailsSchema = z.object({
  make:   z.string().max(60).optional(),
  model:  z.string().max(60).optional(),
  year:   z.number().int().min(1950).max(2099).optional(),
  rego:   z.string().max(20).optional(),
  colour: z.string().max(40).optional(),
});

const referenceSchema = z.object({
  name:         z.string().max(100),
  relationship: z.string().max(60),
  phone:        phoneOptional,
  email:        emailOptional,
});

const weekendNightRatesSchema = z.object({
  weekendRate:       z.number().min(0).max(9999).optional(),
  nightRate:         z.number().min(0).max(9999).optional(),
  publicHolidayRate: z.number().min(0).max(9999).optional(),
});

const detailedRatesSchema = z.object({
  weekdayRate:   z.number().min(0).max(9999).optional(),
  eveningRate:   z.number().min(0).max(9999).optional(),
  saturdayRate:  z.number().min(0).max(9999).optional(),
  sundayRate:    z.number().min(0).max(9999).optional(),
  sleepoverRate: z.number().min(0).max(9999).optional(),
  activeOvernightRate: z.number().min(0).max(9999).optional(),
  // Window 12 "Rate range" — shown instead of a single hourly rate.
  rangeMin:      z.number().min(0).max(9999).optional(),
  rangeMax:      z.number().min(0).max(9999).optional(),
});

const supportBoundariesSchema = z.object({
  environmentExclusions: z.array(z.string()).optional(),
  taskExclusions:        z.array(z.string()).optional(),
  notes:                 z.string().max(1000).optional(),
});

// Window 10 — provider-employed details.
const employmentDetailsSchema = z.object({
  organisationName: z.string().max(160).optional(),
  inviteCode:       z.string().max(60).optional(),
});

// Windows 11-13 — standing preferences that have no column of their own.
const workPreferencesSchema = z.object({
  transportParticipants: z.enum(["YES", "NO", "DISCUSS"]).optional(),
  meetAndGreetModes:     z.array(z.enum(["PHONE", "VIDEO", "IN_PERSON"])).optional(),
  minimumShift:          z.enum(["NONE", "2", "3", "4", "DISCUSS"]).optional(),
  shiftBoundaries:       z.array(z.string()).optional(),
  maxShiftHours:         z.number().min(1).max(24).optional(),
  supportComfort:        z.array(z.string()).optional(),
  // Support Worker demo profile steps "Transport" and "Rates" (free text with no column of their own).
  vehicleEvidence:       z.string().max(300).optional(),
  otherRates:            z.string().max(300).optional(),
});

function applyWorkerRefinements<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  return schema.strict().superRefine((raw, ctx) => {
    const data = raw as { rightToWork?: string; visaType?: unknown; visaExpiry?: unknown };
    // The ABN is asked in the "Work and business details" window, after the work setup is saved, so it is no longer
    // required in the same request as workType.
    if (data.rightToWork === "VISA_HOLDER") {
      if (!data.visaType) ctx.addIssue({ code: "custom", path: ["visaType"], message: "Visa type is required for visa holders" });
      if (!data.visaExpiry) ctx.addIssue({ code: "custom", path: ["visaExpiry"], message: "Visa expiry is required for visa holders" });
    }
  });
}

const workerProfileBaseSchema = z.object({
  profileStep:               z.number().int().min(0).max(20).optional(),
  // Personal
  dob:                       z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  gender:                    z.string().max(40).nullable().optional(),
  suburb:                    z.string().max(100).optional(),
  postcode:                  z.string().max(10).optional(),
  state:                     optionalAuStateSchema,
  // Work rights
  rightToWork:               z.enum(["CITIZEN", "PR", "VISA_HOLDER"]).optional(),
  visaType:                  z.string().max(60).optional(),
  visaExpiry:                z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  workType:                  z.enum(["CONTRACTOR", "AGENCY", "BOTH"]).optional(),
  abn:                       z.string().max(20).refine((v) => v.trim() === "" || /^\d{11}$/.test(v.replace(/\s/g, "")), "ABN must be 11 digits").optional(),
  gstRegistered:             z.boolean().optional(),
  // Insurance
  publicLiabilityInsurance:      z.boolean().optional(),
  publicLiabilityPolicyNumber:   z.string().max(80).optional(),
  publicLiabilityExpiry:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  personalAccidentInsurance:     z.boolean().optional(),
  personalAccidentPolicyNumber:  z.string().max(80).optional(),
  personalAccidentExpiry:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  driversLicenceType:            z.enum(["C", "R", "HR", "HC", "MR"]).optional(),
  // Services & skills
  servicesOffered:           z.array(z.string()).optional(),
  subServices:               z.array(z.string()).optional(),
  highIntensitySkills:       z.array(z.string()).optional(),
  experienceLevel:           z.enum(["BEGINNER", "INTERMEDIATE", "EXPERIENCED", "EXPERT"]).optional(),
  disabilityExperience:      z.array(z.string()).optional(),
  // Window 6 — photo and introduction
  introSummary:              z.string().max(500).optional(),
  experienceYearsBucket:     z.enum(["0-1", "1-3", "3-5", "5-10", "10+"]).optional(),
  approachTags:              z.array(z.string()).optional(),
  interests:                 z.array(z.string()).optional(),
  // Window 13 — boundaries and environment exclusions
  supportBoundaries:         supportBoundariesSchema.optional(),
  // Window 8 — participant-group experience
  ageGroupsSupported:         z.array(z.string()).optional(),
  settingsExperience:         z.array(z.string()).optional(),
  communicationSupportSkills: z.array(z.string()).optional(),
  // Availability
  availabilityType:          z.enum(["CASUAL", "PART_TIME", "FULL_TIME", "ON_DEMAND"]).optional(),
  emergencyAvailability:     z.boolean().optional(),
  acceptsSleepoverShifts:    z.boolean().optional(),
  acceptsActiveOvernightShifts: z.boolean().optional(),
  isPubliclyListed:          z.boolean().optional(),
  listingHeadline:           z.string().max(140).optional(),
  nameDisplayMode:           z.enum(["FULL_NAME", "FIRST_NAME_INITIAL"]).optional(),
  rateDisplayMode:           z.enum(["PUBLIC", "AFTER_CONNECT", "HIDDEN"]).optional(),
  contactPreference:         z.enum(["ALLOW_MESSAGES", "INVITATIONS_ONLY", "ALLOW_INVITATIONS"]).optional(),
  visibleTo:                 z.enum(["ALL", "PARTICIPANTS", "COORDINATORS", "PROVIDERS", "PAUSED"]).optional(),
  locationDisplay:           z.enum(["SUBURB", "GENERAL_AREA"]).optional(),
  employmentDetails:         employmentDetailsSchema.optional(),
  workPreferences:           workPreferencesSchema.optional(),
  canTransportParticipants:  z.boolean().optional(),
  documentsVisibleToParticipants: z.boolean().optional(),
  // Location
  serviceAreas:              z.array(z.string()).optional(),
  lat:                       z.number().min(-90).max(90).optional(),
  lng:                       z.number().min(-180).max(180).optional(),
  travelRadiusKm:            z.number().int().min(0).max(500).optional(),
  hasVehicle:                z.boolean().optional(),
  vehicleDetails:            vehicleDetailsSchema.optional(),
  insuranceValid:            z.boolean().optional(),
  travelMode:                z.enum(["OWN_VEHICLE", "PUBLIC_TRANSPORT", "BOTH", "OTHER", "WALKING", "NONE"]).optional(),
  childRestraintAvailable:      z.boolean().optional(),
  wheelchairAccessibleVehicle:  z.boolean().optional(),
  // Financials
  hourlyRate:                z.number().min(0).max(9999).optional(),
  hourlyRateType:            z.enum(["FIXED", "RANGE", "NDIS_PRICE_GUIDE", "NEGOTIABLE"]).optional(),
  weekendNightRates:         weekendNightRatesSchema.optional(),
  detailedRates:             detailedRatesSchema.optional(),
  meetAndGreetPreference:    z.enum(["REQUIRED", "OPTIONAL", "NOT_NEEDED"]).optional(),
  travelCharges:             z.enum(["NONE", "INCLUDED", "CHARGED_SEPARATELY", "DISCUSS"]).optional(),
  // Preferences
  preferredParticipantType:  z.array(z.string()).optional(),
  genderPreference:          z.string().max(40).optional(),
  languagesSpoken:           z.array(z.string()).optional(),
  bio:                       z.string().max(2000).optional(),
  preferences:               z.string().max(1000).optional(),
  isAvailableNow:            z.boolean().optional(),
  availableNowUntil:         z.string().datetime().optional().nullable(),
  availableNowSettings:      z.object({
    requestTypes:          z.array(z.enum(["LAST_MINUTE", "URGENT", "SHORT_NOTICE", "REPLACEMENT"])).max(4).optional(),
    areaMode:              z.enum(["SAVED", "TODAY"]).optional(),
    suburb:                z.string().max(80).optional(),
    servicesMode:          z.enum(["SAVED", "SELECT"]).optional(),
    services:              z.array(z.string().max(60)).max(30).optional(),
    overnight:             z.boolean().optional(),
    transportParticipants: z.boolean().optional(),
    maxDistanceKm:         z.number().int().min(1).max(500).optional(),
    alertsOn:              z.boolean().optional(),
    paused:                z.boolean().optional(),
    // SW doc Window 22 "Available from" — a future start; the server sets scheduledPending until it begins.
    startsAt:              z.string().datetime().optional().nullable(),
    scheduledPending:      z.boolean().optional(),
  }).optional().nullable(),
  seekingPlanManager:        z.boolean().optional(),
  smsShiftOptIn:             z.boolean().optional(), // "Receive shift-specific SMS"; the server records when
  // Capacity
  maxWeeklyHours:            z.number().int().min(0).max(168).optional(),
  maxConcurrentJobs:         z.number().int().min(0).max(50).optional(),
  currentCapacityStatus:     z.enum(["OPEN", "LIMITED", "FULL"]).optional(),
  // Compliance metadata
  ndisScreeningNumber:       z.string().max(80).optional(),
  ndisScreeningExpiry:       z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  policeCheckIssueDate:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  policeCheckExpiry:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  wwccNumber:                z.string().max(80).optional(),
  wwccExpiry:                z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  firstAidExpiry:            z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  firstAidCertType:          z.enum(["HLTAID011", "HLTAID009", "OTHER"]).optional(),
  cprExpiry:                 z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  driversLicenceExpiry:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date").optional(),
  infectionControlCompleted: z.boolean().optional(),
  manualHandlingCompleted:   z.boolean().optional(),
  // Availability schedule
  minimumShiftHours:         z.number().min(0).max(24).optional(),
  // References
  references:                z.array(referenceSchema).optional(),
  // Declarations
  termsAccepted:             z.boolean().optional(),
  privacyPolicyAccepted:     z.boolean().optional(),
  ndisCodeAccepted:          z.boolean().optional(),
  declarationStatement:      z.boolean().optional(),
  docsAcknowledged:          z.boolean().optional(),
});

export const workerProfileSchema = applyWorkerRefinements(workerProfileBaseSchema);

// availability array accepted inline with profile save
const workerProfileSchemaWithAvailability = applyWorkerRefinements(
  workerProfileBaseSchema.extend({
    availability: z.array(availabilitySlotSchema).optional(),
  }),
);

export const availabilitySlotsSchema = z.object({
  slots: z.array(availabilitySlotSchema),
});

export const unavailabilitySchema = z.object({
  date:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  reason: z.string().max(200).optional(),
  // Optional part-day block (Sydney local). Give both or neither: neither = the whole day.
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM").optional(),
  endTime:   z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM").optional(),
}).refine((v) => (v.startTime === undefined) === (v.endTime === undefined), { message: "Give both a start and an end time, or neither" })
  .refine((v) => !v.startTime || !v.endTime || v.startTime < v.endTime, { message: "End time must be after the start time" });

export type WorkerProfileInput    = z.infer<typeof workerProfileSchemaWithAvailability>;
export type AvailabilitySlotInput = z.infer<typeof availabilitySlotSchema>;
