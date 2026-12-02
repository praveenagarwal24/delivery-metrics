-- images_pipeline: from Metabase card 13272. 2026-11-17: periods widened here to match images_vin (weeks, months, days over
-- the same 4-month window) so the dashboard block follows the Daily/Weekly/Monthly switch; the card still has W-1..W-4 + L4W.
-- Image delivery PIPELINE BREAKDOWN (VIN/SKU level), same periods as images_vin (2026-11-17, was last 4 weeks + L4W):
-- every complete week W-n, MTD + M-1..M-4, and the last 7 complete days Day-1 (yesterday) .. Day-7 (same logic, same population).
-- Same population and clock as card 12998: every measured SKU is exactly one of 12998's TAT SKUs
-- (Live enterprise + rooftop, has input, delivered, no input-wait / QC hold). e2e_n / e2e P95 / P99 = 12998 tat_measured / P95 / P99.
-- Per SKU the six stages add up to End-to-End TAT exactly:
--   processing start -> [Processing Queue] -> [Processing] -> [QC Queue] -> [QC Review incl. rework] -> handoff -> [Publishing] -> delivery
--   handoff  = first qc_done (QC'd SKUs) or last processing Done before delivery (QC-off); clipped to delivery.
--   delivery = the end point for the SKU's input source: API webhook (qc_done, else ai_done), rooftop FTP push (V2) /
--              partner publish (V1), earliest channel wins; no push channel -> qc_done (Publishing = 0).
--              QC'd SKUs: nothing sent before qc_done counts. API = qc_done webhook (else qc_done); FTP = push at/after qc_done (else qc_done).
--   Time before the handoff in any other state goes to 'Other' so the split always sums to 100%.
-- Stage percentiles are over the SKUs the stage applies to (QC stages: QC'd SKUs; Publishing: pushed SKUs);
-- share_pct = stage hours / End-to-End hours over all measured SKUs.
-- One row per period x segment (All + Ent/Mid/Resellers/SMB) x region_set (same keys as card 12998).
SELECT * FROM (
WITH
toDateTime64('1970-01-01 00:00:00', 6) AS epoch,
toStartOfMonth(today() - INTERVAL 4 MONTH) AS window_start,   -- same window as images_vin (MTD + M-1..M-4, every complete week in it, Day-1..Day-7)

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
           e.version AS version, e.customer_segment AS customer_segment, e.quality_check AS qc_flag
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
           max(lastPushedAt) AS push_last   -- re-processed VIN: old firstPushedAt stays, this SKU's push is only here (2026-10-28)   -- first push that carried photos (added 2026-10-23)
    FROM PartnerSystem.rooftopinventories FINAL
    WHERE __deleted = 0 AND (firstPushedAt IS NOT NULL OR firstPushedWithMedia IS NOT NULL OR lastPushedAt IS NOT NULL)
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
    SELECT teamId, max(isActive) AS ow_active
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
        s.sku_created_at AS sku_created_at,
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
        p.push_first AS push_first, p.push_media AS push_media, p.push_last AS push_last, b.pub_first AS pub_first, o.ow_active AS ow_active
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

-- ---------------- per SKU: six stages that add up to End-to-End ----------------
pipe AS (
    SELECT
        concat('W-', toString(dateDiff('week', toStartOfWeek(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at)), 1), toStartOfWeek(today(), 1)))) AS week_label,
        (if(t.version = 'v2', t.cycle_start, t.sku_created_at) < toStartOfWeek(today(), 1)
         AND toStartOfWeek(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at)), 1) >= window_start) AS in_complete_week,     -- weeks: complete weeks only, and only weeks wholly inside the window
        if(toStartOfMonth(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at))) = toStartOfMonth(today()), 'MTD',
           concat('M-', toString(dateDiff('month', toStartOfMonth(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at))), toStartOfMonth(today()))))) AS month_label,   -- same labels as images_vin
        if(toDate(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at))) >= today() - 7,
           concat('Day-', toString(dateDiff('day', toDate(if(t.version = 'v2', assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at))), today()))), '') AS day_label,   -- Day-1 = yesterday .. Day-7
        t.customer_segment AS customer_segment,
        coalesce(nullIf(at.team_region, ''), nullIf(ae.ent_region, ''), 'Unknown') AS region,
        t.delivery_channel AS delivery_channel,
        t.had_qc AS had_qc,
        (t.n_qc_sessions > 0) AS had_review,
        (t.pushed_at IS NOT NULL) AS pushed,
        dateDiff('second', assumeNotNull(t.cycle_start), assumeNotNull(t.delivered_at)) AS sec_e2e,
        -- handoff to publishing, clipped into [processing start, delivery]
        if(t.delivery_stage_start IS NULL OR t.delivery_stage_start > assumeNotNull(t.delivered_at), assumeNotNull(t.delivered_at),
           greatest(t.delivery_stage_start, assumeNotNull(t.cycle_start))) AS h_end,
        arrayFilter(x -> x.1 < h_end, t.events) AS evp,
        arrayConcat([('pre_sku', least(assumeNotNull(t.cycle_start), assumeNotNull(t.sku_created_at))), (ifNull(evp[1].2, 'sku_created'), assumeNotNull(t.sku_created_at))],
                    arrayMap(x -> (x.3, x.1), evp)) AS st_start,
        arrayPushBack(arrayMap(x -> x.2, arrayPopFront(st_start)), h_end) AS st_end,
        arrayMap((a, b) -> (a.1, greatest(ifNull(dateDiff('second', greatest(a.2, assumeNotNull(t.cycle_start)), least(b, h_end)), 0), 0)), st_start, st_end) AS seg,
        arraySum(arrayMap(x -> if(x.1 IN ('pre_sku', 'sku_created', 'Yet to Start', 'Yet To Start', 'Yet to start', 'In Queue', 'reprocess', 'null', 'NONE'), x.2, 0), seg)) AS sec_pq,
        arraySum(arrayMap(x -> if(x.1 IN ('In Progress', 'in progress'), x.2, 0), seg)) AS sec_proc,
        if(t.had_qc, arraySum(arrayMap(x -> if(x.1 IN ('Done', 'qc_unassigned'), x.2, 0), seg)), 0) AS sec_qcq,
        arraySum(arrayMap(x -> if(x.1 IN ('qc_assigned', 'qc_inprogress', 'editing_unassigned', 'editing_assigned', 'editing_started'), x.2, 0), seg)) AS sec_qcr,
        dateDiff('second', h_end, assumeNotNull(t.delivered_at)) AS sec_pub,
        sec_e2e - sec_pq - sec_proc - sec_qcq - sec_qcr - sec_pub AS sec_other
    FROM sku_timeline AS t
    LEFT JOIN apld_team AS at ON at.team_id = t.team_id
    LEFT JOIN apld_ent AS ae ON ae.enterprise_id = t.enterprise_id
    WHERE NOT t.had_input_wait_or_hold                                   -- 12998 base filter
      AND t.delivered_at IS NOT NULL AND t.delivered_at >= t.cycle_start -- 12998 is_delivered (delivered implies has_input)
      AND if(t.version = 'v2', t.cycle_start, t.sku_created_at) >= window_start    -- V2: clock start, V1: SKU created (was the last 4 weeks)
      AND if(t.version = 'v2', t.cycle_start, t.sku_created_at) <  today()                                    -- complete days (weeks gated by in_complete_week)
),

