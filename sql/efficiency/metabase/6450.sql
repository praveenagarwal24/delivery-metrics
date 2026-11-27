SELECT 
    -- editor_jobs.job_id,
    (editor_jobs.job_start + interval '330 minute') as Start_Time,
    t3.project_name,
    editor_jobs.editing_type,
    t4.entp_name,
    editor_info.editor_name,
    -- editor_jobs.sku_count,
    -- editor_jobs.image_count,
    -- editor_jobs.status,
    -- editor_jobs.sku_count_done,
    editor_jobs.image_count_done,
    -- (editor_jobs.job_end + interval '330 minute') as End_Time,
    -- CASE
    --     WHEN t4.entp_name LIKE 'Spyne-%' THEN 'DA'
    --     WHEN t4.entp_name = '3Sixty' THEN 'AUTOPIX'
    --     ELSE 'Auto'
    -- END AS Vertical,
    CASE
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation'  AND t3.project_name = 'Remove-BG' THEN (480/@@N|da.r01|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'QC'  AND t3.project_name = 'Video 360' THEN (480/@@N|da.r02|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation' AND t3.project_name = 'logo/sticker' THEN (480/@@N|da.r03|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'logo/sticker' THEN (480/@@N|da.r04|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'mask correction' THEN (480/@@N|da.r05|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r06|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Manual' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r07|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'AI' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r08|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (Manual)' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r09|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (AI)' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r10|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r11|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r12|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'Video & Motion Graph' THEN (480/@@N|da.r13|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Video & Motion Graph' THEN (480/@@N|da.r14|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Re-QC' THEN (480/@@N|da.r15|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r16|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8)' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r17|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8) manual' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r18|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Editing'  AND t3.project_name = 'Remove-BG' THEN (480/@@N|da.r19|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        ELSE (480/@@N|da.default|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
    END AS Duration
    
    -- 0 as sort_column -- Placeholder column for sorting
FROM 
    eventila.editor_jobs
LEFT JOIN
    eventila.editor_info ON editor_jobs.editor_id = editor_info.editor_id
LEFT JOIN
    eventila.ops_projects t3 ON editor_jobs.project_id = t3.project_id
LEFT JOIN
    eventila.ops_enterprise t4 ON t3.entp_id = t4.entp_id
WHERE
    {{job_start}}
    [[AND {{editor_name}}]]
    -- AND (
    --     CASE
    --         WHEN t4.entp_name LIKE 'Spyne-%' THEN 'DA'
    --         WHEN t4.entp_name = '3Sixty' THEN 'AUTOPIX'
    --         ELSE 'Auto'
    --     END) != 'Auto'
UNION ALL
SELECT 
    NULL,
    'Total:',
    NULL,
    -- NULL,
    NULL,
    -- SUM(editor_jobs.sku_count),
    -- SUM(editor_jobs.image_count),
    NULL,
    -- SUM(editor_jobs.sku_count_done),
    SUM(editor_jobs.image_count_done),
    -- NULL,
    -- NULL,
    -- NULL,
    sum(CASE
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation'  AND t3.project_name = 'Remove-BG' THEN (480/@@N|da.r01|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'QC'  AND t3.project_name = 'Video 360' THEN (480/@@N|da.r02|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation' AND t3.project_name = 'logo/sticker' THEN (480/@@N|da.r03|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'logo/sticker' THEN (480/@@N|da.r04|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'mask correction' THEN (480/@@N|da.r05|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r06|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Manual' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r07|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'AI' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r08|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (Manual)' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r09|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (AI)' and editor_jobs.editing_type = 'Editing' THEN (480/@@N|da.r10|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r11|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r12|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'Video & Motion Graph' THEN (480/@@N|da.r13|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Video & Motion Graph' THEN (480/@@N|da.r14|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Re-QC' THEN (480/@@N|da.r15|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r16|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8)' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r17|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8) manual' and editor_jobs.editing_type = 'QC' THEN (480/@@N|da.r18|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        WHEN t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Editing'  AND t3.project_name = 'Remove-BG' THEN (480/@@N|da.r19|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
        ELSE (480/@@N|da.default|editor_jobs.job_start + interval '330 minute'|2@@)*image_count_done
    END)
    -- 1 as sort_column -- Placeholder column for sorting
FROM 
    eventila.editor_jobs
LEFT JOIN
    eventila.editor_info ON editor_jobs.editor_id = editor_info.editor_id
LEFT JOIN
    eventila.ops_projects t3 ON editor_jobs.project_id = t3.project_id
LEFT JOIN
    eventila.ops_enterprise t4 ON t3.entp_id = t4.entp_id
WHERE
    {{job_start}}
    [[AND {{editor_name}}]]
    -- AND (
    --     CASE
    --         WHEN t4.entp_name LIKE 'Spyne-%' THEN 'DA'
    --         WHEN t4.entp_name = '3Sixty' THEN 'AUTOPIX'
    --         ELSE 'Auto'
    --     END) != 'Auto'
ORDER BY 
    1 ASC NULLS LAST;