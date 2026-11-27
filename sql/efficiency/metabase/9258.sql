WITH
/* ============================================================
   1. VALID QC RAW DATA
   ============================================================ */
qc_raw AS (
    SELECT 
        q.spin_id,
        toDate(q.created_on + toIntervalMinute(330)) AS DateValue,
        q.qc_user_id,

        COALESCE(ed.name, ea.name) AS Enterprise,
        COALESCE(ed.enterprise_id, ea.enterprise_id) AS Enterprise_id,

        ed.customer_segment AS Dealer_type,

        u.email_id AS email_id

    FROM 360_spin.qc_activity_log q

    LEFT JOIN eventila.user_details u
        ON q.qc_user_id = u.user_id

    LEFT JOIN eventila.enterprise_details ed
        ON q.enterprise_id = ed.enterprise_id

    LEFT JOIN eventila.enterprise_account ea
        ON q.enterprise_id = ea.enterprise_id

    WHERE
        /* QC completed */
        q.qc_done_time IS NOT NULL

        /* Exclude reprocessed QC */
        AND (
            q.qc_reprocess_time IS NULL
            OR q.qc_reprocess_time = ''
        )

        AND {{created_on}}

        [[ AND {{email_id}} ]]
),

/* ============================================================
   2. QC SPIN BASE
   Only valid QC-completed spins
   ============================================================ */
qc_spin_base AS (
    SELECT DISTINCT
        spin_id,
        DateValue,
        qc_user_id,
        Enterprise_id
    FROM qc_raw
),

/* ============================================================
   3. DAILY QC SUMMARY
   ============================================================ */
qc_summary_daily AS (
    SELECT
        DateValue,
        qc_user_id,
        Enterprise,
        Enterprise_id,
        Dealer_type,
        email_id,

        COUNT(DISTINCT spin_id) AS QC_Done

    FROM qc_raw

    GROUP BY
        DateValue,
        qc_user_id,
        Enterprise,
        Enterprise_id,
        Dealer_type,
        email_id
),

/* ============================================================
   4. EDITED IMAGE COUNT
   Only images belonging to valid QC spins
   ============================================================ */
editing_logs_daily AS (
    SELECT
        qr.DateValue,
        qr.qc_user_id,
        qr.Enterprise_id,

        COUNT(DISTINCT eil.image_id) AS edited_image_count

    FROM qc_spin_base qr

    INNER JOIN 360_spin.spin_editing_image_logs eil
        ON qr.spin_id = eil.spin_id

    WHERE
        lower(eil.status) = 'done'
        AND eil.is_hidden = 0
        AND eil.output_image_hres_url IS NOT NULL
        AND eil.output_image_hres_url != ''

    GROUP BY
        qr.DateValue,
        qr.qc_user_id,
        qr.Enterprise_id
),

/* ============================================================
   5. TOOL USAGE
   Only tool activities belonging to valid QC spins
   ============================================================ */
tool_usage_fixed AS (
    SELECT
        DateValue,
        qc_user_id,
        enterprise_id,

        SUM(sequencing_per_spin) AS sequencing_tool_count,
        SUM(placement_correction_per_spin) AS placement_correction_count,
        SUM(wall_height_per_spin) AS wall_height_count

    FROM
    (
        SELECT
            qr.DateValue,
            qr.qc_user_id,
            qr.Enterprise_id AS enterprise_id,
            tl.spin_id,

            /* ------------------------------------------------
               SEQUENCING
               ------------------------------------------------
               Conditions:
               1. tool_used = sequencing_tool
               2. is_direct_interaction = true
               3. valid image_id
               ------------------------------------------------ */
            countDistinctIf(
                tl.image_id,
                lower(tl.tool_used) = 'sequencing_tool'
                AND JSONExtractBool(
                    toString(tl.metadata),
                    'is_direct_interaction'
                ) = 1
                AND tl.image_id IS NOT NULL
                AND tl.image_id != ''
            ) AS sequencing_per_spin,

            /* ------------------------------------------------
               PLACEMENT CORRECTION
               ------------------------------------------------ */
            countDistinctIf(
                tl.image_id,
                lower(tl.tool_used) = 'placement_correction'
                AND tl.image_id IS NOT NULL
                AND tl.image_id != ''
            ) AS placement_correction_per_spin,

            /* ------------------------------------------------
               WALL HEIGHT
               ------------------------------------------------ */
            countDistinctIf(
                tl.spin_id,
                lower(tl.tool_used) = 'wall_height'
            ) AS wall_height_per_spin

        FROM 360_spin.360_qc_tools_activity_log tl

        INNER JOIN qc_spin_base qr
            ON tl.spin_id = qr.spin_id

        GROUP BY
            qr.DateValue,
            qr.qc_user_id,
            qr.Enterprise_id,
            tl.spin_id
    )

    GROUP BY
        DateValue,
        qc_user_id,
        enterprise_id
),