universe AS (
    SELECT arraySort(arrayDistinct(arrayPushBack(groupArray(region), 'Unknown'))) AS regs
    FROM aggregated_data.aggregated_product_line_details FINAL
    WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND ifNull(region, '') NOT IN ('', 'Unknown')
),
region_sets AS (
    SELECT region, groupArray(set_key) AS set_keys
    FROM (
        SELECT arrayFilter((r, i) -> bitTest(m, i - 1), regs, arrayEnumerate(regs)) AS rs,
               arrayStringConcat(rs, ',') AS set_key,
               arrayJoin(rs) AS region
        FROM universe
        ARRAY JOIN range(1, toUInt32(pow(2, length(regs)))) AS m
    )
    GROUP BY region
),

-- step 1: period x segment x region; sums are additive, percentiles kept as exact quantile states
by_region AS (
    SELECT period, segment, region,
        count() AS n_e2e, countIf(had_qc) AS n_qcq, countIf(had_review) AS n_qcr, countIf(pushed) AS n_pub,
        countIf(delivery_channel IN ('Rooftop FTP push', 'Partner publish')) AS n_ch_ftp,
        countIf(delivery_channel LIKE 'API webhook%') AS n_ch_api,
        countIf(delivery_channel = 'No push (QC done = delivered)') AS n_ch_qcdone,
        sum(sec_e2e) AS s_e2e, sum(sec_pq) AS s_pq, sum(sec_proc) AS s_proc, sum(sec_qcq) AS s_qcq,
        sum(sec_qcr) AS s_qcr, sum(sec_pub) AS s_pub, sum(sec_other) AS s_other,
        sumIf(sec_pub, delivery_channel IN ('Rooftop FTP push', 'Partner publish')) AS s_pub_ftp,
        sumIf(sec_pub, delivery_channel LIKE 'API webhook%') AS s_pub_api,
        quantilesExactState(0.9, 0.95, 0.99)(sec_e2e / 3600.0) AS q_e2e,
        quantilesExactState(0.9, 0.95, 0.99)(sec_pq / 3600.0) AS q_pq,
        quantilesExactState(0.9, 0.95, 0.99)(sec_proc / 3600.0) AS q_proc,
        quantilesExactState(0.9, 0.95, 0.99)(if(had_qc, sec_qcq / 3600.0, NULL)) AS q_qcq,
        quantilesExactState(0.9, 0.95, 0.99)(if(had_review, sec_qcr / 3600.0, NULL)) AS q_qcr,
        quantilesExactState(0.9, 0.95, 0.99)(if(pushed, sec_pub / 3600.0, NULL)) AS q_pub,
        quantilesExactState(0.9, 0.95, 0.99)(if(delivery_channel IN ('Rooftop FTP push', 'Partner publish'), sec_pub / 3600.0, NULL)) AS q_pub_ftp,
        quantilesExactState(0.9, 0.95, 0.99)(if(delivery_channel LIKE 'API webhook%', sec_pub / 3600.0, NULL)) AS q_pub_api
    FROM pipe
    -- was: ARRAY JOIN [week_label, 'L4W'] AS period
    -- 2026-11-17: follows the dashboard's Daily / Weekly / Monthly switch (was W-1..W-4 + 'L4W' + days)
    ARRAY JOIN arrayFilter(x -> x != '', [if(in_complete_week, week_label, ''),
                                          month_label,
                                          day_label]) AS period
    ARRAY JOIN if(customer_segment IN ('Ent', 'Mid', 'Resellers', 'SMB'), ['All', customer_segment], ['All']) AS segment
    GROUP BY period, segment, region
),

