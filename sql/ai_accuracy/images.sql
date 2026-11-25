-- AI accuracy (images) — one chunk of /ai-accuracy-images, run by ai_accuracy.js for one IST week at a time.
-- {{START}} / {{END}} = the chunk's UTC bounds (IST Monday 00:00 -> next Monday 00:00).
--
-- Same definition as Metabase dashboard 1711 ("Studio AI Analytics - Lakshay"), card 11925 "AI Accuracy":
--   Images QC'd     = images that went qc_inprogress -> qc_done (image_activity_log), counted once, on the day (IST)
--                     of their FIRST qc_done in this chunk.
--   QC-tool fixed   = had an image_reedit 'qc_editingtool' edit and no 're-edit'.
--   Manual re-edit  = had an image_reedit 're-edit'.
--   AI accuracy     = (QC'd - QC-tool fixed - manual) / QC'd   (card 11925 true_accuracy)
--   After QC tool   = (QC'd - manual) / QC'd                    (card 11925 post_qc_tool_accuracy)
-- Differences from the card: bucketed by QC-done day (IST, Monday weeks) instead of the image's created week; edits
-- count from 30 days before the chunk (not just from the window start). Same internal/test enterprise exclusions.
-- Vehicle type: SKU -> inventory.dealerVinMapping (by skuId, else dealerVinId) make+model -> inventory.vehicleTypes
-- (as card 11894); no match = 'Other'. Hero angle = frame_seq_no '1' (as card 11816).
--
-- Output: kind 'f' = image counts per day x enterprise x team x user (uploader) x QC agent x category x hero x
-- vehicle type; kind 'r' = images per correction reason (same dims without the two user columns).
-- Query Doctor (QD001): image_reedit is sorted by id with no prunable time column, so it is bounded by
-- {{REEDIT_MIN_ID}} = the first id created at/after (chunk start - 30 days), found by ai_accuracy.js with a binary
-- search on id (each probe reads one granule; ids rise with created_on). dealerVinMapping is bounded to mappings
-- created within 90 days before the chunk (99.2% of the week's matches; older ones fall to 'Other').
-- Runs with final = 0 (the dashboard's login defaults to final = 1): every table is de-duplicated with argMax / GROUP BY.
-- Every CTE is MATERIALIZED (computed once); ai_accuracy.js strips the keyword if the setting is refused.
-- Cost (2026-11-26, week of 16 Nov, as run by the app): ~1.5 GB memory, ~5.7 GB read, ~2.4 s. Query Doctor: pass.
WITH
toDateTime('{{START}}') AS w_start, toDateTime('{{END}}') AS w_end,
qc AS MATERIALIZED (
  SELECT image_id, min(created_on) AS qc_at, argMin(coalesce(qc_user_id, user_id), created_on) AS qc_user
  FROM eventila.image_activity_log
  WHERE created_on >= w_start AND created_on < w_end AND old_status = 'qc_inprogress' AND updated_status = 'qc_done' AND _peerdb_is_deleted = 0
  GROUP BY image_id
),
img AS MATERIALIZED (
  SELECT image_id,
         argMax(enterprise_id, _peerdb_version) AS ent, argMax(team_id, _peerdb_version) AS team,
         argMax(user_id, _peerdb_version) AS usr, argMax(image_category, _peerdb_version) AS cat,
         argMax(frame_seq_no, _peerdb_version) = '1' AS hero, argMax(sku_id, _peerdb_version) AS sku
  FROM eventila.ai_image
  WHERE created_on >= w_start - INTERVAL 30 DAY AND created_on < w_end AND image_id IN (SELECT image_id FROM qc) AND _peerdb_is_deleted = 0
  GROUP BY image_id
  HAVING ent NOT IN ('4bc9d1ce6','TaD1VC1Ko','93e1a2855','39b5a5268','28733e36c','197d146c4','af5e033aa','2LA80M7WO','1ff0e3f32','PV3J5E8H9')
),
sk AS MATERIALIZED (
  SELECT sku_id, argMax(dealerVinId, _peerdb_version) AS dv
  FROM eventila.ai_sku
  WHERE created_on >= w_start - INTERVAL 60 DAY AND created_on < w_end AND sku_id IN (SELECT sku FROM img)
  GROUP BY sku_id
),
mm AS MATERIALIZED (
  SELECT skuId, dealerVinId, argMax(make, _version) AS mk, argMax(model, _version) AS md
  FROM inventory.dealerVinMapping
  WHERE createdAt >= w_start - INTERVAL 90 DAY
    AND (skuId IN (SELECT sku FROM img) OR dealerVinId IN (SELECT dv FROM sk WHERE dv != ''))
    AND make IS NOT NULL AND model IS NOT NULL
  GROUP BY skuId, dealerVinId
),
vt AS MATERIALIZED (SELECT make, model, any(vehicleType) AS vtype FROM inventory.vehicleTypes WHERE vehicleType != '' GROUP BY make, model),
skvt AS MATERIALIZED (
  SELECT sk.sku_id AS sku,
         coalesce(nullIf(any(v1.vtype), ''), nullIf(any(v2.vtype), ''), 'Other') AS vtype
  FROM sk
  LEFT JOIN (SELECT skuId, any(mk) mk, any(md) md FROM mm WHERE skuId != '' GROUP BY skuId) a ON a.skuId = sk.sku_id
  LEFT JOIN vt v1 ON v1.make = a.mk AND v1.model = a.md
  LEFT JOIN (SELECT dealerVinId, any(mk) mk, any(md) md FROM mm WHERE dealerVinId != '' GROUP BY dealerVinId) b ON b.dealerVinId = sk.dv
  LEFT JOIN vt v2 ON v2.make = b.mk AND v2.model = b.md
  GROUP BY sk.sku_id
),
re AS MATERIALIZED (
  SELECT image_id, image_action AS act, rejected_comment AS reason
  FROM eventila.image_reedit
  WHERE id >= {{REEDIT_MIN_ID}} AND created_on >= w_start - INTERVAL 30 DAY AND image_action IN ('qc_editingtool','re-edit') AND _peerdb_is_deleted = 0
    AND image_id IN (SELECT image_id FROM img)
  GROUP BY image_id, act, reason
),
reimg AS MATERIALIZED (SELECT image_id, max(act = 'qc_editingtool') AS has_qc, max(act = 're-edit') AS has_man FROM re GROUP BY image_id),
base AS MATERIALIZED (
  SELECT qc.image_id AS image_id, toDate(qc.qc_at + INTERVAL 330 MINUTE) AS d, img.ent AS ent, img.team AS team, img.usr AS usr,
         qc.qc_user AS qcu, ifNull(nullIf(img.cat, ''), 'Unknown') AS cat, img.hero AS hero, if(ifNull(skvt.vtype, '') = '', 'Other', skvt.vtype) AS vtype
  FROM qc INNER JOIN img ON img.image_id = qc.image_id LEFT JOIN skvt ON skvt.sku = img.sku
)
SELECT 'f' AS kind, d, ent, team, usr, qcu, cat, hero, vtype, '' AS act, '' AS reason,
       count() AS verified, countIf(r.has_man = 0 AND r.has_qc = 1) AS qc_corr, countIf(r.has_man = 1) AS manual
FROM base LEFT JOIN reimg r ON r.image_id = base.image_id
GROUP BY d, ent, team, usr, qcu, cat, hero, vtype
UNION ALL
SELECT 'r' AS kind, d, ent, team, '' AS usr, '' AS qcu, cat, hero, vtype, re.act AS act, ifNull(nullIf(re.reason, ''), '(blank)') AS reason,
       uniqExact(base.image_id) AS verified, 0 AS qc_corr, 0 AS manual
FROM base INNER JOIN re ON re.image_id = base.image_id
GROUP BY d, ent, team, cat, hero, vtype, act, reason
