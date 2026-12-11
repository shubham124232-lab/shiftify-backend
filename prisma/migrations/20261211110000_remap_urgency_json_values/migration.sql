-- Urgency values stored inside JSON, remapped to the renamed JobUrgency tiers (see 20261211100000):
-- RAPID -> LAST_MINUTE (0-2h), LAST_MINUTE -> SHORT_NOTICE (6-48h). Array order is kept.

UPDATE "WorkerProfile"
SET "availableNowSettings" = jsonb_set(
  "availableNowSettings",
  '{requestTypes}',
  (SELECT COALESCE(jsonb_agg(CASE x.v WHEN 'RAPID' THEN 'LAST_MINUTE' WHEN 'LAST_MINUTE' THEN 'SHORT_NOTICE' ELSE x.v END ORDER BY x.ord), '[]'::jsonb)
   FROM jsonb_array_elements_text("availableNowSettings" -> 'requestTypes') WITH ORDINALITY AS x(v, ord))
)
WHERE jsonb_typeof("availableNowSettings" -> 'requestTypes') = 'array'
  AND "availableNowSettings"::text ~ '"(RAPID|LAST_MINUTE)"';

UPDATE "NotificationPreference"
SET "providerPrefs" = jsonb_set(
  "providerPrefs",
  '{workerAlerts}',
  (("providerPrefs" -> 'workerAlerts') - 'RAPID' - 'LAST_MINUTE')
  || jsonb_strip_nulls(jsonb_build_object(
       'LAST_MINUTE', "providerPrefs" -> 'workerAlerts' -> 'RAPID',
       'SHORT_NOTICE', "providerPrefs" -> 'workerAlerts' -> 'LAST_MINUTE'))
)
WHERE jsonb_typeof("providerPrefs" -> 'workerAlerts') = 'object'
  AND (("providerPrefs" -> 'workerAlerts') ? 'RAPID' OR ("providerPrefs" -> 'workerAlerts') ? 'LAST_MINUTE');
