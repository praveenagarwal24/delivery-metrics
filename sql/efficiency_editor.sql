-- Editor Efficiency for /production-efficiency-userwise: Metabase card 6457 "Editor Efficiency - [PA_CH]" (dashboard 1093,
-- Efficiency tab), same logic: image_activity_log editing_started -> qc_unassigned, Images = distinct images per
-- hour x enterprise x editor, Sum_Target = Images x 480/rate (+1.74 per matching re-edit reason per log row).
-- Differences: last 49 hours only, ALL editors in one run (the server caches it 30 min and gives each user their rows),
-- re-edit lookups limited to these images, no Total row. Checked 2026-11-18: one editor's day = 238 images / 354.44,
-- same as the card. Cost ~3 GB read, ~2.5 s, ~44 MB.
WITH
fl AS (
  SELECT created_on, enterprise_id, image_id, editor_user_id
  FROM eventila.image_activity_log FINAL
  WHERE created_on >= now() - INTERVAL 49 HOUR
    AND updated_status = 'qc_unassigned' AND old_status = 'editing_started'
    AND editor_user_id != ''
),
re AS (
  SELECT image_id, uniqExact(rejected_comment) AS n_bonus
  FROM eventila.image_reedit
  WHERE image_action = 're-edit' AND rejected_comment IN ('360int', 'Unsupported Vehicle-RBG', 'Open-Door Exterior', 'Bike_RemoveBG')
    AND image_id IN (SELECT image_id FROM fl)
  GROUP BY image_id
),
ent AS (
  SELECT enterprise_id, argMax(name, _peerdb_version) AS name, argMax(customer_segment, _peerdb_version) AS seg
  FROM eventila.enterprise_details WHERE enterprise_id IN (SELECT enterprise_id FROM fl) GROUP BY enterprise_id
),
usr AS (
  SELECT user_id, argMax(email_id, _peerdb_version) AS email FROM eventila.user_details WHERE user_id IN (SELECT editor_user_id FROM fl) GROUP BY user_id
),
acc AS (
  SELECT enterprise_id, argMax(name, _peerdb_version) AS name
  FROM eventila.enterprise_account WHERE enterprise_id IN (SELECT enterprise_id FROM fl) GROUP BY enterprise_id
)
SELECT
  formatDateTime(toStartOfHour(fl.created_on + INTERVAL 330 MINUTE), '%Y-%m-%dT%H:00:00+05:30') AS Hourly_Date,
  coalesce(nullIf(e.name, ''), nullIf(a.name, '')) AS Enterprise,
  e.seg AS Dealer_type,
  lower(u.email) AS Editor,
  uniqExact(fl.image_id) AS Images,
  round(uniqExact(fl.image_id) * multiIf(Enterprise = 'myntra', 480 / 2500., Enterprise = 'Goodhue Boat Company', 480 / 85.,
        Enterprise = 'Data Annotation', 480 / 280., Enterprise = 'Slattery Auctions', 480 / 220., 480 / 380.)
        + 1.74 * sum(ifNull(re.n_bonus, 0)), 3) AS Sum_Target
FROM fl
LEFT JOIN re ON re.image_id = fl.image_id
LEFT JOIN ent AS e ON e.enterprise_id = fl.enterprise_id
LEFT JOIN acc AS a ON a.enterprise_id = fl.enterprise_id
LEFT JOIN usr AS u ON u.user_id = fl.editor_user_id
GROUP BY Hourly_Date, fl.enterprise_id, Enterprise, Dealer_type, Editor
ORDER BY Hourly_Date
