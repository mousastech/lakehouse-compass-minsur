import { CAT } from '../catalog';

/**
 * Governed metrics (ontology O2). The agent picks a metric, an optional group_by
 * from a fixed allow-list and a workspace — it never writes SQL. Each metric reads
 * the latest scan PER workspace (so account mode is correct when workspaces were
 * scanned at different times) and always returns workspace_id.
 * Names match compass.ontology.yaml `metrics`.
 */

export const METRIC_NAMES = [
  'spend_30d', 'unattributed_pct', 'mtd_spend', 'projected_eom', 'photon_premium', 'policy_coverage_pct',
  'spot_worker_pct', 'comment_coverage_pct', 'genie_readiness', 'savings_bookable', 'open_findings',
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

const GROUPS: Partial<Record<MetricName, Record<string, string>>> = {
  spend_30d: { product: 't.product', sku: 't.sku', identity: 't.identity', owner: 't.owner', resource_type: 't.resource_type', resource: 't.resource_name' },
  photon_premium: { cluster: 't.cluster_name', owner: 't.owner' },
  open_findings: { severity: 't.severity', domain: 't.domain', rule_id: 't.rule_id' },
  savings_bookable: { rule_id: 't.rule_id', category: 't.category' },
};

export function metricGroups(name: string): string[] {
  return Object.keys(GROUPS[name as MetricName] || {});
}

/** Rows of `table` at the latest scan of each workspace (optionally one workspace). */
function latestRows(table: string, w: string, alias = 't'): string {
  return `${CAT}.${table} ${alias} JOIN (SELECT workspace_id AS lw, MAX(scan_id) AS ls FROM ${CAT}.${table} GROUP BY 1) l
    ON ${alias}.workspace_id = l.lw AND ${alias}.scan_id = l.ls${w ? ` WHERE ${alias}.workspace_id = '${w}'` : ''}`;
}

function where(w: string, extra: string): string {
  return w ? ` AND ${extra}` : ` WHERE ${extra}`;
}

export function metricSql(name: string, w: string, groupBy = ''): { sql: string } | { error: string } {
  if (!(METRIC_NAMES as readonly string[]).includes(name)) return { error: `unknown metric "${name}". Available: ${METRIC_NAMES.join(', ')}` };
  const m = name as MetricName;
  const allowed = GROUPS[m] || {};
  if (groupBy && !allowed[groupBy]) {
    return { error: `group_by "${groupBy}" not allowed for ${m}. Allowed: ${Object.keys(allowed).join(', ') || 'none'}` };
  }
  const g = groupBy ? allowed[groupBy] : '';
  const gSel = g ? `, ${g} AS ${groupBy}` : '';
  const gGrp = g ? `, ${g}` : '';
  switch (m) {
    case 'spend_30d':
      return { sql: `SELECT t.workspace_id${gSel}, ROUND(SUM(t.cost_usd), 2) AS spend_usd, ROUND(SUM(t.dbus), 1) AS dbus
        FROM ${latestRows('cost_detail', w)} GROUP BY t.workspace_id${gGrp} ORDER BY spend_usd DESC LIMIT 50` };
    case 'unattributed_pct':
      return { sql: `SELECT t.workspace_id,
          ROUND(SUM(CASE WHEN (t.identity IS NULL OR t.identity IN ('', '(unattributed)')) AND COALESCE(t.owner, '') = '' THEN t.cost_usd ELSE 0 END), 2) AS unattributed_usd,
          ROUND(SUM(t.cost_usd), 2) AS spend_usd,
          ROUND(100 * SUM(CASE WHEN (t.identity IS NULL OR t.identity IN ('', '(unattributed)')) AND COALESCE(t.owner, '') = '' THEN t.cost_usd ELSE 0 END) / NULLIF(SUM(t.cost_usd), 0), 1) AS unattributed_pct
        FROM ${latestRows('cost_detail', w)} GROUP BY t.workspace_id` };
    case 'mtd_spend':
    case 'projected_eom':
      return { sql: `WITH x AS (SELECT t.workspace_id, t.usage_date, t.cost_usd FROM ${latestRows('cost_trend', w)}),
             d AS (SELECT workspace_id, MAX(usage_date) AS as_of FROM x GROUP BY 1)
        SELECT x.workspace_id, CAST(d.as_of AS STRING) AS as_of, ROUND(SUM(x.cost_usd), 2) AS mtd_spend_usd,
               DAY(d.as_of) AS days_elapsed, DAY(LAST_DAY(d.as_of)) AS days_in_month,
               ROUND(SUM(x.cost_usd) / DAY(d.as_of) * DAY(LAST_DAY(d.as_of)), 2) AS projected_eom_usd
        FROM x JOIN d ON x.workspace_id = d.workspace_id
        WHERE date_trunc('MONTH', x.usage_date) = date_trunc('MONTH', d.as_of)
        GROUP BY x.workspace_id, d.as_of` };
    case 'photon_premium':
      return { sql: `SELECT t.workspace_id${gSel}, ROUND(SUM(t.photon_cost_30d), 2) AS photon_spend_usd,
          ROUND(SUM(t.photon_cost_30d) * (1 - 1 / 2.9), 2) AS premium_usd_aws,
          ROUND(SUM(t.photon_cost_30d) * (1 - 1 / 2.5), 2) AS premium_usd_azure_gcp
        FROM ${latestRows('compute_guardrails', w)} GROUP BY t.workspace_id${gGrp} ORDER BY photon_spend_usd DESC LIMIT 50` };
    case 'policy_coverage_pct':
      return { sql: `SELECT t.workspace_id, COUNT(*) AS interactive_clusters, SUM(CASE WHEN t.has_policy THEN 1 ELSE 0 END) AS with_policy,
          ROUND(100 * SUM(CASE WHEN t.has_policy THEN 1 ELSE 0 END) / NULLIF(COUNT(*), 0), 1) AS policy_coverage_pct
        FROM ${latestRows('compute_guardrails', w)}${where(w, "t.cluster_source IN ('UI', 'API')")} GROUP BY t.workspace_id` };
    case 'spot_worker_pct':
      return { sql: `SELECT t.workspace_id, COUNT(*) AS clusters_with_workers, SUM(CASE WHEN t.spot = 'spot' THEN 1 ELSE 0 END) AS spot,
          ROUND(100 * SUM(CASE WHEN t.spot = 'spot' THEN 1 ELSE 0 END) / NULLIF(COUNT(*), 0), 1) AS spot_worker_pct
        FROM ${latestRows('compute_guardrails', w)}${where(w, 't.has_workers')} GROUP BY t.workspace_id` };
    case 'comment_coverage_pct':
      return { sql: `SELECT t.workspace_id,
          MAX(CASE WHEN t.metric = 'comment_coverage_pct' THEN t.value END) AS comment_coverage_pct,
          MAX(CASE WHEN t.metric = 'tables_total' THEN t.value END) AS tables_total,
          MAX(CASE WHEN t.metric = 'tables_undocumented' THEN t.value END) AS tables_undocumented,
          MAX(CASE WHEN t.metric = 'comment_coverage_pct' THEN t.detail END) AS scope
        FROM ${latestRows('governance_metrics', w)} GROUP BY t.workspace_id` };
    case 'genie_readiness':
      return { sql: `SELECT t.workspace_id, t.overall_score, t.level, t.level_label, t.readiness_stage, t.pillars_available, t.pillars_total
        FROM ${latestRows('genie_readiness', w)}` };
    case 'savings_bookable':
      return { sql: `SELECT t.workspace_id${gSel}, COUNT(*) AS recommendations,
          ROUND(SUM(CASE WHEN t.savings_status = 'bookable' THEN t.savings_low_usd ELSE 0 END), 2) AS bookable_monthly_usd,
          ROUND(SUM(t.savings_point_usd), 2) AS point_monthly_usd
        FROM ${latestRows('finops_recommendations', w)} GROUP BY t.workspace_id${gGrp} ORDER BY point_monthly_usd DESC LIMIT 50` };
    case 'open_findings':
      return { sql: `SELECT t.workspace_id${gSel}, COUNT(*) AS findings,
          SUM(CASE WHEN t.severity = 'critical' THEN 1 ELSE 0 END) AS critical,
          SUM(CASE WHEN t.severity = 'high' THEN 1 ELSE 0 END) AS high,
          SUM(CASE WHEN t.severity = 'medium' THEN 1 ELSE 0 END) AS medium,
          SUM(CASE WHEN t.severity = 'low' THEN 1 ELSE 0 END) AS low
        FROM ${latestRows('findings', w)} GROUP BY t.workspace_id${gGrp} ORDER BY findings DESC LIMIT 60` };
  }
}

/** Numeric deltas (b − a) for two single-row results, or per group key when grouped. */
export function compareRows(a: Record<string, unknown>[], b: Record<string, unknown>[], groupBy = ''): Record<string, unknown>[] {
  const num = (v: unknown) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));
  const key = (r: Record<string, unknown>) => (groupBy ? String(r[groupBy] ?? '') : '_');
  const am = new Map(a.map((r) => [key(r), r]));
  const bm = new Map(b.map((r) => [key(r), r]));
  const keys = [...new Set([...am.keys(), ...bm.keys()])];
  return keys.map((k) => {
    const ra = am.get(k) || {};
    const rb = bm.get(k) || {};
    const out: Record<string, unknown> = groupBy ? { [groupBy]: k } : {};
    for (const f of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
      if (f === 'workspace_id' || f === groupBy) continue;
      const x = num(ra[f]);
      const y = num(rb[f]);
      out[f] = { a: ra[f] ?? null, b: rb[f] ?? null, ...(x !== null && y !== null ? { delta: Math.round((y - x) * 100) / 100 } : {}) };
    }
    return out;
  });
}
