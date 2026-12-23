-- Lakehouse Compass storage schema (spec §10, §11).
-- The scan job (jobs/scan/run_scan.py) creates/appends these; the report job
-- appends checkup_reports. Catalog is main because `main` is not
-- accessible in this workspace. Every diagnostic row
-- carries the workspace dimension (D9); history tables are append-only (D10).

CREATE SCHEMA IF NOT EXISTS main.lakehouse_compass;
CREATE VOLUME IF NOT EXISTS main.lakehouse_compass.reports;

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.findings (
  finding_id STRING, rule_id STRING, domain STRING, title STRING, severity STRING,
  resource STRING, status STRING, framework_controls ARRAY<STRING>, waf_pillars ARRAY<STRING>,
  evidence_json STRING, remediation STRING, maintenance_task_id STRING, self_check BOOLEAN,
  scan_id STRING, workspace_id STRING, workspace_name STRING, detected_at STRING
) USING DELTA;

-- Per-WAF-pillar sub-scores (one row per pillar per scan; append-only for history).
-- Phase 2 adds control-catalogue coverage (controls_total/measured/passed) and the
-- confidence band (low/high). New columns land via mergeSchema on append (non-destructive).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.waf_scores (
  scan_id STRING, workspace_id STRING, workspace_name STRING, pillar STRING,
  score DOUBLE, findings INT, critical_findings INT, rules INT, computed_at STRING,
  controls_total BIGINT, controls_measured BIGINT, controls_passed BIGINT, low DOUBLE, high DOUBLE
) USING DELTA;

