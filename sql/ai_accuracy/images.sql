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
-- Vehicle type: `pat` = VIN pattern (sku_name's first 8 chars + model-year char 10, only for valid 17-char VINs), decoded
-- online by ai_accuracy.js (NHTSA vPIC); `dbvt` = our database type (SKU -> inventory.dealerVinMapping by skuId, else
-- dealerVinId, make+model -> inventory.vehicleTypes, as card 11894), used when the VIN isn't found online.
-- Angle (`ab`): 'Hero' = Exterior image with frame_seq_no '1' (card 11816 takes frame 1 of every category; interior
-- frame 1 is not a hero angle); other Exterior images by ai_angle in 45-degree buckets
-- ('0'..'315' = start of the bucket); anything else 'none'. Sub-ROI = ai_image.ai_tag (as card 11871).
-- Source = ai_sku.source, labelled like the Delivery Metrics Images tab (API / FTP / iOS App / Android App / Console / Other).
--
-- Output: kind 'v' = VIN level (VINs / VINs QC-tool fixed / VINs manual re-edit); kind 's' = sequencing: VINs (verified) and VINs reordered by QC (qc_corr) per day (first QC done) x enterprise x team x user x
-- QC agent x source x VIN pattern x db type; kind 'f' = image counts per day x enterprise x team x user (uploader) x QC agent x category x sub-ROI x angle x
-- source x VIN pattern x db type; kind 'r' = images per correction reason (same dims without the two user columns).
-- Region / customer segment are looked up per team / enterprise by ai_accuracy.js (not in this query).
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
         argMax(ai_tag, _peerdb_version) AS tag, argMax(frame_seq_no, _peerdb_version) = '1' AS hero,
         argMax(ai_angle, _peerdb_version) AS ang, argMax(sku_id, _peerdb_version) AS sku
  FROM eventila.ai_image
  WHERE created_on >= w_start - INTERVAL 30 DAY AND created_on < w_end AND image_id IN (SELECT image_id FROM qc) AND _peerdb_is_deleted = 0
  GROUP BY image_id
  HAVING ent NOT IN ('4bc9d1ce6','TaD1VC1Ko','93e1a2855','39b5a5268','28733e36c','197d146c4','af5e033aa','2LA80M7WO','1ff0e3f32','PV3J5E8H9')
),
sk AS MATERIALIZED (
  SELECT sku_id, argMax(dealerVinId, _peerdb_version) AS dv, upper(argMax(sku_name, _peerdb_version)) AS vin,
         upper(ifNull(argMax(source, _peerdb_version), '')) AS src_raw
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
         coalesce(nullIf(any(v1.vtype), ''), nullIf(any(v2.vtype), ''), '') AS dbvt,
         if(match(any(sk.vin), '^[A-HJ-NPR-Z0-9]{17}$'), concat(substring(any(sk.vin), 1, 8), substring(any(sk.vin), 10, 1)), '') AS pat,
         any(sk.vin) AS vin,
         multiIf(any(sk.src_raw) = 'API', 'API', any(sk.src_raw) = 'FTP', 'FTP', any(sk.src_raw) = 'APP_IOS', 'iOS App',
                 any(sk.src_raw) = 'APP_ANDROID', 'Android App', any(sk.src_raw) = 'CONSOLE', 'Console', 'Other') AS src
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
-- Sequencing (user's rule, corrected 2026-11-27): a VIN (SKU) QC'd in the chunk fails if any of its images was moved
-- to another position DURING QC: image_activity_log rows with image_extra_data {"frame_seq_no":N,"initial_frame_seq_no":M},
-- N != M, logged qc_inprogress -> qc_inprogress with a Spyne QC user (qc_user_id; user_id on these rows is the VIN's
-- owner account, not who moved it). Window: 3 days before to 3 days after the chunk. The older
-- {"initialSequenceNo","updatedSequenceNo"} rows carry no QC user (reorders outside QC) and are not counted.
-- Only VINs with sequencing enabled count: rooftop teamConfig.sequence_object.auto_sequencing ON = on, OFF = off,
-- else (ENTERPRISE_DEFAULT / none) the enterprise's enterpriseDataNew.sequence_object.is_active.
seqev AS MATERIALIZED (
  SELECT sku_id, ifNull(qc_user_id, '') AS qu
  FROM eventila.image_activity_log
  WHERE created_on >= w_start - INTERVAL 3 DAY AND created_on < w_end + INTERVAL 3 DAY AND _peerdb_is_deleted = 0
    AND sku_id IN (SELECT sku FROM img)
    AND position(ifNull(image_extra_data, ''), 'frame_seq_no') > 0
    AND JSONExtractRaw(ifNull(image_extra_data, ''), 'frame_seq_no') != JSONExtractRaw(ifNull(image_extra_data, ''), 'initial_frame_seq_no')
  GROUP BY sku_id, qu
),
seqfail AS MATERIALIZED (
  SELECT DISTINCT sku_id FROM seqev
  WHERE qu IN (SELECT user_id FROM eventila.user_details WHERE user_id IN (SELECT qu FROM seqev) AND _peerdb_is_deleted = 0
                 AND match(lower(ifNull(email_id, '')), '@spyne\\.(ai|co\\.in)$'))
),
seqteam AS MATERIALIZED (
  SELECT team_id, argMax(JSONExtractString(ifNull(sequence_object, '{}'), 'auto_sequencing'), _version) AS mode, argMax(__deleted, _version) AS del
  FROM spyne_dev.teamConfig WHERE team_id IN (SELECT team FROM img) GROUP BY team_id
),
seqent AS MATERIALIZED (
  SELECT enterprise_id, argMax(JSONExtractBool(ifNull(sequence_object, '{}'), 'is_active'), _version) AS act, argMax(__deleted, _version) AS del
  FROM spyne_dev.enterpriseDataNew WHERE enterprise_id IN (SELECT ent FROM img) GROUP BY enterprise_id
),
reimg AS MATERIALIZED (SELECT image_id, max(act = 'qc_editingtool') AS has_qc, max(act = 're-edit') AS has_man FROM re GROUP BY image_id),
base AS MATERIALIZED (
  SELECT qc.image_id AS image_id, toDate(qc.qc_at + INTERVAL 330 MINUTE) AS d, img.ent AS ent, img.team AS team, img.usr AS usr,
         qc.qc_user AS qcu, ifNull(nullIf(img.cat, ''), 'Unknown') AS cat, ifNull(nullIf(img.tag, ''), '(none)') AS tag,
         multiIf(img.hero AND img.cat IN ('Exterior', 'Exterior_Banner'), 'Hero', img.cat IN ('Exterior', 'Exterior_Banner') AND img.ang IS NOT NULL,
                 toString(intDiv(((assumeNotNull(img.ang) % 360) + 360) % 360, 45) * 45), 'none') AS ab,
         ifNull(nullIf(skvt.src, ''), 'Other') AS src, ifNull(skvt.pat, '') AS pat, ifNull(skvt.dbvt, '') AS dbvt,
         img.sku AS sku, ifNull(skvt.vin, '') AS vin
  FROM qc INNER JOIN img ON img.image_id = qc.image_id LEFT JOIN skvt ON skvt.sku = img.sku
)
SELECT 'f' AS kind, d, ent, team, usr, qcu, cat, tag, ab, src, pat, dbvt, '' AS act, '' AS reason,
       count() AS verified, countIf(r.has_man = 0 AND r.has_qc = 1) AS qc_corr, countIf(r.has_man = 1) AS manual, 0 AS seqf
FROM base LEFT JOIN reimg r ON r.image_id = base.image_id
GROUP BY d, ent, team, usr, qcu, cat, tag, ab, src, pat, dbvt
UNION ALL
-- VIN level (page switch "VIN"): a VIN (SKU) QC'd in the chunk passes only when none of its images was fixed AND (for VINs
-- with sequencing on) no image was reordered by a QC user (user, 2026-11-27). Failures are counted once, in this order:
-- manual = any manual re-edit; qc_corr = a QC-tool fix (no manual); seqf = no image fix but a sequencing error.
-- Day = the VIN's first QC done.
-- `ab` carries the VIN's image-count band here ('1', '2-5', '6-20', '21+'): the page can hide single-image VINs.
SELECT 'v' AS kind, x.vd AS d, x.ve AS ent, x.vtm AS team, x.vu AS usr, x.vq AS qcu, '' AS cat, '' AS tag,
       multiIf(x.vn = 1, '1', x.vn <= 5, '2-5', x.vn <= 20, '6-20', '21+') AS ab, x.vs AS src, x.vp AS pat, x.vv AS dbvt,
       '' AS act, '' AS reason, count() AS verified, countIf(x.fq = 1 AND x.fm = 0) AS qc_corr, countIf(x.fm = 1) AS manual,
       countIf(x.fq = 0 AND x.fm = 0 AND x.vk IN (SELECT sku_id FROM seqfail)
               AND multiIf(t.del = 0 AND t.mode = 'ON', 1, t.del = 0 AND t.mode = 'OFF', 0, ifNull(e.del, 1) = 0 AND e.act = 1, 1, 0) = 1) AS seqf
FROM (SELECT base.sku AS vk, count() AS vn, min(base.d) AS vd, any(base.ent) AS ve, any(base.team) AS vtm, any(base.usr) AS vu, argMin(base.qcu, base.d) AS vq,
             any(base.src) AS vs, any(base.pat) AS vp, any(base.dbvt) AS vv, max(ifNull(r.has_qc, 0)) AS fq, max(ifNull(r.has_man, 0)) AS fm
      FROM base LEFT JOIN reimg AS r ON r.image_id = base.image_id GROUP BY base.sku) AS x
LEFT JOIN seqteam AS t ON t.team_id = x.vtm
LEFT JOIN seqent AS e ON e.enterprise_id = x.ve
GROUP BY d, ent, team, usr, qcu, ab, src, pat, dbvt
UNION ALL
SELECT 's' AS kind, v.sd AS d, v.se AS ent, v.st AS team, v.su AS usr, v.sq AS qcu, '' AS cat, '' AS tag, '' AS ab, v.ss AS src, v.sp AS pat, v.sv AS dbvt,
       '' AS act, '' AS reason, count() AS verified, countIf(v.sk IN (SELECT sku_id FROM seqfail)) AS qc_corr, 0 AS manual, 0 AS seqf
FROM (SELECT base.sku AS sk, min(base.d) AS sd, any(base.ent) AS se, any(base.team) AS st, any(base.usr) AS su, argMin(base.qcu, base.d) AS sq,
             any(base.src) AS ss, any(base.pat) AS sp, any(base.dbvt) AS sv
      FROM base GROUP BY base.sku) AS v
LEFT JOIN seqteam AS t ON t.team_id = v.st
LEFT JOIN seqent AS e ON e.enterprise_id = v.se
WHERE multiIf(t.del = 0 AND t.mode = 'ON', 1, t.del = 0 AND t.mode = 'OFF', 0, ifNull(e.del, 1) = 0 AND e.act = 1, 1, 0) = 1
GROUP BY d, ent, team, usr, qcu, src, pat, dbvt
UNION ALL
SELECT 'r' AS kind, d, ent, team, '' AS usr, '' AS qcu, cat, tag, ab, src, pat, dbvt, re.act AS act, ifNull(nullIf(re.reason, ''), '(blank)') AS reason,
       uniqExact(base.image_id) AS verified, 0 AS qc_corr, 0 AS manual, 0 AS seqf
FROM base INNER JOIN re ON re.image_id = base.image_id
GROUP BY d, ent, team, cat, tag, ab, src, pat, dbvt, act, reason
