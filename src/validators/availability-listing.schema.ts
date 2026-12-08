import { z } from "zod";
import { optionalAuStateSchema } from "../lib/au-states";
import { JobCategoryEnum } from "./job.schema";

export const AvailabilityListingTypeEnum = z.enum([
  "DATE_RANGE", "FORTNIGHTLY", "ONGOING", "BACKUP",
  "SPECIFIC_DATE", "WEEKLY", "WEEKEND", "OVERNIGHT", "TEMPORARY_COVER",
]);
export const AvailabilityListingVisibilityEnum = z.enum(["ALL", "CONNECTIONS_ONLY"]);
export const AvailabilityListingStatusEnum = z.enum(["DRAFT", "ACTIVE", "PAUSED", "EXPIRED", "ARCHIVED"]);

export const createAvailabilityListingSchema = z.object({
  listingType:    AvailabilityListingTypeEnum,
  startDate:      z.coerce.date().optional(), // the service uses today when the form has no start date
  endDate:        z.coerce.date().optional(),
  services:       z.array(JobCategoryEnum).min(1),
  suburb:         z.string().max(120).optional(),
  state:          optionalAuStateSchema,
  travelRadiusKm: z.number().int().min(0).max(200).optional(),
  rate:           z.number().min(0).max(1000).optional(),
  visibility:     AvailabilityListingVisibilityEnum.optional(),
  expiresAt:      z.coerce.date().optional(),
  days:           z.string().trim().max(200).optional(),
  timeBlock:      z.string().trim().max(120).optional(),
  audience:       z.enum(["PARTICIPANTS", "COORDINATORS", "PROVIDERS"]).nullable().optional(),
  expiryMode:     z.enum(["UNTIL_PAUSED", "PAUSE_WHEN_BOOKED", "SELECTED_DATE"]).optional(),
  rateDisplay:    z.enum(["SAVED", "DISCUSS", "RANGE"]).optional(),
}).strict();

export const updateAvailabilityListingSchema = createAvailabilityListingSchema.partial().extend({
  status: AvailabilityListingStatusEnum.optional(),
}).strict();

export type CreateAvailabilityListingInput = z.infer<typeof createAvailabilityListingSchema>;
export type UpdateAvailabilityListingInput = z.infer<typeof updateAvailabilityListingSchema>;