/* ============================================================
   6. DAILY FINAL DATA
   ============================================================ */
detailed_data AS (
    SELECT
        toString(qc.DateValue) AS DateValue,

        qc.qc_user_id,
        qc.Enterprise,
        qc.Enterprise_id,
        qc.Dealer_type,

        qc.email_id AS QC,

        /* ---------------- QC ---------------- */
        qc.QC_Done,

        /* ---------------- EDITING ---------------- */
        COALESCE(
            e.edited_image_count,
            0
        ) AS edited_image_count,

        /* ---------------- SEQUENCING ---------------- */
        COALESCE(
            t.sequencing_tool_count,
            0
        ) AS sequencing_tool_count,

        /* ---------------- PLACEMENT ---------------- */
        COALESCE(
            t.placement_correction_count,
            0
        ) AS placement_correction_count,

        /* ---------------- WALL HEIGHT ---------------- */
        COALESCE(
            t.wall_height_count,
            0
        ) AS wall_height_count,

        /* ====================================================
           TOOL COUNT

           Editing
           + Sequencing
           + Placement

           Wall Height excluded
           ==================================================== */
        COALESCE(e.edited_image_count, 0)
        + COALESCE(t.sequencing_tool_count, 0)
        + COALESCE(t.placement_correction_count, 0)
            AS Tool_Count,

        /* ====================================================
           TARGET MINUTES

           QC:
               480 minutes / 670 spins

           Editing:
               25 sec / image

           Sequencing:
               5 sec / image

           Placement:
               8 sec / image

           Wall Height:
               Excluded
           ==================================================== */
        ROUND(
              qc.QC_Done * (480.0 / @@N|nk.qc_spins|qc.DateValue|1@@)

            + COALESCE(
                e.edited_image_count,
                0
              ) * (@@N|nk.edit_sec|qc.DateValue|1@@ / 60.0)

            + COALESCE(
                t.sequencing_tool_count,
                0
              ) * (@@N|nk.seq_sec|qc.DateValue|1@@ / 60.0)

            + COALESCE(
                t.placement_correction_count,
                0
              ) * (@@N|nk.place_sec|qc.DateValue|1@@ / 60.0),

            2
        ) AS Total_Target_Minutes

    FROM qc_summary_daily qc

    /* ---------------- EDITING JOIN ---------------- */
    LEFT JOIN editing_logs_daily e
        ON qc.DateValue = e.DateValue
        AND qc.qc_user_id = e.qc_user_id
        AND qc.Enterprise_id = e.Enterprise_id

    /* ---------------- TOOL JOIN ---------------- */
    LEFT JOIN tool_usage_fixed t
        ON qc.DateValue = t.DateValue
        AND qc.qc_user_id = t.qc_user_id
        AND qc.Enterprise_id = t.enterprise_id
),

/* ============================================================
   7. TOTAL ROW
   ============================================================ */
total_sums AS (
    SELECT
        'Total' AS DateValue,

        NULL AS qc_user_id,
        NULL AS Enterprise,
        NULL AS Enterprise_id,
        NULL AS Dealer_type,
        NULL AS QC,

        SUM(QC_Done) AS QC_Done,

        SUM(edited_image_count)
            AS edited_image_count,

        SUM(sequencing_tool_count)
            AS sequencing_tool_count,

        SUM(placement_correction_count)
            AS placement_correction_count,

        SUM(wall_height_count)
            AS wall_height_count,

        SUM(Tool_Count)
            AS Tool_Count,

        ROUND(
            SUM(Total_Target_Minutes),
            2
        ) AS Total_Target_Minutes

    FROM detailed_data
)

/* ============================================================
   8. FINAL OUTPUT
   TOTAL ROW AT TOP
   ============================================================ */
SELECT *
FROM total_sums

UNION ALL

SELECT *
FROM detailed_data

ORDER BY
    CASE
        WHEN DateValue = 'Total' THEN 1
        ELSE 2
    END,

    DateValue DESC;