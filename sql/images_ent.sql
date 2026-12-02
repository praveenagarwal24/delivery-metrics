-- images_ent: per-enterprise counts behind the Images tab's "Who pulled Fulfilment & SLA down" block.
-- Same SKU logic as images_vin.sql (card 12998 + the 6 h in-progress filter): the WITH ... base part is a copy of
-- images_vin.sql, so the totals here add up to the VIN lane's Fulfilment / SLA numbers. If that part changes, copy it here too.
-- One row per period x region x source x segment x enterprise (only enterprises with SKUs in it). The page sums the
-- rows of the selected regions / sources / segment, so every Images filter applies exactly.
--   total = SKUs received (Fulfilment base), delivered = of those delivered, measured / breached = delivered SKUs
--   with a TAT / with TAT over 6 h (SLA). iss_* = not-delivered SKUs by why they stopped (base.issue).
SELECT sort_group, sort_date, granularity, period, region, source, segment, enterprise_id, enterprise,
       total, delivered, measured, breached, cfg_not_set, vin_push_off,
       iss_no_push, iss_wait_qc, iss_proc_open, iss_failed, iss_done_no_record, iss_not_started, iss_other
FROM (
WITH
toDateTime64('1970-01-01 00:00:00', 6) AS epoch,
toStartOfMonth(today() - INTERVAL 4 MONTH) AS window_start,

ent AS (
    SELECT enterprise_id, version, customer_segment, quality_check
    FROM eventila.enterprise_details FINAL
    WHERE _peerdb_is_deleted = 0
      AND is_active
      AND ifNull(is_test_account, 0) = 0
      AND stage = 'Live'
      AND category = 'Automobile'
      AND enterprise_id NOT IN (   -- Metabase card 13137 (exclude-enterprise-ids-for-tat-calculation-rm), 22 IDs as of 2026-10-07 + 2 Netlook IDs
          '0b4bc56b1', '00d2aafe9', '197d146c4', '18d200080', '28733e36c', '2LA80M7WO',
          '8e2f0d75a', '293e1a285', 'TaD1VC1Ko', '3471c086e', '39b5a5268', 'af5e033aa',
          'c95e31793', 'caae51a38', 'L3X0W7YW6', '74e1ee1ab', '4J8975Z1G', 'f2e953679',
          '1388be747', '4bc9d1ce6', 'bd04077c1', '7KIAEAQQA',
          'fe5ccd957', '891aa976e',  -- added 2026-10-07: Netlook Prod All Image, Netlook Ext QA (not yet in card 13137)
          'c58c32be2', 'f57d27acb'   -- added 2026-10-12: NorthTown Automotive (onboarding batch), Metadome (stale clock-start data)
      )
),

-- rooftop-level filter: a Live enterprise can still have rooftops that are Onboarding / Contracted / New / Churned
-- or flagged as test; only Live, active, non-test rooftops are counted
rooftops AS (
    SELECT team_id
    FROM eventila.enterprise_team_details FINAL
    WHERE _peerdb_is_deleted = 0
      AND stage = 'Live'
      AND is_active
      AND ifNull(is_test_account, 0) = 0
),

-- rooftop (team) level: only Live, active, non-test rooftops, even inside a Live enterprise
live_team AS (
    SELECT team_id
    FROM eventila.enterprise_team_details FINAL
    WHERE _peerdb_is_deleted = 0
      AND is_active
      AND ifNull(is_test_account, 0) = 0
      AND stage = 'Live'
),

sku_raw AS (
    SELECT s.sku_id AS sku_id, s.enterprise_id AS enterprise_id, s.team_id AS team_id, s.dealerVinId AS dealerVinId,
           s.mediaId AS mediaId, s.created_on AS sku_created_at, s.process_start_time AS sku_process_start_time, s.status AS sku_status, s.updated_on AS sku_updated_on, s.crm_status AS sku_crm_status, s.total_frames_no AS total_frames_no,
           e.version AS version, e.customer_segment AS customer_segment, e.quality_check AS qc_flag, multiIf(upper(ifNull(s.source, '')) = 'API', 'API', upper(ifNull(s.source, '')) = 'FTP', 'FTP', upper(ifNull(s.source, '')) = 'APP_IOS', 'iOS App', upper(ifNull(s.source, '')) = 'APP_ANDROID', 'Android App', upper(ifNull(s.source, '')) = 'CONSOLE', 'Console', 'Other') AS source_label
    FROM eventila.ai_sku AS s FINAL
    INNER JOIN ent AS e ON e.enterprise_id = s.enterprise_id
    INNER JOIN live_team AS lt ON lt.team_id = s.team_id
    WHERE s._peerdb_is_deleted = 0
      AND s.team_id IN (SELECT team_id FROM rooftops)    -- rooftop must be Live too
      AND s.created_on >= window_start
      AND ifNull(s.is_hidden, 0) = 0                       -- hidden/deleted SKUs are not counted
      AND NOT (e.version = 'v2' AND toString(s.is_360) IN ('1', 'true'))   -- same rule as model 13147
),

-- V2 media intake: the media is received and pre-processed before the SKU row exists.
-- ~27% of V2 SKUs are created >1 min after medias.processedAt (~10% >1h), so V2 "received"
-- must come from medias, as in model 13147. Same join filters as the model.
media AS (
    SELECT mediaId, dealerVinId, min(processedAt) AS media_processed_at
    FROM media_management.medias FINAL
    WHERE __deleted = 0
      AND status_overallStatus != 'DRAFT'
      AND outputProcessingList_catalog = 1
      AND processedAt IS NOT NULL
      AND mediaId IN (SELECT mediaId FROM sku_raw)
    GROUP BY mediaId, dealerVinId
),

sku AS (
    SELECT r.*,
           md.media_processed_at AS media_processed_at,
           if(r.version = 'v2', ifNull(md.media_processed_at, r.sku_created_at), r.sku_created_at) AS input_received_at
    FROM sku_raw AS r
    LEFT JOIN media AS md ON md.mediaId = r.mediaId AND md.dealerVinId = r.dealerVinId
),

-- One sorted, de-duplicated event array per SKU. arrayDistinct removes PeerDB duplicate
-- versions and the double-written transitions (same second, same old->new status).
ev AS (
    SELECT sku_id,
           arraySort(x -> (x.1, x.4), arrayDistinct(groupArray((created_on, old_status, updated_status, id)))) AS raw
    FROM eventila.sku_activity_log
    WHERE _peerdb_is_deleted = 0
      AND created_on >= window_start
      AND sku_id IN (SELECT sku_id FROM sku_raw)
    GROUP BY sku_id
),

ev2 AS (
    SELECT sku_id,
           -- drop the id now that ordering is fixed, then collapse exact duplicates again
           arrayDistinct(arrayMap(x -> (x.1, x.2, x.3), raw)) AS e
    FROM ev
),

push AS (   -- v2 delivery channel: rooftop feed push (VIN-level, set once)
    SELECT dealerVinId, min(firstPushedAt) AS push_first,
           min(parseDateTime64BestEffortOrNull(firstPushedWithMedia, 3)) AS push_media,
           any(lower(ifNull(condition, ''))) AS inv_condition,   -- new / used: checked against the workflow's inventory filters (2026-11-25)
           any(lower(ifNull(status, ''))) AS inv_status,         -- draft: checked against includeDraft
           any(lower(ifNull(enableOutputPush, ''))) AS inv_push,  -- 'false' = push switched off on this VIN
           max(lastPushedAt) AS push_last   -- re-processed VIN: old firstPushedAt stays, this SKU's push is only here (2026-10-28)   -- first push that carried photos (added 2026-10-23)
    FROM PartnerSystem.rooftopinventories FINAL
    WHERE __deleted = 0    -- every VIN row (not only pushed ones) so condition/status are known; min/max ignore NULLs
      AND dealerVinId IN (SELECT dealerVinId FROM sku_raw)
    GROUP BY dealerVinId
),

pub AS (    -- v1 delivery channel: partner publish (SKU-level)
    SELECT sku_id, min(first_published_at) AS pub_first
    FROM partner.partner_inventories FINAL
    WHERE _peerdb_is_deleted = 0 AND first_published_at IS NOT NULL
      AND sku_id IN (SELECT sku_id FROM sku_raw)
    GROUP BY sku_id
),

-- API delivery channels (all attempts; the first one per stage is selected later).
wl AS (     -- V1 API clients: webhook_logs (sku_id, created_at), split by trigger
    SELECT sku_id,
           groupArrayIf(toDateTime64(created_at, 6), webhook_triggered_on_event = 'webhoook_trigger_qc_done') AS v1_wh_qc,
           groupArrayIf(toDateTime64(created_at, 6), webhook_triggered_on_event = 'webhoook_trigger_ai_done') AS v1_wh_ai,
           -- first successful (2xx) attempt per trigger
           groupArrayIf(toDateTime64(created_at, 6), webhook_triggered_on_event = 'webhoook_trigger_qc_done' AND status BETWEEN 200 AND 299) AS v1_wh_qc_ok,
           groupArrayIf(toDateTime64(created_at, 6), webhook_triggered_on_event = 'webhoook_trigger_ai_done' AND status BETWEEN 200 AND 299) AS v1_wh_ai_ok
    FROM eventila.webhook_logs
    WHERE _peerdb_is_deleted = 0
      AND created_at >= window_start
      AND webhook_triggered_on_event IN ('webhoook_trigger_ai_done', 'webhoook_trigger_qc_done')
      AND sku_id IN (SELECT sku_id FROM sku_raw)
    GROUP BY sku_id
),

wp AS (     -- V2 API clients: webhookPushLogs (dealerVinId, createdAt), image (catalog) events only
    SELECT dealerVinId,
           groupArrayIf(toDateTime64(createdAt, 6), has(eventNames, 'catalogQcDone'))                                    AS v2_wh_qc,
           groupArrayIf(toDateTime64(createdAt, 6), hasAny(eventNames, ['catalogProcessingDone', 'dealer.sync.assets.add'])) AS v2_wh_ai,
           -- first successful (2xx) attempt per event
           groupArrayIf(toDateTime64(createdAt, 6), has(eventNames, 'catalogQcDone')
                 AND JSONExtractInt(resConfig, 'resStatusCode') BETWEEN 200 AND 299)                                AS v2_wh_qc_ok,
           groupArrayIf(toDateTime64(createdAt, 6), hasAny(eventNames, ['catalogProcessingDone', 'dealer.sync.assets.add'])
                 AND JSONExtractInt(resConfig, 'resStatusCode') BETWEEN 200 AND 299)                                AS v2_wh_ai_ok
    FROM `syndication-webhook`.webhookPushLogs
    WHERE __deleted = 0
      AND createdAt >= window_start
      AND hasAny(eventNames, ['catalogQcDone', 'catalogProcessingDone', 'dealer.sync.assets.add'])
      AND dealerVinId IN (SELECT dealerVinId FROM sku_raw)
    GROUP BY dealerVinId
),

ow AS (     -- V2 FTP clients: rooftop has an active output workflow, so a feed push is expected
    SELECT teamId, max(isActive) AS ow_active,
           -- inventory filters of the ACTIVE workflows: 1 = at least one pushes that kind of VIN (2026-11-25, Config not set)
           maxIf(ifNull(JSONExtract(inventoryFilters, 'includeNewCars', 'Nullable(UInt8)'), 1), isActive = 1)  AS ow_new,
           maxIf(ifNull(JSONExtract(inventoryFilters, 'includeUsedCars', 'Nullable(UInt8)'), 1), isActive = 1) AS ow_used,
           maxIf(ifNull(JSONExtract(inventoryFilters, 'includeDraft', 'Nullable(UInt8)'), 1), isActive = 1)    AS ow_draft
    FROM PartnerSystem.outputworkflows FINAL
    WHERE __deleted = 0
      AND teamId IN (SELECT team_id FROM sku_raw)
    GROUP BY teamId
),

-- ---------------- SKU-level timeline ----------------
sku_timeline_a AS (
    SELECT
        s.sku_id AS sku_id, s.enterprise_id AS enterprise_id, s.team_id AS team_id, s.version AS version,
        ifNull(s.customer_segment, 'Unknown') AS customer_segment,
        s.input_received_at AS input_received_at,      -- V2: medias.processedAt (fallback SKU created); V1: SKU created
        s.sku_created_at AS sku_created_at, s.source_label AS source_label,
        s.total_frames_no AS total_frames_no,
        e.e AS events,

        -- delivery cycle starts when processing starts:
        --   V2: medias.processedAt;  V1: ai_sku.process_start_time, which is filled for <1% of V1 SKUs,
        --   so it falls back to the first 'In Progress' event in sku_activity_log (the same moment, ~1 min apart when both exist)
        nullIf(arrayFirst(x -> x.3 = 'In Progress', events).1, epoch)                      AS first_in_progress_at,
        -- V2: processedAt is valid only if it is not after the first 'In Progress' (~2% of V2 SKUs have it
        --     stamped later, i.e. overwritten after processing had started); otherwise use the real processing start
        (s.version = 'v2' AND s.media_processed_at IS NOT NULL
             AND (first_in_progress_at IS NULL OR s.media_processed_at <= first_in_progress_at)) AS v2_processed_at_valid,
        assumeNotNull(ifNull(multiIf(v2_processed_at_valid, s.media_processed_at,
                s.version = 'v2', ifNull(first_in_progress_at, sku_created_at),
                ifNull(s.sku_process_start_time, ifNull(first_in_progress_at, sku_created_at))), sku_created_at)) AS cycle_start,
        multiIf(v2_processed_at_valid, 'medias.processedAt',
                s.version = 'v2' AND first_in_progress_at IS NOT NULL, 'first In Progress event (processedAt missing or stamped late)',
                s.sku_process_start_time IS NOT NULL, 'ai_sku.process_start_time',
                first_in_progress_at IS NOT NULL, 'first In Progress event',
                'SKU created')                                                             AS cycle_start_source,

        s.qc_flag AS qc_flag, s.sku_status AS sku_status, s.sku_updated_on AS sku_updated_on, s.sku_crm_status AS sku_crm_status,
        if(s.qc_flag = 1, 'QC-on', 'QC-off')                                               AS qc_mode,
        -- stage window ends at the first qc_done; QC-off SKUs that never get a qc_done status
        -- (e.g. EDealer, Carsa) end at their first processing Done instead
        arrayFirst(x -> x.3 = 'qc_done' AND x.1 >= cycle_start, events).1                                         AS qd_first,
        if(qd_first > epoch, qd_first, NULL)                                               AS qc_done_at,
        if(qd_first > epoch, qd_first,
           if(s.qc_flag = 0, arrayFirst(x -> x.3 = 'Done', events).1, epoch))              AS qd_raw,

        -- milestones (descriptive; stage TATs below use time-in-state)
        nullIf(arrayFirst(x -> x.3 = 'In Progress' AND x.1 <= qd_raw, events).1, epoch)   AS processing_started_at,
        nullIf(arrayLast(x -> x.3 = 'Done' AND x.1 <= qd_raw, events).1, epoch)           AS processing_completed_at,
        processing_completed_at                                                            AS qc_queued_at,   -- Done -> qc_unassigned is logged at the same second when logged at all
        nullIf(arrayFirst(x -> x.3 = 'qc_assigned' AND x.1 >= ifNull(processing_completed_at, epoch) AND x.1 <= qd_raw, events).1, epoch) AS qc_started_at,

        -- QC path for the first delivery
        arrayFirst(x -> x.3 = 'qc_done' AND x.1 >= cycle_start, events).2                                         AS qd_from,
        multiIf(qc_done_at IS NULL, 'Not QC done',
                qd_from IN ('qc_inprogress', 'qc_assigned'), 'Manual QC',
                qd_from = 'qc_unassigned', 'Bulk QC',
                qd_from IN ('Done', 'In Progress', 'in progress'), 'QC bypassed',
                'Other')                                                                    AS qc_path,

        -- time-in-state segments inside [received, first qc_done]:
        -- segment i = (state, start, end). Before the first event the SKU is in that event's old_status.
        arrayFilter(x -> x.1 < qd_raw, events)                                             AS pre,
        -- 'pre_sku' = V2 time between medias.processedAt and SKU creation (counted as processing queue)
        arrayConcat([('pre_sku', least(cycle_start, sku_created_at)), (ifNull(pre[1].2, 'sku_created'), sku_created_at)],
                    arrayMap(x -> (x.3, x.1), pre))                                        AS st_start,
        arrayPushBack(arrayMap(x -> x.2, arrayPopFront(st_start)), qd_raw)                 AS st_end_ts,
        -- every segment is clipped to start no earlier than cycle_start
        arrayMap((a, b) -> (a.1, greatest(dateDiff('second', greatest(a.2, cycle_start), b), 0)), st_start, st_end_ts) AS seg,
        -- SKUs that waited on input or sat on QC hold before first QC done are excluded from the metrics
        arrayExists(x -> x.2 IN ('Draft', 'yet_to_upload', 'Yet to Upload', 'InsufficientAssets', 'INSUFFICIENTASSETS', 'qc_onhold')
                      OR x.3 IN ('Draft', 'yet_to_upload', 'Yet to Upload', 'InsufficientAssets', 'INSUFFICIENTASSETS', 'qc_onhold'),
                     if(qd_raw > epoch, pre, events)) AS had_input_wait_or_hold,   -- SKUs that never reached an end point: check all events

        arraySum(arrayMap(x -> if(x.1 IN ('pre_sku', 'sku_created', 'Yet to Start', 'Yet To Start', 'Yet to start', 'In Queue', 'reprocess', 'null', 'NONE'), x.2, 0), seg)) AS s_proc_queue,
        arraySum(arrayMap(x -> if(x.1 IN ('Draft', 'yet_to_upload', 'Yet to Upload', 'InsufficientAssets', 'INSUFFICIENTASSETS'), x.2, 0), seg))               AS s_input_wait,
        arraySum(arrayMap(x -> if(x.1 = 'In Progress', x.2, 0), seg))                                                                                      AS s_processing,
        arraySum(arrayMap(x -> if(x.1 IN ('Done', 'qc_unassigned'), x.2, 0), seg))                                                                          AS s_qc_queue,
        arraySum(arrayMap(x -> if(x.1 IN ('qc_assigned', 'qc_inprogress'), x.2, 0), seg))                                                                   AS s_qc_review,
        arraySum(arrayMap(x -> if(x.1 IN ('editing_unassigned', 'editing_assigned', 'editing_started'), x.2, 0), seg))                                     AS s_qc_editing,
        arraySum(arrayMap(x -> if(x.1 = 'qc_onhold', x.2, 0), seg))                                                                                        AS s_qc_hold,
        arraySum(arrayMap(x -> x.2, seg)) - s_proc_queue - s_input_wait - s_processing - s_qc_queue - s_qc_review - s_qc_editing - s_qc_hold             AS s_other,

        -- processed = any event into OR out of Done (some flows log only the exit, e.g. Done -> qc_unassigned)
        arrayExists(x -> x.3 = 'Done' OR x.2 = 'Done', events)                            AS ever_processed,
        -- cycle counters (data-quality flags)
        length(arrayDistinct(arrayMap(x -> x.1, arrayFilter(x -> x.3 = 'Done', pre))))        AS n_processing_runs,
        length(arrayDistinct(arrayMap(x -> x.1, arrayFilter(x -> x.3 = 'qc_assigned', pre)))) AS n_qc_sessions,

        -- QC actually happened: a QC session, or Bulk QC (QC-off SKUs go Done -> qc_done directly)
        (n_qc_sessions > 0 OR qc_path = 'Bulk QC')                                         AS had_qc,
        -- raw delivery-channel inputs, read as plain columns by sku_timeline below (keeps the query tree small)
        -- first webhook of each kind at/after this processing cycle's start (2026-10-28)
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w1.v1_wh_qc)), epoch) AS v1_wh_qc,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w1.v1_wh_ai)), epoch) AS v1_wh_ai,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w1.v1_wh_qc_ok)), epoch) AS v1_wh_qc_ok,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w1.v1_wh_ai_ok)), epoch) AS v1_wh_ai_ok,
        -- first webhook of each kind at/after this processing cycle's start (2026-10-28)
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w2.v2_wh_qc)), epoch) AS v2_wh_qc,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w2.v2_wh_ai)), epoch) AS v2_wh_ai,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w2.v2_wh_qc_ok)), epoch) AS v2_wh_qc_ok,
        nullIf(arrayFirst(t -> t >= cycle_start, arraySort(w2.v2_wh_ai_ok)), epoch) AS v2_wh_ai_ok,
        p.push_first AS push_first, p.push_media AS push_media, p.push_last AS push_last, b.pub_first AS pub_first, o.ow_active AS ow_active,
        o.ow_new AS ow_new, o.ow_used AS ow_used, o.ow_draft AS ow_draft, p.inv_condition AS inv_condition, p.inv_status AS inv_status, p.inv_push AS inv_push
    FROM sku AS s
    LEFT JOIN ev2 AS e ON e.sku_id = s.sku_id
    LEFT JOIN push AS p ON p.dealerVinId = s.dealerVinId
    LEFT JOIN pub AS b ON b.sku_id = s.sku_id
    LEFT JOIN wl AS w1 ON w1.sku_id = s.sku_id
    LEFT JOIN wp AS w2 ON w2.dealerVinId = s.dealerVinId
    LEFT JOIN ow AS o ON o.teamId = s.team_id
),

