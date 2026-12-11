-- Rename JobUrgency to the four spec tiers: LAST_MINUTE / URGENT / SHORT_NOTICE / ROUTINE.
-- RENAME VALUE keeps every existing row's meaning (no data rewrite): the old RAPID (0-2h)
-- rows become LAST_MINUTE, and the old LAST_MINUTE (6-48h) rows become SHORT_NOTICE.
-- Order matters: free the LAST_MINUTE name first, then RAPID takes it.
ALTER TYPE "JobUrgency" RENAME VALUE 'LAST_MINUTE' TO 'SHORT_NOTICE';
ALTER TYPE "JobUrgency" RENAME VALUE 'RAPID' TO 'LAST_MINUTE';
