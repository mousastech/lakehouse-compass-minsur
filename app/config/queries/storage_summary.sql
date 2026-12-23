WITH latest AS (SELECT workspace_id, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.storage_summary GROUP BY workspace_id)
SELECT t.workspace_id, t.window_days, t.usd_per_gb_month, t.tables, t.managed, t.external, t.with_metrics, t.active_gb,
       t.po_on_pct, t.po_off, t.written_unread, t.written_unread_gb, t.written_unread_usd_month, t.idle, t.idle_gb,
       t.idle_usd_month, t.no_steward_unread, t.steward_known, t.time_travel_known, t.time_travel_gb, t.vacuumable_gb,
       t.bloat_tables, t.partition_candidates, t.partitions_checked, t.savings_usd_month, t.overlap_removed_usd_month
FROM main.lakehouse_compass.storage_summary t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws)
