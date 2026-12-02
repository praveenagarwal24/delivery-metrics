-- Data Annotation (28733e36c): the image's team decides its target. ai_image is read only
-- for images uploaded up to 30 days before the first edit in the window (a full read is ~48 GB).
-- Team = the Data Annotation image's team name (empty for other enterprises).
WITH da_log AS (
    SELECT image_id, created_on
    FROM eventila.image_activity_log
    WHERE enterprise_id = '28733e36c'
      AND updated_status = 'qc_unassigned'
      AND old_status = 'editing_started'
      AND {{created_on}}
),

da_team AS (
    SELECT i.image_id AS image_id, i.team_id AS team_id, COALESCE(tn.team_name, '') AS team_name
    FROM (
        SELECT image_id, any(team_id) AS team_id
        FROM eventila.ai_image
        WHERE image_id IN (SELECT image_id FROM da_log)
          AND created_on >= (SELECT min(created_on) - INTERVAL 30 DAY FROM da_log)
          AND created_on <= (SELECT max(created_on) FROM da_log)
        GROUP BY image_id
    ) AS i
    LEFT JOIN (
        SELECT team_id, any(team_name) AS team_name
        FROM eventila.enterprise_team_details
        WHERE enterprise_id = '28733e36c'
        GROUP BY team_id
    ) AS tn ON i.team_id = tn.team_id
),

filtered_log AS (
    SELECT
        image_activity_log.created_on AS created_on,
        image_activity_log.enterprise_id AS enterprise_id,
        image_activity_log.editor_user_id AS editor_user_id,
        image_activity_log.image_id AS image_id,
        t2.name AS t2_name,
        t3.name AS t3_name,
        t2.customer_segment AS customer_segment,
        user_details.email_id AS email_id,
        COALESCE(da_team.team_id, '') AS da_team,
        COALESCE(da_team.team_name, '') AS da_team_name
    FROM eventila.image_activity_log
    LEFT JOIN eventila.enterprise_details t2
        ON image_activity_log.enterprise_id = t2.enterprise_id
    LEFT JOIN eventila.enterprise_account t3
        ON image_activity_log.enterprise_id = t3.enterprise_id
    LEFT JOIN eventila.user_details
        ON image_activity_log.editor_user_id = user_details.user_id
    LEFT JOIN da_team
        ON image_activity_log.image_id = da_team.image_id
    WHERE
        image_activity_log.updated_status = 'qc_unassigned'
        AND image_activity_log.old_status = 'editing_started'
        AND {{created_on}}
        [[AND {{email_id}}]]
),

reedit_360 AS (
    SELECT DISTINCT image_id FROM eventila.image_reedit
    WHERE rejected_comment = '360int' AND image_action = 're-edit'
),
reedit_uvrbg AS (
    SELECT DISTINCT image_id FROM eventila.image_reedit
    WHERE rejected_comment = 'Unsupported Vehicle-RBG' AND image_action = 're-edit'
),
reedit_opendoor AS (
    SELECT DISTINCT image_id FROM eventila.image_reedit
    WHERE rejected_comment = 'Open-Door Exterior' AND image_action = 're-edit'
),
reedit_bike AS (
    SELECT DISTINCT image_id FROM eventila.image_reedit
    WHERE rejected_comment = 'Bike_RemoveBG' AND image_action = 're-edit'
),

enriched AS (
    SELECT
        fl.created_on AS created_on,
        fl.enterprise_id AS enterprise_id,
        fl.editor_user_id AS editor_user_id,
        fl.image_id AS image_id,
        fl.t2_name AS t2_name,
        fl.t3_name AS t3_name,
        fl.customer_segment AS customer_segment,
        fl.email_id AS email_id,
        fl.da_team AS da_team,
        fl.da_team_name AS da_team_name,
        multiIf(r360.image_id IS NOT NULL, @@N|editor.bonus.360|fl.created_on + toIntervalMinute(330)|raw@@, 0) AS reedit_360_bonus,
        multiIf(ruv.image_id IS NOT NULL, @@N|editor.bonus.uvrbg|fl.created_on + toIntervalMinute(330)|raw@@, 0) AS reedit_uvrbg_bonus,
        multiIf(rod.image_id IS NOT NULL, @@N|editor.bonus.opendoor|fl.created_on + toIntervalMinute(330)|raw@@, 0) AS reedit_opendoor_bonus,
        multiIf(rbk.image_id IS NOT NULL, @@N|editor.bonus.bike|fl.created_on + toIntervalMinute(330)|raw@@, 0) AS reedit_bike_bonus
    FROM filtered_log AS fl
    LEFT JOIN reedit_360 AS r360 ON fl.image_id = r360.image_id
    LEFT JOIN reedit_uvrbg AS ruv ON fl.image_id = ruv.image_id
    LEFT JOIN reedit_opendoor AS rod ON fl.image_id = rod.image_id
    LEFT JOIN reedit_bike AS rbk ON fl.image_id = rbk.image_id
)

SELECT
    CASE WHEN Hourly_Date IS NULL THEN 'Total' ELSE toString(Hourly_Date) END AS Hourly_Date,
    enterprise_id,
    editor_user_id,
    Enterprise,
    Dealer_type,
    Editor,
    Team,
    SUM(Images) AS Images,
    SUM(Tool_Count) AS Tool_Count,
    SUM(SKU_Count) AS SKU_Count,
    SUM(Sum_Target) AS Sum_Target
FROM
(
    SELECT
        dateTrunc('hour', created_on + toIntervalMinute(330)) AS Hourly_Date,
        enterprise_id,
        editor_user_id,
        COALESCE(t2_name, t3_name) AS Enterprise,
        customer_segment AS Dealer_type,
        email_id AS Editor,
        da_team_name AS Team,
        countDistinct(image_id) AS Images,
        0 AS Tool_Count,
        count() AS SKU_Count,
        countDistinct(image_id)
        *
        @@E|editor.ent|COALESCE(t2_name, t3_name)|Hourly_Date|dot|12@@
        + SUM(reedit_360_bonus)
        + SUM(reedit_uvrbg_bonus)
        + SUM(reedit_opendoor_bonus)
        + SUM(reedit_bike_bonus) AS Sum_Target
    FROM enriched
    GROUP BY
        Hourly_Date, enterprise_id, editor_user_id, Enterprise, Dealer_type, Editor, Team, da_team
) AS subquery
GROUP BY
    GROUPING SETS
    (
        (Hourly_Date, enterprise_id, editor_user_id, Enterprise, Dealer_type, Editor, Team),
        ()
    )
ORDER BY
    Hourly_Date ASC NULLS LAST;