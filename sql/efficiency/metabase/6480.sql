SELECT 
    CASE 
        WHEN Hourly_Date IS NULL THEN 'Total'
        ELSE toString(Hourly_Date)
    END AS Hourly_Date,
    enterprise_id,
    user_id,
    Enterprise,
    Dealer_type,
    QC,
    SUM(Images) AS Images,
    SUM(Tool_Count) AS Tool_Count,
    SUM(SKU_Count) AS SKU_Count,
    SUM(Sum_Target) AS Sum_Target
FROM
(
    SELECT 
        dateTrunc('hour', qc_performance.created_on + toIntervalMinute(330)) AS Hourly_Date,
        qc_performance.enterprise_id AS enterprise_id,
        qc_performance.user_id AS user_id,
        COALESCE(t2.name, t3.name) AS Enterprise,

        /* -------- Customer Segment as Dealer_type -------- */
        t2.customer_segment AS Dealer_type,

        user_details.email_id AS QC,

        (SUM(qc_performance.no_of_images) 
         - SUM(qc_performance.no_of_skipped_images)) AS Images,

        SUM(qc_performance.no_of_image_editingtool) AS Tool_Count,

        count() AS SKU_Count,

        (
            (SUM(qc_performance.no_of_images) 
             - SUM(qc_performance.no_of_skipped_images))
            *
            @@E|qc.ent|COALESCE(t2.name, t3.name)|Hourly_Date|dot|16@@
            + SUM(qc_performance.no_of_image_editingtool) * @@N|qc.tool_min|Hourly_Date|raw@@
        ) AS Sum_Target
    FROM eventila.qc_performance
    LEFT JOIN eventila.enterprise_details t2
        ON qc_performance.enterprise_id = t2.enterprise_id
    LEFT JOIN eventila.enterprise_account t3
        ON qc_performance.enterprise_id = t3.enterprise_id
    LEFT JOIN eventila.user_details
        ON qc_performance.user_id = user_details.user_id
    WHERE
        qc_performance.user_type = 'qc'
        AND qc_performance.sku_submitted = 'SUBMITTED'
        AND {{created_on}}
        [[AND {{email_id}}]]
    GROUP BY
        Hourly_Date,
        qc_performance.enterprise_id,
        qc_performance.user_id,
        Enterprise,
        Dealer_type,
        QC
) AS subquery
GROUP BY
    GROUPING SETS
    (
        (Hourly_Date, enterprise_id, user_id, Enterprise, Dealer_type, QC),
        ()
    )
ORDER BY
    Hourly_Date ASC NULLS LAST;