-- WAF control catalogue outcomes — one row per (scan, workspace, control). Drives the
-- Well-Architected drill-down: status (pass/gap/unmeasured/attestation) + remediation.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.waf_controls (
  scan_id STRING, workspace_id STRING, workspace_name STRING, pillar STRING, control_id STRING,
  principle STRING, title STRING, provenance STRING, measurability STRING, severity STRING,
  status STRING, measured BOOLEAN, rule_id STRING, remediation STRING, doc_url STRING
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.waf_controls TO `<app-service-principal-application-id>`;

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.scores (
  scan_id STRING, workspace_id STRING, workspace_name STRING, domain STRING, weight INT,
  score DOUBLE, findings INT, critical_findings INT, is_overall BOOLEAN, coverage_pct DOUBLE,
  computed_at STRING
) USING DELTA;

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.capabilities (
  scan_id STRING, workspace_id STRING, workspace_name STRING, capability_id STRING,
  source STRING, availability STRING, last_tested STRING
) USING DELTA;

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.compliance_results (
  scan_id STRING, workspace_id STRING, workspace_name STRING, framework STRING, control_id STRING,
  title STRING, category STRING, status STRING, linked_findings ARRAY<STRING>, computed_at STRING
) USING DELTA;

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.cost_summary (
  scan_id STRING, workspace_id STRING, workspace_name STRING, product STRING, sku STRING,
  identity STRING, cost_usd DOUBLE, dbus DOUBLE, is_ai BOOLEAN
) USING DELTA;

-- Per-resource cost breakdown for the FinOps drill-down (product → resource/identity).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.cost_detail (
  scan_id STRING, workspace_id STRING, workspace_name STRING, product STRING, sku STRING,
  identity STRING, resource_type STRING, resource_name STRING, owner STRING, tags_json STRING,
  cost_usd DOUBLE, dbus DOUBLE, records BIGINT
) USING DELTA;

-- Daily cost by product over a long lookback (default 365d) — the evolutionary
-- cost chart with period filter + monthly/daily rollup (client-side).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.cost_trend (
  scan_id STRING, workspace_id STRING, workspace_name STRING, usage_date STRING,
  product STRING, cost_usd DOUBLE, dbus DOUBLE
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.cost_trend TO `<app-service-principal-application-id>`;

-- Dollarized, NBA-ranked FinOps recommendations (savings band + confidence tier
-- + savings status). Pre-created so the app build's generate-types finds the
-- table even on a workspace whose latest scan produced zero recommendations.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.finops_recommendations (
  scan_id STRING, workspace_id STRING, workspace_name STRING, recommendation_id STRING,
  rule_id STRING, rule_title STRING, category STRING, resource_type STRING,
  resource_id STRING, resource_name STRING, resource_owner STRING, why STRING, how STRING,
  monthly_spend_usd DOUBLE, savings_point_usd DOUBLE, savings_low_usd DOUBLE, savings_high_usd DOUBLE,
  savings_status STRING, confidence STRING, effort_band STRING, effort_score BIGINT,
  priority STRING, nba_score DOUBLE, observed_days BIGINT, evidence_json STRING
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.finops_recommendations TO `<app-service-principal-application-id>`;

-- Per-space Genie governance inventory (fleet oversight): owner, usage, trend,
-- cost, setup score and usage status. Pre-created for generate-types.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_space_inventory (
  scan_id STRING, workspace_id STRING, workspace_name STRING, space_id STRING, title STRING,
  owner STRING, has_description BOOLEAN, tables BIGINT, msgs_30d BIGINT, users_30d BIGINT,
  trend_pct DOUBLE, free_value_usd DOUBLE, billed_usd DOUBLE, cost_usd_30d DOUBLE,
  setup_score BIGINT, usage_status STRING
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.genie_space_inventory TO `<app-service-principal-application-id>`;

-- Immutable per-run snapshot (append-only) — trend/diff over time.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.scan_runs (
  scan_id STRING, workspace_id STRING, workspace_name STRING, generated_at STRING,
  overall_score DOUBLE, coverage_pct DOUBLE, total_findings INT,
  crit INT, high INT, med INT, low INT, domain_scores_json STRING
) USING DELTA;

-- Discovered workspace inventory (current snapshot, overwritten each scan).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.workspaces (
  workspace_id STRING, workspace_name STRING, env_label STRING, discovered_via STRING
) USING DELTA;

-- Proactive status digests (append-only) — one row per digest run. Turns two
-- consecutive scans into a plain-language status; optionally pushed to Slack.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.digests (
  digest_id STRING, scan_id STRING, prev_scan_id STRING, workspace_id STRING, workspace_name STRING,
  generated_at STRING, score DOUBLE, score_delta DOUBLE, coverage_pct DOUBLE,
  crit INT, high INT, med INT, low INT,
  weakest_pillars_json STRING, limited_pillars_json STRING,
  new_json STRING, resolved_json STRING, still_open_json STRING, criticals_json STRING,
  narrative STRING, pushed BOOLEAN, push_target STRING
) USING DELTA;

-- Genie Ontology Readiness — summary per scan+workspace (append-only for history).
-- Overall 0-100 readiness score across 7 weighted pillars + maturity + stage + guidance.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_readiness (
  scan_id STRING, workspace_id STRING, workspace_name STRING,
  overall_score DOUBLE, level INT, level_label STRING, readiness_stage STRING,
  guidance STRING, top_gaps_json STRING, pillars_available INT, assessed_at STRING
) USING DELTA;

-- Genie Ontology Readiness — one row per pillar per scan (append-only).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_readiness_pillars (
  scan_id STRING, workspace_id STRING, workspace_name STRING,
  pillar_key STRING, name STRING, weight INT, score DOUBLE, technical_score DOUBLE,
  level INT, level_label STRING, available BOOLEAN, unavailable_reason STRING,
  signals_json STRING, gaps_json STRING, metrics_json STRING
) USING DELTA;

-- Domain Readiness — six-layer, domain-scoped Genie Ontology ladder (append-only per scan).
-- One row per configured domain (--domains_json) + one per check + one graph row.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.domain_readiness (
  scan_id STRING, workspace_id STRING, workspace_name STRING, domain STRING, schemas_json STRING, kinds_json STRING,
  overall_score DOUBLE, reached_layer BIGINT, guidance STRING, layers_json STRING, inventory_json STRING,
  manual_json STRING, errors_json STRING, available BOOLEAN, assessed_at STRING
) USING DELTA;
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.domain_readiness_checks (
  scan_id STRING, workspace_id STRING, workspace_name STRING, domain STRING, check_id STRING, layer BIGINT,
  title STRING, status STRING, score DOUBLE, summary STRING, how STRING, practice STRING, fix_kind STRING,
  evidence_json STRING, evidence_total BIGINT, fix_json STRING
) USING DELTA;
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.domain_readiness_graph (
  scan_id STRING, workspace_id STRING, workspace_name STRING, domain STRING, nodes_json STRING, edges_json STRING
) USING DELTA;

-- App SP reads the readiness tables via the analytics plugin (schema-level SELECT
-- already covers future tables; these are explicit for clarity / idempotency).
GRANT USE CATALOG ON CATALOG main TO `<app-service-principal-application-id>`;
GRANT USE SCHEMA ON SCHEMA main.lakehouse_compass TO `<app-service-principal-application-id>`;
GRANT SELECT ON TABLE main.lakehouse_compass.genie_readiness TO `<app-service-principal-application-id>`;
GRANT SELECT ON TABLE main.lakehouse_compass.genie_readiness_pillars TO `<app-service-principal-application-id>`;

-- Genie cost & consumption — one summary row per scan/ws (breakdowns as JSON),
-- plus per-user free-vs-billed for the current month (append-only).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_cost_summary (
  scan_id STRING, workspace_id STRING, workspace_name STRING, window_days BIGINT,
  billed_cost_usd DOUBLE, billed_dbus DOUBLE, free_dbus DOUBLE, active_users BIGINT,
  code_free_dbus DOUBLE, code_billed_dbus DOUBLE, code_total_dbus DOUBLE,
  code_billed_cost_usd DOUBLE, code_users BIGINT,
  by_surface_json STRING, by_channel_json STRING, by_sku_json STRING, trend_json STRING
) USING DELTA;
-- On an existing table the scan job's append writes with mergeSchema, so the
-- code_* columns are added automatically on the next scan (no ALTER needed).

CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_cost_by_user (
  scan_id STRING, workspace_id STRING, workspace_name STRING, run_as_user STRING,
  genie_surface STRING, free_dbus DOUBLE, paid_dbus DOUBLE, billed_cost_usd DOUBLE,
  free_allowance_limit BIGINT, over_allowance BOOLEAN
) USING DELTA;

GRANT SELECT ON TABLE main.lakehouse_compass.genie_cost_summary TO `<app-service-principal-application-id>`;
GRANT SELECT ON TABLE main.lakehouse_compass.genie_cost_by_user TO `<app-service-principal-application-id>`;

-- Genie cost evolutionary series — daily billed cost/DBUs over a long lookback
-- (default 365d). The UI filters by period and rolls up to month client-side.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.genie_cost_trend (
  scan_id STRING, workspace_id STRING, workspace_name STRING, usage_date STRING,
  billed_cost_usd DOUBLE, billed_dbus DOUBLE, free_dbus DOUBLE
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.genie_cost_trend TO `<app-service-principal-application-id>`;

-- Compute inventory — SQL warehouses + interactive clusters with config/health,
-- 30-day cost and utilization (append per scan).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.compute_inventory (
  scan_id STRING, workspace_id STRING, workspace_name STRING, kind STRING, compute_id STRING,
  name STRING, size STRING, serverless BOOLEAN, auto_stop_min BIGINT,
  min_clusters BIGINT, max_clusters BIGINT, dbr_version STRING, state STRING, owner STRING,
  queries_30d BIGINT, avg_ms DOUBLE, p90_ms DOUBLE, dbus_30d DOUBLE, cost_usd_30d DOUBLE
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.compute_inventory TO `<app-service-principal-application-id>`;

-- Generated diagnostic reports (append) — one row per PDF.
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.checkup_reports (
  report_id STRING, scan_id STRING, workspace_id STRING, workspace_name STRING, generated_at STRING,
  overall_score DOUBLE, coverage_pct DOUBLE, crit INT, high INT, med INT, low INT,
  framework STRING, met INT, not_met INT, rendered STRING, volume_path STRING
) USING DELTA;

-- AI Gateway governance per serving endpoint (from the serving API, local ws).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.ai_gateway_config (
  scan_id STRING, workspace_id STRING, workspace_name STRING, endpoint_name STRING,
  usage_tracking BOOLEAN, payload_logging BOOLEAN, rate_limits BOOLEAN, guardrails BOOLEAN, governed BOOLEAN
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.ai_gateway_config TO `<app-service-principal-application-id>`;

-- Per-endpoint usage / where-used (from system.serving.endpoint_usage, 30d).
CREATE TABLE IF NOT EXISTS main.lakehouse_compass.endpoint_usage_summary (
  scan_id STRING, workspace_id STRING, workspace_name STRING, endpoint_name STRING,
  requests_30d BIGINT, requesters BIGINT, in_tokens DOUBLE, out_tokens DOUBLE,
  error_rate DOUBLE, last_request STRING, top_requesters_json STRING
) USING DELTA;
GRANT SELECT ON TABLE main.lakehouse_compass.endpoint_usage_summary TO `<app-service-principal-application-id>`;
