-- Step 1: Filtered video_qc_logs with required date range
WITH video_qc_logs_filtered AS (
    SELECT video_id, created_on, qc_user_id, updated_status, old_status, meta
    FROM video.video_qc_logs
    WHERE {{created_on}}
)

-- Step 2: QC events = first-pass review where a mistake was found & corrected (meta saved).
-- Dedup by (video_id, qc_user_id, day): same video saved 2-3x by the same user on the
-- same day counts as ONE QC action, not N.
, QC_Events AS (
    SELECT
        video_id,
        qc_user_id,
        toDate(addMinutes(created_on, 330)) AS qc_day,
        min(addMinutes(created_on, 330)) AS event_time
    FROM video_qc_logs_filtered
    WHERE old_status = 'qc_inprogress'
      AND updated_status = 'qc_unassigned'
      AND meta <> ''
    GROUP BY video_id, qc_user_id, qc_day
)

-- Step 3: ReQC events = the approval pass that finally marks the video qc_done.
-- This covers BOTH "clean on first look" (single pass, no prior reject) and
-- "approved after correction" (prior QC_Event exists for the same video).
-- NOTE: no dependency on video.verified_status -- the log transition itself
-- is the source of truth, so reprocessed/re-priced videos no longer get
-- dropped just because their *current* status isn't 'verified'.
, ReQC_Events AS (
    SELECT
        video_id,
        qc_user_id,
        toDate(addMinutes(created_on, 330)) AS qc_day,
        min(addMinutes(created_on, 330)) AS event_time
    FROM video_qc_logs_filtered
    WHERE old_status = 'qc_inprogress'
      AND updated_status = 'qc_done'
    GROUP BY video_id, qc_user_id, qc_day
)

-- Step 4: Union both types, one row per (video, qc_user, day, type) -- already deduped
, Combined AS (
    SELECT video_id, qc_user_id, qc_day, event_time, 'QC' AS Type, @@N|video.qc_min|qc_day|raw@@ AS Sum_Target FROM QC_Events
    UNION ALL
    SELECT video_id, qc_user_id, qc_day, event_time, 'ReQC' AS Type, @@N|video.reqc_min|qc_day|raw@@ AS Sum_Target FROM ReQC_Events
)

-- Step 5: Enrich with video/enterprise/user info
, Enriched AS (
    SELECT
        c.video_id AS qc_video_id,
        c.qc_day,
        dateTrunc('hour', c.event_time) AS Hourly_Date,
        'Video' AS Product,
        'Auto' AS Vertical,
        c.Type,
        CASE
            WHEN ed.name IN ('SPYNE', 'Spyne Operations') THEN 'DEMO'
            ELSE ed.name
        END AS enterprise,
        ed.customer_segment AS Dealer_type,
        ud.email_id AS qc,
        c.Sum_Target
    FROM Combined c
    LEFT JOIN video.video v
        ON c.video_id = v.video_id
    LEFT JOIN eventila.enterprise_details ed
        ON ed.enterprise_id = v.enterprise_id
    LEFT JOIN eventila.user_details ud
        ON c.qc_user_id = ud.user_id
)

-- Step 6: Final select with Total at top, video_id-wise (one row per distinct
-- video/user/day/type, matching how the original row-per-video output looked)
SELECT
    NULL AS qc_day,
    NULL AS Hourly_Date,
    NULL AS Product,
    NULL AS Vertical,
    'Total' AS Type,
    NULL AS enterprise,
    NULL AS Dealer_type,
    NULL AS qc,
    NULL AS video_id,
    count(*) AS qc_done,
    0 AS Tool_Count,
    sum(e.Sum_Target) AS Sum_Target
FROM Enriched e
LEFT JOIN eventila.user_details ud
    ON e.qc = ud.email_id
WHERE {{user_details.email_id}}

UNION ALL

SELECT
    e.qc_day,
    e.Hourly_Date,
    e.Product,
    e.Vertical,
    e.Type,
    e.enterprise,
    e.Dealer_type,
    e.qc,
    e.qc_video_id AS video_id,
    1 AS qc_done,
    0 AS Tool_Count,
    e.Sum_Target
FROM Enriched e
LEFT JOIN eventila.user_details ud
    ON e.qc = ud.email_id
WHERE {{user_details.email_id}}

ORDER BY qc_day, Sum_Target DESC
