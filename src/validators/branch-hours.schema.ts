import { z } from "zod";

// Branch hours (booking flow spec). Sydney local times, "HH:MM" 24-hour.
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const DAY = z.enum(["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"]);

export const setBranchHoursSchema = z.object({
  slots: z.array(z.object({ dayOfWeek: DAY, startTime: HHMM, endTime: HHMM })).max(70),
}).refine((v) => v.slots.every((s) => s.startTime < s.endTime), { message: "End time must be after the start time" });

export const addBranchUnavailabilitySchema = z.object({
  date:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  startTime: HHMM.optional(),
  endTime:   HHMM.optional(),
  reason:    z.string().max(200).optional(),
}).refine((v) => (v.startTime === undefined) === (v.endTime === undefined), { message: "Give both a start and an end time, or neither" })
  .refine((v) => !v.startTime || !v.endTime || v.startTime < v.endTime, { message: "End time must be after the start time" });
