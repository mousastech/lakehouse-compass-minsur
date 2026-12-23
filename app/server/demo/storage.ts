// Storage hygiene (D26) demo rows — shaped like config/queries/storage_{summary,tables}.sql.
// Served only in demo mode (see api-routes.ts).
export const storageSummaryRows = [
  {
    window_days: 90, usd_per_gb_month: 0.023, tables: 1709, managed: 1435, external: 0, with_metrics: 1300,
    active_gb: 8504.1, po_on_pct: 95.6, po_off: 45, written_unread: 2, written_unread_gb: 0, written_unread_usd_month: 0,
    idle: 325, idle_gb: 47.9, idle_usd_month: 1.1, no_steward_unread: 0, steward_known: false,
    time_travel_known: false, time_travel_gb: null, vacuumable_gb: null,
  },
];

const row = (o: Record<string, unknown>) => ({
  table_type: 'MANAGED', uc_owner: 'owner@example.com', steward: '', layer: '', certified: false, readers: 0,
  last_read: null, producer: '', producer_usd_month: null, po_enabled: true, write_days: 0, last_write: null, reads: 0,
  ...o,
});

export const storageTablesRows = [
  row({ catalog: 'demo_catalog', schema: 'perf', table: 'big_table_perf_1b', last_altered: '2026-09-09', active_gb: 45.1, active_files: 180, avg_file_mb: 250.6, storage_usd_month: 1.04, status: 'idle', flags: 'STO-002', fix_kind: 'quarantine' }),
  row({ catalog: 'demo_catalog', schema: 'news', table: 'radar_news', last_altered: '2026-12-08', active_gb: 0.01, active_files: 40, avg_file_mb: 0.3, write_days: 46, last_write: '2026-12-08', storage_usd_month: 0, status: 'written_unread', flags: 'STO-001', fix_kind: 'quarantine', producer: 'PIPELINE:demo' }),
  row({ catalog: 'demo_catalog', schema: 'bench', table: 'lineitem', last_altered: '2026-10-02', active_gb: 0.7, active_files: 14, avg_file_mb: 50, po_enabled: false, reads: 12, readers: 1, last_read: '2026-11-30', storage_usd_month: 0.02, status: 'read', flags: 'STO-003', fix_kind: 'predictive_optimization' }),
];
