-- Part E: a pending offer gets its own status. (Enum value added here; rows are moved in the next migration
-- because a new enum value cannot be used inside the transaction that adds it.)
ALTER TYPE "JobStatus" ADD VALUE IF NOT EXISTS 'OFFERED' AFTER 'OPEN';
