WITH latest AS (SELECT workspace_id, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.storage_tables GROUP BY workspace_id)
SELECT t.workspace_id, t.catalog, t.`schema`, t.`table`, t.table_type, t.uc_owner, t.steward, t.layer, t.certified,
       t.last_altered, t.active_gb, t.active_files, t.avg_file_mb, t.partition_cols, t.po_enabled, t.time_travel_gb, t.vacuumable_gb, t.write_days, t.last_write, t.reads,
       t.readers, t.last_read, t.producer, t.producer_usd_month, t.storage_usd_month, t.status, t.flags, t.fix_kind,
       t.savings_basis, t.savings_usd_month, t.overlap_usd_month
FROM main.lakehouse_compass.storage_tables t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws) AND (t.flags <> '' OR t.active_gb >= 1)
ORDER BY (t.flags <> '') DESC, coalesce(t.savings_usd_month, 0) DESC, coalesce(t.producer_usd_month, 0) DESC, coalesce(t.active_gb, 0) DESC
LIMIT 1500