-- step 2: each region row feeds every set containing it
grouped AS (
    SELECT period, segment, set_key AS region_set,
        sum(n_e2e) AS e2e_n, sum(n_qcq) AS qc_queue_n, sum(n_qcr) AS qc_review_n, sum(n_pub) AS publishing_n,
        sum(n_ch_ftp) AS delivered_ftp_n, sum(n_ch_api) AS delivered_api_n, sum(n_ch_qcdone) AS delivered_qc_done_n,
        quantilesExactMerge(0.9, 0.95, 0.99)(q_pq) AS a_pq, quantilesExactMerge(0.9, 0.95, 0.99)(q_proc) AS a_proc,
        quantilesExactMerge(0.9, 0.95, 0.99)(q_qcq) AS a_qcq, quantilesExactMerge(0.9, 0.95, 0.99)(q_qcr) AS a_qcr,
        quantilesExactMerge(0.9, 0.95, 0.99)(q_pub) AS a_pub, quantilesExactMerge(0.9, 0.95, 0.99)(q_e2e) AS a_e2e,
        quantilesExactMerge(0.9, 0.95, 0.99)(q_pub_ftp) AS a_pub_ftp, quantilesExactMerge(0.9, 0.95, 0.99)(q_pub_api) AS a_pub_api,
        sum(s_e2e) AS t_e2e, sum(s_pq) AS t_pq, sum(s_proc) AS t_proc, sum(s_qcq) AS t_qcq, sum(s_qcr) AS t_qcr,
        sum(s_pub) AS t_pub, sum(s_other) AS t_other, sum(s_pub_ftp) AS t_pub_ftp, sum(s_pub_api) AS t_pub_api
    FROM by_region
    INNER JOIN region_sets USING (region)
    ARRAY JOIN set_keys AS set_key
    GROUP BY period, segment, set_key
)
SELECT
    multiIf(period LIKE 'W-%', 0, period LIKE 'Day-%', 2, 1) AS sort_group, period, segment, region_set,
    e2e_n, delivered_ftp_n, delivered_api_n, delivered_qc_done_n,
    round(a_pq[1], 2) AS proc_queue_p90_hrs, round(a_pq[2], 2) AS proc_queue_p95_hrs, round(a_pq[3], 2) AS proc_queue_p99_hrs,
    round(t_pq / 3600.0 / nullIf(e2e_n, 0), 2) AS proc_queue_avg_hrs, round(100.0 * t_pq / nullIf(t_e2e, 0), 1) AS proc_queue_share_pct,
    round(a_proc[1], 2) AS processing_p90_hrs, round(a_proc[2], 2) AS processing_p95_hrs, round(a_proc[3], 2) AS processing_p99_hrs,
    round(t_proc / 3600.0 / nullIf(e2e_n, 0), 2) AS processing_avg_hrs, round(100.0 * t_proc / nullIf(t_e2e, 0), 1) AS processing_share_pct,
    qc_queue_n,
    if(qc_queue_n = 0, NULL, round(a_qcq[1], 2)) AS qc_queue_p90_hrs, if(qc_queue_n = 0, NULL, round(a_qcq[2], 2)) AS qc_queue_p95_hrs,
    if(qc_queue_n = 0, NULL, round(a_qcq[3], 2)) AS qc_queue_p99_hrs,
    round(t_qcq / 3600.0 / nullIf(qc_queue_n, 0), 2) AS qc_queue_avg_hrs, round(100.0 * t_qcq / nullIf(t_e2e, 0), 1) AS qc_queue_share_pct,
    qc_review_n,
    if(qc_review_n = 0, NULL, round(a_qcr[1], 2)) AS qc_review_p90_hrs, if(qc_review_n = 0, NULL, round(a_qcr[2], 2)) AS qc_review_p95_hrs,
    if(qc_review_n = 0, NULL, round(a_qcr[3], 2)) AS qc_review_p99_hrs,
    round(t_qcr / 3600.0 / nullIf(qc_review_n, 0), 2) AS qc_review_avg_hrs, round(100.0 * t_qcr / nullIf(t_e2e, 0), 1) AS qc_review_share_pct,
    publishing_n,
    if(publishing_n = 0, NULL, round(a_pub[1], 2)) AS publishing_p90_hrs, if(publishing_n = 0, NULL, round(a_pub[2], 2)) AS publishing_p95_hrs,
    if(publishing_n = 0, NULL, round(a_pub[3], 2)) AS publishing_p99_hrs,
    round(t_pub / 3600.0 / nullIf(publishing_n, 0), 2) AS publishing_avg_hrs, round(100.0 * t_pub / nullIf(t_e2e, 0), 1) AS publishing_share_pct,
    if(delivered_ftp_n = 0, NULL, round(a_pub_ftp[2], 2)) AS publishing_ftp_p95_hrs, if(delivered_ftp_n = 0, NULL, round(a_pub_ftp[3], 2)) AS publishing_ftp_p99_hrs,
    round(t_pub_ftp / 3600.0 / nullIf(delivered_ftp_n, 0), 2) AS publishing_ftp_avg_hrs,
    if(delivered_api_n = 0, NULL, round(a_pub_api[2], 2)) AS publishing_api_p95_hrs, if(delivered_api_n = 0, NULL, round(a_pub_api[3], 2)) AS publishing_api_p99_hrs,
    round(t_pub_api / 3600.0 / nullIf(delivered_api_n, 0), 2) AS publishing_api_avg_hrs,
    round(t_other / 3600.0 / nullIf(e2e_n, 0), 2) AS other_avg_hrs, round(100.0 * t_other / nullIf(t_e2e, 0), 1) AS other_share_pct,
    if(e2e_n = 0, NULL, round(a_e2e[1], 2)) AS e2e_p90_hrs, if(e2e_n = 0, NULL, round(a_e2e[2], 2)) AS e2e_p95_hrs,
    if(e2e_n = 0, NULL, round(a_e2e[3], 2)) AS e2e_p99_hrs, round(t_e2e / 3600.0 / nullIf(e2e_n, 0), 2) AS e2e_avg_hrs
FROM grouped
)
ORDER BY sort_group, period, segment, region_set
-- (Metabase card ends with SETTINGS join_use_nulls = 1; dropped here: same result, and a read-only ClickHouse user may not change settings)