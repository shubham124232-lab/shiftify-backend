import { z } from "zod";

export const shiftBlastFiltersSchema = z.object({
  jobId:            z.string().uuid(),
  recipientType:    z.enum(["BOTH", "WORKERS", "PROVIDERS"]),
  radiusKm:         z.union([z.literal(5), z.literal(10), z.literal(25), z.literal(50)]),
  availableNowOnly: z.boolean().default(false),
}).strict();
export type ShiftBlastFilters = z.infer<typeof shiftBlastFiltersSchema>;

export const sendShiftBlastSchema = shiftBlastFiltersSchema.extend({
  recipientUserIds: z.array(z.string().uuid()).min(1, "Choose at least one recipient").max(500),
}).strict();
export type SendShiftBlastInput = z.infer<typeof sendShiftBlastSchema>;