-- delivery end point per SKU, computed on top of the timeline columns
sku_timeline AS (
    SELECT *,
        -- delivery channels (only pushes from this SKU's start onward; older VIN-level pushes belong to an earlier SKU)
        least(cycle_start, sku_created_at)                                                  AS sku_start,
        -- webhook delivery = first successful (2xx) attempt; if every attempt failed, the first failed attempt
        multiIf(version = 'v1' AND v1_wh_qc_ok >= sku_start, v1_wh_qc_ok,
                version = 'v2' AND v2_wh_qc_ok >= sku_start, v2_wh_qc_ok, NULL)     AS api_qc_ok_at,
        -- QC'd SKU (had a QC session or Bulk QC, and a qc_done): anything sent while it was still in QC is not delivery.
        -- Rule agreed 2026-10-16:  API -> the qc_done webhook (ai_done ignored); no qc_done webhook -> qc_done.
        --                          FTP -> firstPushedAt (V2) / first_published_at (V1) at or after qc_done; none after -> qc_done.
        (had_qc AND qc_done_at IS NOT NULL)                                                 AS qc_rule,
        if(qc_rule, NULL, cycle_start)                                                        AS ai_gate,   -- NULL = ai_done never counts
        multiIf(version = 'v1' AND v1_wh_ai_ok >= ai_gate, v1_wh_ai_ok,
                version = 'v2' AND v2_wh_ai_ok >= ai_gate, v2_wh_ai_ok, NULL)       AS api_ai_ok_at,
        ifNull(api_qc_ok_at,
               multiIf(version = 'v1' AND v1_wh_qc >= sku_start, v1_wh_qc,
                       version = 'v2' AND v2_wh_qc >= sku_start, v2_wh_qc, NULL))   AS api_qc_done_at,
        ifNull(api_ai_ok_at,
               multiIf(version = 'v1' AND v1_wh_ai >= ai_gate, v1_wh_ai,
                       version = 'v2' AND v2_wh_ai >= ai_gate, v2_wh_ai, NULL))     AS api_ai_done_at,
        -- not QC'd: API delivery = the EARLIEST webhook that landed (2xx), qc_done or ai_done; if none succeeded, the earliest
        -- failed attempt (flagged push_failed). QC'd: only the qc_done webhook (api_ai_* are NULL).
        multiIf(api_qc_ok_at IS NULL, api_ai_ok_at, api_ai_ok_at IS NULL, api_qc_ok_at, least(api_qc_ok_at, api_ai_ok_at)) AS api_ok_first_at,
        ifNull(api_ok_first_at, multiIf(api_qc_done_at IS NULL, api_ai_done_at, api_ai_done_at IS NULL, api_qc_done_at,
                                        least(api_qc_done_at, api_ai_done_at)))   AS api_delivered_at,
        multiIf(version = 'v2' AND push_first >= sku_start, push_first,
                version = 'v2' AND push_media >= sku_start, push_media,
                version = 'v2' AND push_last >= sku_start, push_last,     -- VIN pushed earlier for another SKU; this SKU's push (2026-10-28)   -- firstPushedAt was a pre-photo (draft) push (added 2026-10-23)
                version = 'v1' AND pub_first  >= sku_start, pub_first, NULL)          AS ftp_first_at,
        -- push/publish logged before qc_done (stored once, so no later value exists) -> delivered at qc_done, not push-missing
        ifNull(qc_rule AND ftp_first_at < qc_done_at, 0)                                    AS ftp_before_qc_done,
        if(ftp_before_qc_done, NULL, ftp_first_at)                                          AS ftp_delivered_at,
        multiIf(api_delivered_at IS NOT NULL AND ftp_delivered_at IS NOT NULL, least(api_delivered_at, ftp_delivered_at),
                ifNull(api_delivered_at, ftp_delivered_at))                                 AS pushed_at,
        -- V2 rooftop with an active output workflow: a feed push is expected, so QC done alone is not delivery
        (version = 'v2' AND ifNull(ow_active, 0) = 1)                                   AS ftp_push_expected,
        (qc_flag = 1 AND pushed_at IS NULL AND qc_done_at IS NOT NULL AND ftp_push_expected AND NOT ftp_before_qc_done) AS push_missing,
        -- Config not set (2026-11-25): the feed was never meant to push it (new car with includeNewCars false, used car with
        -- includeUsedCars false, draft with includeDraft false). Counted as delivered (Fulfilment), out of SLA / TAT.
        (push_missing AND ((inv_condition = 'new' AND ow_new = 0) OR (inv_condition = 'used' AND ow_used = 0)
                           OR (inv_status = 'draft' AND ow_draft = 0)))                    AS cfg_not_set,
        -- VIN push off (2026-11-25): rooftop pushes, but enableOutputPush is false on the VIN itself. Own bucket, same treatment.
        (push_missing AND NOT cfg_not_set AND inv_push = 'false')                          AS vin_push_off,
        -- INERCIKAR SA no-activity-log SKUs (2026-12-02): created already Done / qc_done with no activity-log rows and no other
        -- delivery evidence -> delivered at processing done = when stamped Done (updated_on within 1 h of creation, else SKU created).
        (enterprise_id = '2d410b1b9' AND sku_status = 'Done' AND ifNull(sku_crm_status, '') = 'qc_done'
            AND empty(events) AND pushed_at IS NULL AND qc_done_at IS NULL)                  AS inercikar_nolog,
        if(sku_updated_on IS NOT NULL AND sku_updated_on <= sku_created_at + INTERVAL 1 HOUR,
           greatest(sku_updated_on, cycle_start), cycle_start)                               AS inercikar_done_at,
        multiIf(inercikar_nolog, 'Done at creation, no activity log (INERCIKAR SA)',
                pushed_at IS NULL, multiIf(qc_done_at IS NULL, 'Not delivered',
                                           ftp_before_qc_done, 'Pushed before QC done (delivered at QC done)',
                                           ftp_push_expected, 'FTP push expected, not pushed',
                                           'No push (QC done = delivered)'),
                pushed_at = ftp_delivered_at, if(version = 'v2', 'Rooftop FTP push', 'Partner publish'),
                pushed_at = api_qc_done_at, 'API webhook (qc_done)',
                'API webhook (ai_done)')                                                    AS delivery_channel,
        -- API delivery where no attempt succeeded (counted as delivered at the first failed attempt)
        (delivery_channel LIKE 'API webhook%'
            AND NOT (ifNull(pushed_at = api_qc_ok_at, 0) OR ifNull(pushed_at = api_ai_ok_at, 0))) AS push_failed,
        multiIf(inercikar_nolog, inercikar_done_at,
                qc_flag = 0,   -- QC-off: push / ai_done webhook, QC done, processing Done (into or out of), else current status Done (2026-10-28)
                coalesce(pushed_at, qc_done_at,
                         nullIf(arrayFirst(x -> (x.3 = 'Done' OR x.2 = 'Done') AND x.1 >= cycle_start, events).1, epoch),
                         if(sku_status = 'Done' AND sku_updated_on >= cycle_start, sku_updated_on, NULL)),
                push_missing, NULL,
                ifNull(pushed_at, qc_done_at))                               AS delivered_at,
        (pushed_at IS NOT NULL AND had_qc AND qc_done_at IS NOT NULL AND pushed_at < qc_done_at) AS delivered_before_qc_done,
        -- delivery stage starts at QC done (QC'd SKUs) or at the last processing Done before the push (QC-off)
        if(had_qc, qc_done_at,
           nullIf(arrayLast(x -> x.3 = 'Done' AND x.1 <= ifNull(pushed_at, qd_raw), events).1, epoch)) AS delivery_stage_start
    FROM sku_timeline_a
),

-- region per rooftop (team) from the studioAi product line; falls back to the enterprise's region
apld_team AS (
    SELECT team_id, any(region) AS team_region
    FROM aggregated_data.aggregated_product_line_details FINAL
    WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND ifNull(region, '') NOT IN ('', 'Unknown')
    GROUP BY team_id
),
apld_ent AS (
    SELECT enterprise_id, any(region) AS ent_region
    FROM aggregated_data.aggregated_product_line_details FINAL
    WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND ifNull(region, '') NOT IN ('', 'Unknown')
    GROUP BY enterprise_id
),

rbg AS (   -- 'Unsupported Vehicle-RBG' re-edits: out of the 6 h SLA (Heavy & Exceptions), 2026-11-24
    SELECT sku_id, max(created_on) AS rbg_at
    FROM eventila.image_reedit
    WHERE created_on >= window_start
      AND _peerdb_is_deleted = 0
      AND image_action = 're-edit'
      AND rejected_comment ILIKE '%Unsupported Vehicle-RBG%'
      AND sku_id IN (SELECT sku_id FROM sku_raw)
    GROUP BY sku_id
),
bulk_swap AS (   -- BulkInputSwap rejections (dealer swapped the input), same population as everything else
    SELECT DISTINCT sku_id
    FROM eventila.image_reedit
    WHERE rejected_comment = 'BulkInputSwap'
      AND sku_id IN (SELECT sku_id FROM sku_raw)
),

-- ---------------- one row per SKU, card-12998 style fields ----------------
base AS (
    SELECT
        t.sku_id                                     AS sku_id,
        t.customer_segment                           AS customer_segment,
        t.team_id                                    AS team_id,
        t.enterprise_id                              AS enterprise_id,
        toStartOfWeek(if(t.version = 'v2', t.cycle_start, t.sku_created_at), 1) AS created_week,   -- V2: clock start (processedAt), V1: SKU created (since 2026-11-02)
        toStartOfMonth(if(t.version = 'v2', t.cycle_start, t.sku_created_at)) AS created_month,   -- V2: clock start, V1: SKU created
        -- day-wise periods (Day-1..Day-7); older SKUs go to one dummy bucket that HAVING drops
        if(if(t.version = 'v2', t.cycle_start, t.sku_created_at) >= today() - 7 AND if(t.version = 'v2', t.cycle_start, t.sku_created_at) < today(),     -- V2: clock start, V1: SKU created
           toDate(if(t.version = 'v2', t.cycle_start, t.sku_created_at)), toDate('1970-01-01')) AS created_day,
        t.cycle_start                                AS received_at,     -- processing start
        t.delivered_at                               AS sentAt,          -- delivery per the agreed channel rules
        t.qc_done_at                                 AS qc_done_at,      -- first qc_done after the clock start (VIN drill-down only; not aggregated)
        if(t.version = 'v2', t.cycle_start, t.sku_created_at) AS bucket_at,   -- the timestamp created_day/week/month bucket on (hourly drill-down only; not aggregated)
        -- one population for fulfilment, SLA and TAT: received for delivery = any evidence of input
        -- (frames recorded, processing started or finished, or delivered). total_frames_no is blank on some
        -- delivered SKUs, and some SKUs with frames never finished processing; each rule alone missed one group.
        (ifNull(t.total_frames_no, 0) >= 1 OR t.ever_processed OR t.first_in_progress_at IS NOT NULL
            OR t.delivered_at IS NOT NULL)          AS has_input,
        t.cfg_not_set                                AS is_cfg,          -- Config not set: delivered for Fulfilment, not in SLA / TAT
        t.vin_push_off                               AS is_vpo,          -- VIN push off: same treatment, own bucket
                -- 2026-12-02: dealer never submitted (Draft) / QC done with no QC-done record -> delivered for Fulfilment, out of SLA / TAT
        (t.delivered_at IS NULL AND t.sku_status IN ('Draft', 'yet_to_upload', 'Yet to Upload', 'InsufficientAssets', 'INSUFFICIENTASSETS')) AS is_draft_open,
        (t.delivered_at IS NULL AND t.sku_status = 'Done' AND ifNull(t.sku_crm_status, '') = 'qc_done' AND t.qc_done_at IS NULL) AS is_qcdone_norec,
        ((t.delivered_at IS NOT NULL AND t.delivered_at >= t.cycle_start) OR is_cfg OR is_vpo OR is_draft_open OR is_qcdone_norec) AS is_delivered,
        -- SLA population = the same SKUs as the fulfilment total, in every period including MTD. An undelivered SKU
        -- received <6 h ago counts as within SLA until its 6 h run out, then as a breach (is_breach below).
        -- Input-wait / QC-hold SKUs are dropped in WHERE.
        ifNull(rb.rbg_at >= t.cycle_start, 0) AS is_rbg,
        (has_input AND is_delivered AND NOT is_rbg AND NOT is_cfg AND NOT is_vpo AND NOT is_draft_open AND NOT is_qcdone_norec) AS sla_eligible,   -- SLA counts delivered SKUs only (= TAT population), agreed 2026-10-21
        (sla_eligible AND (
             (is_delivered AND dateDiff('second', received_at, sentAt) > 6 * 3600)
          OR (NOT is_delivered AND received_at + INTERVAL 6 HOUR <= now())))  AS is_breach,
        if(sla_eligible AND is_delivered, dateDiff('second', received_at, sentAt) / 3600.0, NULL) AS tat_hrs,
        (bs.sku_id IS NOT NULL)                      AS is_bulk_swap,
        (t.push_missing AND NOT t.cfg_not_set AND NOT t.vin_push_off) AS push_missing,
        t.push_failed                                AS push_failed,
        t.source_label AS source,
        coalesce(nullIf(at.team_region, ''), nullIf(ae.ent_region, ''), 'Unknown') AS region,
        -- why a received SKU is not delivered (first match wins); '' for delivered SKUs
        multiIf(NOT has_input OR is_delivered, '',
                t.push_missing, 'QC done, feed never pushed',
                t.sku_status = 'Failed', 'Processing failed',
                t.sku_status IN ('In Progress', 'in progress'), 'Processing not finished',
                t.qc_flag = 1 AND t.ever_processed AND t.qc_done_at IS NULL, 'Processed, waiting in QC',
                t.sku_status = 'Done' AND NOT t.ever_processed, 'Marked Done, no processing/QC record',
                t.sku_status IN ('Yet to Start', 'Yet To Start', 'Yet to start', 'In Queue', 'Draft', 'yet_to_upload', 'Yet to Upload'), 'Not started',
                'Other')                     AS issue,
        -- why a Config-not-set VIN is not pushed (VIN list only)
        if(t.vin_push_off, 'VIN push off · enableOutputPush = false', if(NOT t.cfg_not_set, '', multiIf(t.inv_condition = 'new' AND t.ow_new = 0, 'New car · includeNewCars = false',
                                          t.inv_condition = 'used' AND t.ow_used = 0, 'Used car · includeUsedCars = false',
                                          'Draft · includeDraft = false'))) AS cfg_reason
    FROM sku_timeline AS t
    LEFT JOIN bulk_swap AS bs ON bs.sku_id = t.sku_id
    LEFT JOIN rbg AS rb ON rb.sku_id = t.sku_id
    LEFT JOIN apld_team AS at ON at.team_id = t.team_id
    LEFT JOIN apld_ent AS ae ON ae.enterprise_id = t.enterprise_id
    WHERE NOT t.had_input_wait_or_hold
      -- live refresh (2026-10-29): a SKU still inside its 6 h window and not delivered yet isn't counted until the window
      -- closes, so an early refresh doesn't read it as a fulfilment miss
      AND ((t.delivered_at IS NOT NULL AND t.delivered_at >= t.cycle_start)
           OR NOT ifNull(t.cycle_start > now() - INTERVAL 6 HOUR, 0))
),
ent_name AS (
    SELECT enterprise_id, any(name) AS enterprise
    FROM eventila.enterprise_details FINAL
    WHERE _peerdb_is_deleted = 0 AND enterprise_id IN (SELECT enterprise_id FROM ent)
    GROUP BY enterprise_id
),

rt_name AS (
    SELECT team_id, any(team_name) AS rooftop
    FROM eventila.enterprise_team_details FINAL
    WHERE _peerdb_is_deleted = 0 AND team_id IN (SELECT team_id FROM rooftops)
    GROUP BY team_id
),

-- grouping sets: week (sort_group 0), month (sort_group 1), day (sort_group 2); periods as in images_vin.sql
by_ent AS (
    SELECT
        multiIf(grouping(created_week) = 0, 0, grouping(created_month) = 0, 1, 2)         AS sort_group,
        multiIf(grouping(created_week) = 0, toDate(created_week),
                grouping(created_month) = 0, toDate(created_month),
                created_day)                                                               AS sort_date,
        multiIf(grouping(created_week) = 0, 'week', grouping(created_month) = 0, 'month', 'day') AS granularity,
        multiIf(grouping(created_week) = 0,
                    concat('W-', toString(dateDiff('week', created_week, toStartOfWeek(today(), 1)))),
                grouping(created_month) = 0,
                    if(created_month = toStartOfMonth(today()), 'MTD',
                       concat('M-', toString(dateDiff('month', created_month, toStartOfMonth(today()))))),
                concat('Day-', toString(dateDiff('day', created_day, today()))))           AS period,
        region, source, ifNull(customer_segment, 'Unknown') AS segment, enterprise_id,
        countIf(has_input) AS total, countIf(has_input AND is_delivered) AS delivered,
        countIf(tat_hrs IS NOT NULL) AS measured, countIf(tat_hrs > 6) AS breached,
        countIf(has_input AND is_cfg) AS cfg_not_set,   -- Config not set VINs (already inside delivered)
        countIf(has_input AND is_vpo) AS vin_push_off,  -- VIN push off VINs (already inside delivered)
        -- rooftops behind those VINs: "name<TAB>count" lines (team name, team_id if unnamed)
        arrayStringConcat(arrayMap((k, v) -> concat(k, '\t', toString(v)),
            (sumMapIf([if(ifNull(rt.rooftop, '') = '', base.team_id, rt.rooftop)], [toUInt64(1)], has_input AND is_cfg) AS cfg_m).1, cfg_m.2), '\n') AS cfg_rooftops,
        arrayStringConcat(arrayMap((k, v) -> concat(k, '\t', toString(v)),
            (sumMapIf([if(ifNull(rt.rooftop, '') = '', base.team_id, rt.rooftop)], [toUInt64(1)], has_input AND is_vpo) AS vpo_m).1, vpo_m.2), '\n') AS vpo_rooftops,
        countIf(issue = 'QC done, feed never pushed') AS iss_no_push,
        countIf(issue = 'Processed, waiting in QC') AS iss_wait_qc,
        countIf(issue = 'Processing not finished') AS iss_proc_open,
        countIf(issue = 'Processing failed') AS iss_failed,
        countIf(issue = 'Marked Done, no processing/QC record') AS iss_done_no_record,
        countIf(issue = 'Not started') AS iss_not_started,
        countIf(issue = 'Other') AS iss_other
    FROM base
    LEFT JOIN rt_name AS rt ON rt.team_id = base.team_id
    GROUP BY GROUPING SETS ((created_week, region, source, customer_segment, enterprise_id),
                            (created_month, region, source, customer_segment, enterprise_id),
                            (created_day, region, source, customer_segment, enterprise_id))
    HAVING ((grouping(created_week) = 0
             AND created_week >= toStartOfWeek(today(), 1) - INTERVAL 4 WEEK
             AND created_week <  toStartOfWeek(today(), 1))                     -- complete weeks only
         OR (grouping(created_month) = 0
             AND created_month >= addMonths(toStartOfMonth(today()), -4))
         OR (grouping(created_day) = 0
             AND created_day >= today() - 7
             AND created_day <  today()))                                       -- last 7 complete days
       AND (total > 0 OR measured > 0)
)
SELECT b.*, ifNull(n.enterprise, b.enterprise_id) AS enterprise
FROM by_ent AS b
LEFT JOIN ent_name AS n ON n.enterprise_id = b.enterprise_id
)
ORDER BY sort_group ASC, sort_date DESC, segment ASC, enterprise ASC
