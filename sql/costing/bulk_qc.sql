-- Bulk QC efficiency, enterprise-wise, same 14 columns as the other *_v2_dealer_wise_tool_wise[RM] cards
-- (pulled into the Daily_Production_Costing sheet's 'output' tab by its Apps Script via /costing/bulk-qc.csv; see costing.js). One row per assignment hour x QC x enterprise,
-- split by bulk_qc_assignment.enterprise_breakdown. Efficiency = images x 0.32 min (same rate as card 13015).
-- {{DAY}} = the IST day (costing.js: yesterday by default, like the other cards). Bulk assignments carry no team, so Team_id/Team_Name = NO_TEAM. SKU_Count is unknown here, so 0.
WITH
bulk AS (
    SELECT
        dateTrunc('hour', closed_at + toIntervalMinute(330)) AS Hourly_Date,
        assigned_to,
        tupleElement(kv, 1) AS Enterprise_id,
        toInt64(tupleElement(kv, 2)) AS n
    FROM quality_check.bulk_qc_assignment FINAL
    ARRAY JOIN JSONExtractKeysAndValues(ifNull(enterprise_breakdown, '{}'), 'Int64') AS kv
    WHERE status = 'SUCCESS'
      AND _peerdb_is_deleted = 0
      AND closed_at >= toDateTime({{DAY}}) - INTERVAL 1 DAY
      AND closed_at < toDateTime({{DAY}}) + INTERVAL 2 DAY
      AND toDate(closed_at + toIntervalMinute(330)) = {{DAY}}
),
ents AS (
    SELECT enterprise_id, any(name) AS name, any(account_type) AS account_type, any(account_sub_type) AS account_sub_type
    FROM eventila.enterprise_details
    WHERE enterprise_id IN (SELECT Enterprise_id FROM bulk)
    GROUP BY enterprise_id
),
users AS (
    SELECT user_id, any(email_id) AS email_id
    FROM eventila.user_details
    WHERE user_id IN (SELECT assigned_to FROM bulk)
    GROUP BY user_id
)
SELECT
    b.Hourly_Date AS Hourly_Date,
    'Images' AS Product,
    'Auto' AS Verticle,
    'Bulk QC' AS Type,
    b.Enterprise_id AS Enterprise_id,
    CASE WHEN e.name IN ('SPYNE', 'Spyne Operations') THEN 'DEMO' ELSE e.name END AS Enterprise,
    'NO_TEAM' AS Team_id,
    'NO_TEAM' AS Team_Name,
    CASE
        WHEN e.account_type = 'PARTNER' THEN 'RESELLER'
        WHEN e.account_sub_type = 'FRANCHISE_DEALER' THEN 'FRANCHISE'
        WHEN e.account_sub_type = 'INDEPENDENT_DEALER' THEN 'INDEPENDENT'
        ELSE 'OTHERS'
    END AS Dealer_Type,
    u.email_id AS QC,
    0 AS SKU_Count,
    sum(b.n) AS Images,
    0 AS Tool_Count,
    round(sum(b.n) * 0.32 / 60, 4) AS Sum_Target
FROM bulk b
LEFT JOIN ents e ON e.enterprise_id = b.Enterprise_id
LEFT JOIN users u ON u.user_id = b.assigned_to
GROUP BY Hourly_Date, Enterprise_id, Enterprise, Dealer_Type, QC
ORDER BY Hourly_Date DESC, QC, Images DESC
