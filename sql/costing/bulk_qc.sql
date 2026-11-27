-- Bulk QC efficiency for the Daily_Production_Costing sheet ('output' tab, via /costing/bulk-qc.csv; see costing.js).
-- Same 14 columns as the other *_v2_dealer_wise_tool_wise[RM] cards. One row per IST hour x QC x enterprise x team.
-- Source: quality_check.bulk_qc_image (one row per image QC'd in bulk, with its SKU), ACCEPTED or REJECTED, by
-- bulk_qc_time. Team = the SKU's team (eventila.ai_sku), team name as in card 10684. SKU_Count = distinct SKUs.
-- A few bulk assignments have no image rows (19 Nov: 166 images, 25 Nov: 999; 0.3% of November). So each QC's daily
-- total still matches bulk_qc_assignment, the gap goes in one extra row per QC and day: Enterprise UNKNOWN, NO_TEAM.
-- Efficiency = images x 0.32 min (same rate as card 13015). {{DAY}} = the IST day (costing.js; yesterday by default).
WITH
img AS (
    SELECT
        dateTrunc('hour', bulk_qc_time + toIntervalMinute(330)) AS Hourly_Date,
        assigned_to,
        ifNull(enterprise_id, '') AS enterprise_id,
        sku_id
    FROM quality_check.bulk_qc_image FINAL
    WHERE _peerdb_is_deleted = 0
      AND bulk_qc_status IN ('ACCEPTED', 'REJECTED')
      AND bulk_qc_time >= toDateTime({{DAY}}) - INTERVAL 1 DAY
      AND bulk_qc_time < toDateTime({{DAY}}) + INTERVAL 2 DAY
      AND toDate(bulk_qc_time + toIntervalMinute(330)) = {{DAY}}
),
asg AS (
    SELECT assigned_to, sum(assigned_images) AS n, max(dateTrunc('hour', closed_at + toIntervalMinute(330))) AS last_hour
    FROM quality_check.bulk_qc_assignment FINAL
    WHERE status = 'SUCCESS'
      AND _peerdb_is_deleted = 0
      AND closed_at >= toDateTime({{DAY}}) - INTERVAL 1 DAY
      AND closed_at < toDateTime({{DAY}}) + INTERVAL 2 DAY
      AND toDate(closed_at + toIntervalMinute(330)) = {{DAY}}
    GROUP BY assigned_to
),
sku_team AS (
    SELECT sku_id, anyLast(team_id) AS team_id
    FROM eventila.ai_sku
    WHERE sku_id IN (SELECT sku_id FROM img)
    GROUP BY sku_id
),
team_map AS (
    SELECT team_id, anyLast(team_name) AS team_name
    FROM aggregated_data.aggregated_product_line_details
    WHERE team_id IN (SELECT team_id FROM sku_team) AND team_id != ''
    GROUP BY team_id
),
rows AS (
    SELECT
        i.Hourly_Date AS Hourly_Date,
        i.assigned_to AS assigned_to,
        i.enterprise_id AS Enterprise_id,
        if(st.team_id = '' OR isNull(st.team_id), 'NO_TEAM', st.team_id) AS Team_id,
        if(tm.team_name = '' OR isNull(tm.team_name), 'UNKNOWN_TEAM', tm.team_name) AS Team_Name,
        uniqExact(i.sku_id) AS SKU_Count,
        count() AS Images
    FROM img i
    LEFT JOIN sku_team st ON st.sku_id = i.sku_id
    LEFT JOIN team_map tm ON tm.team_id = st.team_id
    GROUP BY Hourly_Date, assigned_to, Enterprise_id, Team_id, Team_Name
),
gap AS (                                              -- assignment images with no image rows, per QC
    SELECT a.last_hour AS Hourly_Date, a.assigned_to AS assigned_to, '' AS Enterprise_id,
           'NO_TEAM' AS Team_id, 'NO_TEAM' AS Team_Name, toUInt64(0) AS SKU_Count, toUInt64(a.n - ifNull(r.n, 0)) AS Images
    FROM asg a
    LEFT JOIN (SELECT assigned_to, sum(Images) AS n FROM rows GROUP BY assigned_to) r ON r.assigned_to = a.assigned_to
    WHERE a.n > ifNull(r.n, 0)
),
allrows AS (
    SELECT * FROM rows
    UNION ALL
    SELECT * FROM gap
),
ents AS (
    SELECT enterprise_id, any(name) AS name, any(account_type) AS account_type, any(account_sub_type) AS account_sub_type
    FROM eventila.enterprise_details
    WHERE enterprise_id IN (SELECT Enterprise_id FROM allrows)
    GROUP BY enterprise_id
),
users AS (
    SELECT user_id, any(email_id) AS email_id
    FROM eventila.user_details
    WHERE user_id IN (SELECT assigned_to FROM allrows)
    GROUP BY user_id
)
SELECT
    r.Hourly_Date AS Hourly_Date,
    'Images' AS Product,
    'Auto' AS Verticle,
    'Bulk QC' AS Type,
    r.Enterprise_id AS Enterprise_id,
    multiIf(r.Enterprise_id = '', 'UNKNOWN', e.name IN ('SPYNE', 'Spyne Operations'), 'DEMO', e.name) AS Enterprise,
    r.Team_id AS Team_id,
    r.Team_Name AS Team_Name,
    CASE
        WHEN e.account_type = 'PARTNER' THEN 'RESELLER'
        WHEN e.account_sub_type = 'FRANCHISE_DEALER' THEN 'FRANCHISE'
        WHEN e.account_sub_type = 'INDEPENDENT_DEALER' THEN 'INDEPENDENT'
        ELSE 'OTHERS'
    END AS Dealer_Type,
    u.email_id AS QC,
    r.SKU_Count AS SKU_Count,
    r.Images AS Images,
    0 AS Tool_Count,
    round(r.Images * 0.32 / 60, 4) AS Sum_Target
FROM allrows r
LEFT JOIN ents e ON e.enterprise_id = r.Enterprise_id
LEFT JOIN users u ON u.user_id = r.assigned_to
ORDER BY Hourly_Date DESC, QC, Images DESC
